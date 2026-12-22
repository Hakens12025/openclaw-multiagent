// lib/record-plane/run-ledger.js — 运行账:records.db 的只读投影(rag-todo T2)
//
// 一行 = 一个 (runId, contractId) 的执行事实。**不落盘**:原设计是 agent_end 时把各店 join 成一份
// append-only JSONL,但记录面自 v232 起已是唯一记账真值,再落一份就是第二真值,迟早漂移。投影每次现算,
// 改字段定义 = 改代码,历史自动跟着重算。
//
// 两段取数:事件账全量投影;证据账(工具计数、会话完整性)按行补(attachEvidence)—— 只给要返回的行、
// 或查询条件真的用到时才取,见 run-ledger-query.js。
//
// 每个字段标出身(provenance),读的人据此决定信多少:
//   system   平台自己观察到的事实
//   agent    agent 自述(经 submit_output),只作对照,从不参与判定 —— 系统观察,不听自述
//   derived  由前两类算出来的,可随时重算
// 没有来源的不编:token 用量、provider fallback、E-code 目前不进记录面,本表就没有这些列;
// 事件里缺的值一律 null(旧事件没有 source/expectations → 实测质量为 null,不倒推)。

import { openContractEvidenceReader, tryReadAllRunEventsFromDb } from "./record-reader.js";

export const RUN_LEDGER_SCHEMA_VERSION = 1;

const field = (provenance, type) => Object.freeze({ provenance, type });
const evidence = (type) => Object.freeze({ provenance: "system", type, store: "trace" }); // 按需补,见 attachEvidence

// 字段表 = 查询面(run-ledger-query.js)的类型依据。type: string|number|time(epoch ms)|boolean|list。
export const RUN_LEDGER_FIELDS = Object.freeze({
  gseq: field("system", "number"), // 该合约首个事件的全局序(≡ records.id),缺省排序键
  runId: field("system", "string"),
  threadId: field("system", "string"),
  contractId: field("system", "string"),
  agentId: field("system", "string"), // 末位执行者;未开跑则为受派人
  triggerOrigin: field("system", "string"),

  createdAt: field("system", "time"),
  dispatchedAt: field("system", "time"),
  claimedAt: field("system", "time"),
  startedAt: field("system", "time"),
  declaredAt: field("system", "time"),
  collectedAt: field("system", "time"),
  closedAt: field("system", "time"),
  deliveredAt: field("system", "time"),

  turns: field("system", "number"), // >1 = 被重试或再次唤醒过
  model: field("system", "string"),
  provider: field("system", "string"),
  sessionKeys: field("system", "list"),
  toolCalls: evidence("number"),
  toolErrors: evidence("number"),
  toolRefusals: evidence("number"),
  collabActions: evidence("number"),
  traceComplete: evidence("boolean"),
  collected: field("system", "boolean"),
  deliverableKind: field("system", "string"),
  terminalStatus: field("system", "string"),
  outcomeSource: field("system", "string"), // 终态由谁定的;= declaration 时 outcomeReason 是转述 agent 原话
  outcomeReason: field("system", "string"),
  expectationsChecked: field("system", "number"),
  expectationsMissing: field("system", "number"),

  declaredStatus: field("agent", "string"),
  declaredSummary: field("agent", "string"),
  declaredReason: field("agent", "string"),
  selfQuality: field("agent", "number"), // 1-5
  selfFidelity: field("agent", "number"), // 1-5
  assumptions: field("agent", "list"),
  blockers: field("agent", "list"),
  deviations: field("agent", "list"),

  queueMs: field("derived", "number"), // 建约 → 首个回合开始
  executeMs: field("derived", "number"), // 首个回合开始 → 采集(未采集则到收口)
  totalMs: field("derived", "number"), // 建约 → 收口
  executeMsPercentile: field("derived", "number"), // 同 agent 内 ≤ 本次时长的占比
  measuredQuality: field("derived", "number"), // 0-1,见 measureQuality
  flags: field("derived", "list"),
  week: field("derived", "string"), // 收口时刻的 ISO 周(UTC)
});

// 平台自己核对过产出的两种终态来源(terminal-outcome.js):期望核对、交付物事实核对。
const EXPECTATION_SOURCE = "expectation_check";
const DELIVERABLE_SOURCE = "deliverable";
// 被平台中断的终态来源:硬停闸 / 中断且未声明 / 崩溃重试耗尽 / 网关重启。
const INTERRUPTED_SOURCES = new Set(["execution_hard_stop", "halt", "runtime_crash", "runtime_recovery"]);

const EXECUTOR_EVENT_TYPES = new Set(["claimed", "turn_started", "declared", "collected"]);
const MIN_PERCENTILE_PEERS = 5;

const elapsed = (from, to) => (from != null && to != null ? Math.max(0, to - from) : null);

// 实测质量只在平台真的量过的地方有数,其余一律 null:
//   核对过期望 → 命中比例;交付物核对不过(什么都没交) → 0。
// 「有非空产物就算完成」不是质量测量;失败声明是转述;中断不是 agent 的产出质量。
function measureQuality({ terminalStatus, outcomeSource, expectationsChecked, expectationsMissing }) {
  if (expectationsChecked > 0) return (expectationsChecked - expectationsMissing) / expectationsChecked;
  if (terminalStatus === "failed" && outcomeSource === DELIVERABLE_SOURCE) return 0;
  return null;
}

function deriveFlags(row) {
  const flags = [];
  if (INTERRUPTED_SOURCES.has(row.outcomeSource)) flags.push("interrupted");
  if (row.declaredStatus === "completed" && row.terminalStatus === "failed"
    && [EXPECTATION_SOURCE, DELIVERABLE_SOURCE].includes(row.outcomeSource)) flags.push("claim_contradicted");
  if (row.expectationsMissing > 0) flags.push("expectation_missing");
  return flags;
}

export function isoWeek(ts) {
  if (ts == null) return null;
  const day = new Date(ts);
  const thursday = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 4 - (day.getUTCDay() || 7)));
  const week = Math.ceil(((thursday - Date.UTC(thursday.getUTCFullYear(), 0, 1)) / 86_400_000 + 1) / 7);
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

// 与 session-trace-store.validateSessionTraceContent 同一判据:seq 从 0 连续 + 首尾哨兵。
function isSessionComplete({ rowCount, minSeq, maxSeq, firstName, lastName }) {
  return minSeq === 0 && maxSeq + 1 === rowCount && firstName === "session_open" && lastName === "session_close";
}

function foldContract(events, triggerOrigin) {
  const first = (type) => events.find((event) => event.type === type);
  const last = (type) => events.findLast((event) => event.type === type);
  // 终态不可逆 → closed 取首条;申报后到覆写先到 → declared 取末条。
  const [created, closed, declared, collected] = [first("contract_created"), first("closed"), last("declared"), last("collected")];
  const executor = events.findLast((event) => event.agentId && EXECUTOR_EVENT_TYPES.has(event.type));
  const self = declared?.payload?.selfReport;

  const row = {
    gseq: events[0].gseq,
    runId: events[0].runId,
    threadId: events[0].threadId ?? null,
    contractId: events[0].contractId,
    agentId: executor?.agentId ?? created?.agentId ?? null,
    triggerOrigin,

    createdAt: created?.ts ?? null,
    dispatchedAt: first("dispatched")?.ts ?? null,
    claimedAt: first("claimed")?.ts ?? null,
    startedAt: first("turn_started")?.ts ?? null,
    declaredAt: declared?.ts ?? null,
    collectedAt: collected?.ts ?? null,
    closedAt: closed?.ts ?? null,
    deliveredAt: last("delivered")?.ts ?? null,

    turns: events.filter((event) => event.type === "turn_started").length,
    model: collected?.payload?.model ?? null,
    provider: collected?.payload?.provider ?? null,
    sessionKeys: [...new Set(events.map((event) => event.sessionKey).filter(Boolean))],
    toolCalls: null,
    toolErrors: null,
    toolRefusals: null,
    collabActions: null,
    traceComplete: null,
    collected: collected ? collected.payload?.collected === true : null,
    deliverableKind: collected?.payload?.kind ?? null,
    terminalStatus: closed?.payload?.terminalStatus ?? null,
    outcomeSource: closed?.payload?.source ?? null,
    outcomeReason: closed?.payload?.reason ?? null,
    expectationsChecked: closed?.payload?.expectations?.checked ?? null,
    expectationsMissing: closed?.payload?.expectations?.missing ?? null,

    declaredStatus: declared?.payload?.status ?? null,
    declaredSummary: declared?.payload?.summary ?? null,
    declaredReason: declared?.payload?.reason ?? null,
    selfQuality: self?.quality ?? null,
    selfFidelity: self?.fidelity ?? null,
    assumptions: self?.assumptions ?? null,
    blockers: self?.blockers ?? null,
    deviations: self?.deviations ?? null,
  };
  row.queueMs = elapsed(row.createdAt, row.startedAt);
  row.executeMs = elapsed(row.startedAt, row.collectedAt ?? row.closedAt);
  row.totalMs = elapsed(row.createdAt, row.closedAt);
  row.executeMsPercentile = null; // 要看全体,projectRunLedger 第二遍填
  row.measuredQuality = measureQuality(row);
  row.flags = deriveFlags(row);
  row.week = isoWeek(row.closedAt);
  return row;
}

function fillPercentiles(rows) {
  const byAgent = Map.groupBy(rows.filter((row) => row.executeMs != null), (row) => row.agentId);
  for (const peers of byAgent.values()) {
    if (peers.length < MIN_PERCENTILE_PEERS) continue;
    const sorted = peers.map((row) => row.executeMs).sort((a, b) => a - b);
    for (const row of peers) row.executeMsPercentile = (sorted.findLastIndex((ms) => ms <= row.executeMs) + 1) / sorted.length;
  }
}

// 纯函数:run 事件(record-reader.tryReadAllRunEventsFromDb)→ 账行,按 gseq 升序。证据列此时为 null。
// 测试合成的合约缺省整份剔除:只要它有一个事件带标记就算(closed 事件没有 agentId,自己认不出来)。
export function projectRunLedger(events, { includeSynthesized = false } = {}) {
  const originByRun = new Map();
  for (const event of events) {
    if (event.type === "run_triggered") originByRun.set(event.runId, event.payload?.origin ?? null);
  }
  const byContract = Map.groupBy(events.filter((event) => event.contractId), (event) => `${event.runId} ${event.contractId}`);

  const rows = [];
  for (const contractEvents of byContract.values()) {
    if (!includeSynthesized && contractEvents.some((event) => event.synthesized)) continue;
    rows.push(foldContract(contractEvents, originByRun.get(contractEvents[0].runId) ?? null));
  }
  fillPercentiles(rows);
  return rows.sort((a, b) => a.gseq - b.gseq);
}

// 读库 + 投影 → { rows, attachEvidence }。DB 缺席或不可读 → null(如实报缺,没有可回落的东西)。
export function readRunLedger({ includeSynthesized = false, dbPath } = {}) {
  const events = tryReadAllRunEventsFromDb(dbPath);
  if (!events) return null;
  const readEvidence = openContractEvidenceReader(dbPath);
  return {
    rows: projectRunLedger(events, { includeSynthesized }),
    attachEvidence(row) {
      const { tools, sessions } = readEvidence(row);
      row.toolCalls = tools.toolCalls ?? 0;
      row.toolErrors = tools.toolErrors ?? 0;
      row.toolRefusals = tools.toolRefusals ?? 0;
      row.collabActions = tools.collabActions ?? 0;
      row.traceComplete = sessions.length > 0 ? sessions.every(isSessionComplete) : null;
    },
  };
}
