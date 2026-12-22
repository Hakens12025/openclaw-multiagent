// lib/knowledge/run-notes.js — 运行账自由文本 → 普通用户知识库(rag-todo T2)
//
// 结构化字段走 inspect.run_ledger;这里只管「哪几轮提到过限流」这类对自由文本的提问:申报摘要、失败原因、
// 假设、阻碍、偏离。做法是把它们从运行账导出成一约一个 md,登记成一个普通用户库,之后全走既有管线 ——
// 不新造检索机器。
//
// 只开词法腿:这些文本是同一张表单的高重复模板,嵌入空间塌缩;词法够用,也不依赖 ollama。
// 导出目录与索引都是派生物:真值在 records.db,每次整目录重写。
//
// 首跑才登记,之后不碰库配置。没跑过 apply.run_notes_reindex 的部署里这个库不存在,operator 的检索面不变;
// 登记后它按 scope:agent 进入 operator 自己的 grounding,不想要就删库(apply.knowledge_remove)。

import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { AGENT_IDS } from "../agent/agent-metadata.js";
import { CONTROL_PLANE_PATHS } from "../control-plane/control-plane-paths.js";
import { readRunLedger } from "../record-plane/run-ledger.js";
import { buildKbIndex } from "./knowledge-base.js";
import { addKnowledgeBaseSource, configureKnowledgeBase, listPersistedKnowledgeBases } from "./knowledge-base-registry.js";

export const RUN_NOTES_KB_ID = "run-notes";
const RUN_NOTES_SOURCE = "control-plane/run-notes"; // 相对 OC 根,KB source 的既有写法
const RUN_NOTES_DIR = join(CONTROL_PLANE_PATHS.root, "run-notes");

const METADATA_RULES = Object.freeze({
  source: { keys: ["agentId"] },
  time: { keys: ["time"] },
  fields: { passthrough: ["runId", "contractId", "agentId", "terminalStatus"] },
});

function renderRunNote(row) {
  // 平台收口原因:成功的收口原因是套话或摘要的复述;agent 声明失败时它就是 declaredReason 原文。
  const platformReason = row.terminalStatus !== "completed" && row.outcomeReason !== row.declaredReason ? row.outcomeReason : null;
  const notes = [
    ["摘要", row.declaredSummary],
    ["失败原因", row.declaredReason],
    ["平台收口原因", platformReason],
    ["假设", row.assumptions],
    ["阻碍", row.blockers],
    ["偏离", row.deviations],
  ].filter(([, value]) => value?.length > 0);
  if (notes.length === 0) return null;

  const meta = Object.entries({
    runId: row.runId,
    contractId: row.contractId,
    agentId: row.agentId,
    terminalStatus: row.terminalStatus,
    time: new Date(row.closedAt ?? row.declaredAt).toISOString(), // 结局在收口时才可知,asOf 以此为准
  }).filter(([, value]) => value != null).map(([key, value]) => `${key}: ${value}`);
  const body = notes.map(([label, value]) => `${label}:${[value].flat().join(";")}`);
  return ["---", ...meta, "---", "", `# ${row.contractId}`, "", body.join("\n\n"), ""].join("\n");
}

// 整目录重写。运行账读不到就抛错,不拿空结果覆盖已有条目。
export async function exportRunNotes({ dbPath } = {}) {
  const ledger = readRunLedger({ dbPath });
  if (!ledger) throw new Error("records DB 缺席或不可读,未导出运行条目");
  const files = ledger.rows
    .map((row) => ({ name: `${encodeURIComponent(`${row.runId}__${row.contractId}`)}.md`, content: renderRunNote(row) }))
    .filter(({ content }) => content);
  await rm(RUN_NOTES_DIR, { recursive: true, force: true });
  await mkdir(RUN_NOTES_DIR, { recursive: true });
  for (const { name, content } of files) await writeFile(join(RUN_NOTES_DIR, name), content, "utf8");
  return files.length;
}

async function registerOnce() {
  if ((await listPersistedKnowledgeBases()).some((kb) => kb.id === RUN_NOTES_KB_ID)) return;
  await addKnowledgeBaseSource(RUN_NOTES_KB_ID, RUN_NOTES_SOURCE, {
    label: "运行记录自由文本", scope: "agent", agentId: AGENT_IDS.OPERATOR,
  });
  await configureKnowledgeBase(RUN_NOTES_KB_ID, { lexicalOnly: true, temporal: true, metadataRules: METADATA_RULES });
}

export async function reindexRunNotes({ logger } = {}) {
  const noteCount = await exportRunNotes();
  await registerOnce();
  return { kbId: RUN_NOTES_KB_ID, noteCount, index: await buildKbIndex(RUN_NOTES_KB_ID, { logger }) };
}
