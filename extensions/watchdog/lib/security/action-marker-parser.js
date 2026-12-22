/**
 * action-marker-parser.js — Extract [ACTION] markers from agent output markdown
 *
 * Runtime-owned system_action extraction from normal output markdown.
 * Agent writes [ACTION] markers in normal output, system extracts intent.
 *
 * Dual channel (backward-compatible — B7-structured-dispatch):
 *   1. Text channel (legacy):  [ACTION] delegate <agentId> — <instruction>
 *                              [ACTION] {"type":"assign_task","params":{...}}
 *   2. Structured channel:     a fenced ```action block whose body is a JSON
 *                              system-intent (the "function-calling" surface
 *                              for capable models). Same normalizeSystemIntent
 *                              path -> identical downstream intent, one truth.
 *
 * Provenance guard (injection hardening, OWASP LLM01):
 *   - A text marker must start its own line, optionally behind list / heading /
 *     bold markup. Anywhere else (blockquote, inline code, mid-sentence quote,
 *     indented code) or inside any non-`action` code fence it is quoted content
 *     and is ignored: containing the marker bytes is not enough.
 *   - When the runtime supplies a per-session `sessionNonce`, every marker MUST
 *     present it (text: [ACTION:<nonce>]; structured/JSON: "provenance":"<nonce>")
 *     or it is rejected. The nonce lives only in the agent's system prompt, so
 *     content the external user echoes back cannot present it.
 *
 * Rule 12.2: agent writes content, system extracts structure.
 */

import { normalizeString } from "../core/normalize.js";
import { INTENT_TYPES, normalizeSystemIntent } from "../protocol/protocol-primitives.js";

// 文本标记,可带 [ACTION:<nonce>]。教给 agent 的写法是"另起一行",所以只认行首:
// 前面至多三格缩进(四格起是缩进代码),或列表记号,再加可选的标题 / 加粗记号。
const ACTION_MARKER_RE = /^(?:[^\S\t]{0,3}|\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)+)(?:#{1,6}\s+)?(?:\*\*|__)?\[ACTION(?::([A-Za-z0-9_-]+))?\]\s+(.+)/i;

// 围栏行(按 CommonMark):三个以上 ` 或 ~,后面的 info string 随意(c++、js title="x");
// 反引号围栏的 info 里再有反引号就只是行内代码。列表项里也能开围栏。
// (?!`) 不改变匹配结果,只让失败时不必逐个重试更短的反引号串(否则超长行是平方级)。
const FENCE_LINE_RE = /^\s*((?:(?:[-*+]|\d{1,9}[.)])\s+)*)(`{3,}(?!`)(?!.*`)|~{3,})(.*)$/;

const ACTION_SHORTHAND_SPECS = Object.freeze({
  wake: Object.freeze({
    type: INTENT_TYPES.WAKE_AGENT,
    targetParam: "targetAgent",
    textParam: "reason",
  }),
  delegate: Object.freeze({
    type: INTENT_TYPES.ASSIGN_TASK,
    targetParam: "targetAgent",
    textParam: "instruction",
  }),
});

function buildShorthandIntent(spec, target, text) {
  if (!spec) return null;
  return normalizeSystemIntent({
    type: spec.type,
    params: {
      ...(target ? { [spec.targetParam]: target.trim() } : {}),
      ...(text ? { [spec.textParam]: text.trim() } : {}),
    },
  });
}

// FIX(B7-structured-dispatch): parse a JSON payload once, lift its provenance
// nonce out, and strip it so the consumed intent stays pure content (LLM 管内容/
// 代码管流程). Accepts "provenance":"<nonce>" or "provenance":{"nonce":"<nonce>"}.
function parseActionJsonPayload(payload) {
  const trimmed = payload.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const provenance = normalizeString(parsed?.provenance)
    || normalizeString(parsed?.provenance?.nonce);
  if (parsed && typeof parsed === "object" && "provenance" in parsed) {
    delete parsed.provenance;
  }
  const intent = normalizeSystemIntent(parsed);
  if (!intent?.type) return null;
  return { intent, provenance };
}

// FIX(B7-structured-dispatch): parse one text-channel payload; returns
// { intent, provenance } (provenance only from an inline JSON body, else null).
function parseActionLine(payload) {
  const trimmed = normalizeString(payload);
  if (!trimmed) return null;

  const jsonParsed = parseActionJsonPayload(trimmed);
  if (jsonParsed) return jsonParsed;

  // Split on first " — " (em dash) or " - " (hyphen) for reason/instruction
  const separatorMatch = trimmed.match(/^(\S+)(?:\s+(\S+))?\s*(?:—|-)\s*(.+)$/);
  if (separatorMatch) {
    const [, verb, target, reason] = separatorMatch;
    const spec = ACTION_SHORTHAND_SPECS[verb?.toLowerCase()];
    const intent = buildShorthandIntent(spec, target, reason);
    return intent ? { intent, provenance: null } : null;
  }

  // No separator — just verb + optional target
  const simpleMatch = trimmed.match(/^(\S+)(?:\s+(.+))?$/);
  if (simpleMatch) {
    const [, verb, rest] = simpleMatch;
    const spec = ACTION_SHORTHAND_SPECS[verb?.toLowerCase()];
    const intent = buildShorthandIntent(spec, rest, null);
    return intent ? { intent, provenance: null } : null;
  }

  return null;
}

// 按文档顺序扫一遍:围栏内的行一律不扫标记,info 恰为 action 的围栏整体交给结构化通道。
// 收尾行须与开头同字符、不短于开头且不带 info;同样长度又带 info 的行是里面再套的一层,
// 要等它自己收尾 —— 否则内层的收尾会提前放出外层剩下的引用内容。
function scanMarkerCandidates(markdownContent) {
  const candidates = [];
  let fence = null; // null = outside any fence
  for (const line of markdownContent.split(/\r?\n/)) {
    const [, listPrefix, run, rawInfo] = FENCE_LINE_RE.exec(line) || [];
    const info = rawInfo?.trim().toLowerCase();
    if (!fence) {
      if (run) {
        fence = { run, info, depth: 1, body: [] };
        continue;
      }
      const match = ACTION_MARKER_RE.exec(line);
      if (match) candidates.push({ kind: "text", payload: match[2], tagNonce: normalizeString(match[1]) });
      continue;
    }
    if (run?.startsWith(fence.run)) {
      fence.depth += info || listPrefix ? 1 : -1;
      if (fence.depth === 0) {
        if (fence.info === "action") {
          candidates.push({ kind: "structured", payload: fence.body.join("\n"), tagNonce: null });
        }
        fence = null;
        continue;
      }
    }
    fence.body.push(line);
  }
  return candidates;
}

// FIX(B7-structured-dispatch): capability-token check. No sessionNonce =>
// enforcement off (legacy/default). Otherwise the marker must present the nonce
// via its tag or its JSON provenance.
function presentsNonce(tagNonce, jsonProvenance, sessionNonce) {
  if (!sessionNonce) return true;
  const presented = normalizeString(tagNonce) || normalizeString(jsonProvenance);
  return presented === sessionNonce;
}

/**
 * Extract [ACTION] markers from markdown content.
 * Returns array of normalized intent objects compatible with system_action consumption.
 *
 * @param {string} markdownContent
 * @param {{ sessionNonce?: string|null }} [options]
 *   sessionNonce  per-session provenance nonce. When set, (a) the structured
 *                 ```action channel activates and (b) every marker must present the
 *                 nonce or is rejected. Omit/null = today's permissive text-only
 *                 behavior, and the structured channel stays inert.
 */
// FIX(B7-structured-dispatch): options add the structured channel + provenance
// guard without changing the single-arg contract existing callers rely on.
export function extractActionMarkers(markdownContent, options = {}) {
  if (typeof markdownContent !== "string") return [];
  const sessionNonce = normalizeString(options.sessionNonce);

  const actions = [];
  for (const candidate of scanMarkerCandidates(markdownContent)) {
    // FIX(B7-structured-dispatch/review): the structured ```action channel is the
    // function-calling surface and activates ONLY once the runtime has provisioned a
    // session nonce (its provenance guard). Until then it stays inert — matching main
    // and closing the vector where an echoed ```action fence in user content would
    // otherwise become a privileged action while the nonce is unwired.
    if (candidate.kind === "structured" && !sessionNonce) continue;
    const parsed = candidate.kind === "structured"
      ? parseActionJsonPayload(candidate.payload)
      : parseActionLine(candidate.payload);
    if (!parsed?.intent) continue;
    if (!presentsNonce(candidate.tagNonce, parsed.provenance, sessionNonce)) continue;
    actions.push(parsed.intent);
  }

  return actions;
}
