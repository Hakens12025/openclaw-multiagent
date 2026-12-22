/**
 * run-ledger.test.js — 运行账:records.db 的只读投影(rag-todo T2)
 *
 * 裁决:不另立 JSONL 台账。记录面自 v232 起是唯一记账真值,再落一份「终态 join」就是第二真值。
 * 锁的事:
 *   ① 投影:一行 = 一个 (runId, contractId);每个字段有出身(system/agent/derived);没有来源的不编;
 *   ② 真写面 → 投影:经 wire 与 trace 写入口落库再读回,事件形状漂移即红;
 *   ③ 查询:过滤正确性才是指标 —— 未知字段、错类型一律抛错,不返回「看起来对」的结果;
 *   ④ 抽样:同 seed 同结果,分层让稀有层抽得到;
 *   ⑤ 健康:只在平台真的量过的地方谈「实测」,自报与实测的偏差按 agent 累积。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { RUN_LEDGER_FIELDS, projectRunLedger, readRunLedger } from "../lib/record-plane/run-ledger.js";
import { quantile, queryRunLedger } from "../lib/record-plane/run-ledger-query.js";
import { summarizeRunHealth } from "../lib/record-plane/run-ledger-health.js";
import { HARD_STOP_TERMINAL_SOURCE } from "../lib/runtime/hard-stop-terminalize.js";
import {
  wireClaimed, wireClosed, wireCollected, wireContractCreated, wireDeclared, wireDispatched, wireTurnStarted,
} from "../lib/archive/run-event-wiring.js";
import { flushRunEvents } from "../lib/archive/run-event-recorder.js";
import { appendTraceEvent, closeSessionTrace, openSessionTrace } from "../lib/evidence/session-trace-store.js";
import { buildTraceEvent } from "../lib/evidence/trace-event-schema.js";
import { inspectCliSystemSurface } from "../lib/cli-system/cli-surface-inspector.js";
import { getCliSystemSurface } from "../lib/cli-system/cli-surface-registry.js";

const T0 = Date.UTC(2026, 11, 21, 8); // 周一,ISO 2026-W52

// 一份合约的整段事件;over 按类型改 payload,drop 去掉某类事件。
function contractEvents(contractId, { runId = "r1", agentId = "worker-a", at = T0, over = {}, drop = [], executeMs = 6000 } = {}) {
  const sessionKey = `agent:${agentId}:contract:${contractId.toLowerCase()}`;
  const timeline = [
    ["run_triggered", 0, { origin: "webui" }],
    ["contract_created", 0, { status: "pending" }],
    ["dispatched", 100, { from: "controller", to: agentId }],
    ["claimed", 900, undefined],
    ["turn_started", 1000, undefined],
    ["declared", 1000 + executeMs - 500, { status: "completed" }],
    ["collected", 1000 + executeMs, { collected: true, model: "m-1", provider: "p-1" }],
    ["closed", 1000 + executeMs + 200, { terminalStatus: "completed", source: "deliverable" }],
  ];
  return timeline.filter(([type]) => !drop.includes(type)).map(([type, offset, payload], i) => ({
    gseq: i + 1, seq: i + 1, ts: at + offset, threadId: "t1", runId, type, contractId, synthesized: false,
    ...(type === "closed" ? {} : { agentId, sessionKey }),
    payload: over[type] ?? payload,
  }));
}

const project = (events, options) => projectRunLedger(events, options);
const one = (options) => project(contractEvents("TC-1", options))[0];

// ── ① 投影 ──────────────────────────────────────────────────────────────────

test("一行 = 一个 (runId, contractId),时间轴与分相由事件推出", () => {
  const rows = project([...contractEvents("TC-1"), ...contractEvents("TC-2")]);
  assert.deepEqual(rows.map((row) => row.contractId), ["TC-1", "TC-2"]);
  const [row] = rows;
  assert.equal(row.agentId, "worker-a");
  assert.equal(row.triggerOrigin, "webui");
  assert.deepEqual([row.queueMs, row.executeMs, row.totalMs], [1000, 6000, 7200]);
  assert.deepEqual([row.model, row.provider, row.turns], ["m-1", "p-1", 1]);
  assert.deepEqual([row.terminalStatus, row.outcomeSource, row.week], ["completed", "deliverable", "2026-W52"]);
});

test("每个字段都声明了出身,行里没有未声明的字段", () => {
  assert.deepEqual(Object.keys(one()).sort(), Object.keys(RUN_LEDGER_FIELDS).sort());
  for (const [name, field] of Object.entries(RUN_LEDGER_FIELDS)) {
    assert.ok(["system", "agent", "derived"].includes(field.provenance), `${name} 缺出身`);
  }
  assert.equal(RUN_LEDGER_FIELDS.declaredStatus.provenance, "agent");
  assert.equal(RUN_LEDGER_FIELDS.terminalStatus.provenance, "system");
  assert.equal(RUN_LEDGER_FIELDS.measuredQuality.provenance, "derived");
});

test("自述字段来自 declared 末条(后到覆写先到)", () => {
  const events = contractEvents("TC-1", { over: { declared: { status: "failed", reason: "旧" } } });
  events.push({ ...events.find((e) => e.type === "declared"), seq: 99, gseq: 99,
    payload: { status: "completed", summary: "新", selfReport: { quality: 5, fidelity: 4, deviations: ["没做图"] } } });
  const [row] = project(events);
  assert.deepEqual([row.declaredStatus, row.declaredSummary, row.declaredReason], ["completed", "新", null]);
  assert.deepEqual([row.selfQuality, row.selfFidelity, row.deviations, row.blockers], [5, 4, ["没做图"], null]);
});

test("未收口的合约:终态与派生项留 null,不猜", () => {
  const row = one({ drop: ["declared", "collected", "closed"] });
  assert.deepEqual([row.terminalStatus, row.closedAt, row.totalMs, row.executeMs, row.measuredQuality, row.week],
    [null, null, null, null, null, null]);
  assert.deepEqual(row.flags, []);
});

test("测试合成的合约整份剔除:closed 自己不带 agentId,靠同合约其它事件的标记认出", () => {
  const events = contractEvents("TC-1").map((e) => (e.type === "claimed" ? { ...e, synthesized: true } : e));
  assert.deepEqual(project(events), []);
  assert.equal(project(events, { includeSynthesized: true }).length, 1);
});

test("实测质量:只在平台核对过的地方有数", () => {
  const closed = (payload) => one({ over: { closed: payload } }).measuredQuality;
  assert.equal(closed({ terminalStatus: "failed", source: "expectation_check", expectations: { checked: 4, missing: 1 } }), 0.75);
  assert.equal(closed({ terminalStatus: "completed", source: "deliverable", expectations: { checked: 2, missing: 0 } }), 1);
  assert.equal(closed({ terminalStatus: "failed", source: "deliverable" }), 0, "平台核过交付物:没有");
  assert.equal(closed({ terminalStatus: "completed", source: "deliverable" }), null, "有非空产物 ≠ 量过质量");
  assert.equal(closed({ terminalStatus: "failed", source: "declaration" }), null, "转述 agent 的话,不是实测");
  assert.equal(closed({ terminalStatus: "failed", source: "runtime_recovery" }), null, "网关重启不算 agent 的质量");
  assert.equal(closed({ terminalStatus: "failed" }), null, "旧账没有 source,不倒推");
});

test("异常标志", () => {
  const flags = (options) => one(options).flags;
  assert.deepEqual(flags({ over: { closed: { terminalStatus: "failed", source: "deliverable" } } }), ["claim_contradicted"]);
  assert.deepEqual(flags({ over: { closed: { terminalStatus: "failed", source: "expectation_check", expectations: { checked: 2, missing: 1 } } } }),
    ["claim_contradicted", "expectation_missing"]);
  assert.deepEqual(flags({ over: { closed: { terminalStatus: "failed", source: HARD_STOP_TERMINAL_SOURCE } } }), ["interrupted"]);
  assert.deepEqual(flags({}), []);
});

test("时长分位:同 agent 内的相对位置,样本不足 5 不给", () => {
  const rows = project([1, 2, 3, 4, 5].flatMap((n) => contractEvents(`TC-${n}`, { executeMs: n * 1000 })));
  assert.deepEqual(rows.map((row) => row.executeMsPercentile), [0.2, 0.4, 0.6, 0.8, 1]);
  assert.equal(one().executeMsPercentile, null);
});

// ── ② 真写面 → 投影 → surface ──────────────────────────────────────────────

test("真写入口落库 → inspect.run_ledger 读回同一份事实", async () => {
  const uniq = `${process.pid}-${Date.now()}`;
  const lineage = { threadId: `t-ledger-${uniq}`, runId: `r-ledger-${uniq}` };
  const contract = { id: `TC-LEDGER-${uniq}`, assignee: "worker-a", status: "pending", lineage };
  const sessionKey = `agent:worker-a:contract:${contract.id.toLowerCase()}`;
  const who = { contract, agentId: "worker-a", sessionKey };

  await wireContractCreated({ contract, trigger: { origin: "webui" } });
  await wireDispatched({ contract, from: "controller", to: "worker-a" });
  await wireClaimed(who);
  await wireTurnStarted(who);
  await openSessionTrace(sessionKey, { agentId: "worker-a", contractId: contract.id });
  const call = (over) => appendTraceEvent(sessionKey, buildTraceEvent({
    kind: "internal", channel: "fc", name: "write", outcome: "ok", agentId: "worker-a", sessionKey, contractId: contract.id, ...over,
  }));
  await call({});
  await call({ outcome: "error" });
  await call({ outcome: "refused" });
  await call({ kind: "collab", name: "assign_task" });
  await call({ kind: "collab", channel: "text", name: "wake_agent", synthesized: true });
  await closeSessionTrace(sessionKey);
  await wireDeclared({ ...who, status: "completed", summary: "好了", selfReport: { quality: 5 } });
  await wireCollected({ ...who, collected: true, executionModel: { model: "m-1", provider: "p-1" } });
  await wireClosed({ contract, terminalStatus: "failed", reason: "a.md missing_file", source: "expectation_check", expectationCheck: { checked: 2, missing: 1 } });
  await flushRunEvents(lineage);

  const out = await inspectCliSystemSurface({ surfaceId: "inspect.run_ledger", params: { filter: `runId=${lineage.runId}` } });
  assert.equal(out.ok, true);
  assert.equal(out.matched, 1);
  const [row] = out.rows;
  assert.deepEqual(
    [row.toolCalls, row.toolErrors, row.toolRefusals, row.collabActions, row.traceComplete],
    [4, 1, 1, 2, true],
    "合成记账行只算协作动作,不算工具调用",
  );
  assert.deepEqual([row.triggerOrigin, row.model, row.selfQuality, row.declaredSummary], ["webui", "m-1", 5, "好了"]);
  assert.deepEqual([row.expectationsChecked, row.expectationsMissing, row.measuredQuality], [2, 1, 0.5]);
  assert.deepEqual(row.flags, ["claim_contradicted", "expectation_missing"]);

  const byEvidence = await inspectCliSystemSurface({
    surfaceId: "inspect.run_ledger", params: { filter: `runId=${lineage.runId},toolErrors>=1,traceComplete=true` },
  });
  assert.equal(byEvidence.matched, 1, "证据列也能当过滤条件");

  const health = await inspectCliSystemSurface({ surfaceId: "inspect.run_health", params: { agentId: "worker-a" } });
  assert.ok(health.agents[0].calibration.n >= 1);
  assert.ok(health.weekly.length >= 1);
});

test("两个 surface 都已注册;describe 给字段表;DB 缺席如实报", async () => {
  assert.equal(getCliSystemSurface("inspect.run_ledger")?.family, "inspect");
  assert.equal(getCliSystemSurface("inspect.run_health")?.family, "inspect");
  const described = await inspectCliSystemSurface({ surfaceId: "inspect.run_ledger", params: { describe: "true" } });
  assert.deepEqual(described.fields.selfQuality, { provenance: "agent", type: "number" });
  assert.equal(readRunLedger({ dbPath: `/nonexistent-${process.pid}/records.db` }), null);
});

// ── ③ 查询 ──────────────────────────────────────────────────────────────────

const ROWS = project([
  ...contractEvents("TC-1", { executeMs: 1000 }),
  ...contractEvents("TC-2", { executeMs: 3000, over: { closed: { terminalStatus: "failed", source: "deliverable" } } }),
  ...contractEvents("TC-3", { executeMs: 2000, agentId: "worker-b" }),
  ...contractEvents("TC-4", { agentId: "worker-b", drop: ["collected", "closed"] }),
]);
const ids = (result) => result.rows.map((row) => row.contractId);

test("过滤:相等 / 不等 / 比较 / 包含 / null,多条件取交集", () => {
  const f = (filter) => ids(queryRunLedger(ROWS, { filter, sort: "contractId" }));
  assert.deepEqual(f("agentId=worker-a"), ["TC-1", "TC-2"]);
  assert.deepEqual(f("agentId=worker-a,executeMs>=3000"), ["TC-2"]);
  assert.deepEqual(f(["agentId=worker-b", "executeMs<=2000"]), ["TC-3"]);
  assert.deepEqual(f("terminalStatus!=completed"), ["TC-2", "TC-4"], "≠ 包含尚无终态的");
  assert.deepEqual(f("terminalStatus=null"), ["TC-4"]);
  assert.deepEqual(f("executeMs<999999"), ["TC-1", "TC-2", "TC-3"], "null 不参与大小比较");
  assert.deepEqual(f("flags~contradicted"), ["TC-2"]);
  assert.deepEqual(f("contractId~tc-3"), ["TC-3"], "包含不分大小写");
  assert.deepEqual(f("closedAt>=2026-12-21,closedAt<2026-12-22"), ["TC-1", "TC-2", "TC-3"], "时间可写日期");
});

test("写错的查询抛错,不返回看起来对的结果", () => {
  for (const [query, pattern] of [
    [{ filter: "agent=worker-a" }, /未知字段/],
    [{ filter: "executeMs>fast" }, /不是数字/],
    [{ filter: "closedAt>someday" }, /不是时间/],
    [{ filter: "agentId>worker" }, /不支持/],
    [{ filter: "agentId" }, /无法解析/],
    [{ sort: "nope" }, /未知字段/],
    [{ groupBy: "flags" }, /不能/],
    [{ groupBy: "agentId", metrics: "model" }, /数值/],
    [{ limit: "zero" }, /limit/],
    [{ sample: "3", groupBy: "agentId" }, /不能同用/],
  ]) assert.throws(() => queryRunLedger(ROWS, query), pattern, JSON.stringify(query));
});

test("排序:null 恒在末尾;截断要说出来", () => {
  assert.deepEqual(ids(queryRunLedger(ROWS, { sort: "-executeMs" })), ["TC-2", "TC-3", "TC-1", "TC-4"]);
  assert.deepEqual(ids(queryRunLedger(ROWS, { sort: "executeMs" })), ["TC-1", "TC-3", "TC-2", "TC-4"]);
  const cut = queryRunLedger(ROWS, { sort: "contractId", limit: "2" });
  assert.deepEqual([cut.matched, cut.rows.length, cut.truncated], [4, 2, true]);
});

test("聚合:分组计数 + 分位数,null 不进度量", () => {
  const { groups } = queryRunLedger(ROWS, { groupBy: "agentId", metrics: "executeMs" });
  assert.deepEqual(groups.map((g) => [g.key.agentId, g.count, g.metrics.executeMs.n]), [["worker-a", 2, 2], ["worker-b", 2, 1]]);
  assert.deepEqual(groups[0].metrics.executeMs, { n: 2, mean: 2000, min: 1000, p50: 2000, p90: 2800, p99: 2980, max: 3000 });
  assert.equal(quantile([], 0.5), null);
});

test("证据列按需补:没用到只补返回的行,用到先由其余条件收窄再补", () => {
  const attached = (query) => {
    const touched = [];
    const rows = ROWS.map((row) => ({ ...row }));
    const attachEvidence = (row) => { touched.push(row.contractId); row.toolErrors = row.contractId === "TC-1" ? 2 : 0; };
    const out = queryRunLedger(rows, query, { attachEvidence });
    return { touched: touched.sort(), out };
  };
  assert.deepEqual(attached({ sort: "contractId", limit: 1 }).touched, ["TC-1"]);
  assert.deepEqual(attached({ groupBy: "agentId", metrics: "executeMs" }).touched, []);
  const narrowed = attached({ filter: "toolErrors>0,agentId=worker-a" });
  assert.deepEqual([narrowed.touched, ids(narrowed.out)], [["TC-1", "TC-2"], ["TC-1"]]);
  assert.deepEqual(attached({ groupBy: "agentId", metrics: "toolErrors" }).out.groups[0].metrics.toolErrors.max, 2);
});

test("空账也校验查询", () => {
  assert.throws(() => queryRunLedger([], { groupBy: "nope" }), /未知字段/);
  assert.throws(() => queryRunLedger([], { stratify: "flags", sample: 1 }), /不能/);
});

// ── ④ 抽样 ──────────────────────────────────────────────────────────────────

const MANY = project([
  ...Array.from({ length: 40 }, (_, i) => contractEvents(`TC-ok-${i}`)).flat(),
  ...Array.from({ length: 2 }, (_, i) => contractEvents(`TC-bad-${i}`, { over: { closed: { terminalStatus: "failed", source: "deliverable" } } })).flat(),
]);

test("抽样可复现:同 seed 同结果,与行序无关;换 seed 换样本", () => {
  const pick = (rows, seed) => ids(queryRunLedger(rows, { sample: 5, seed }));
  assert.deepEqual(pick(MANY, "7"), pick([...MANY].reverse(), "7"));
  assert.notDeepEqual(pick(MANY, "7"), pick(MANY, "8"));
  assert.equal(new Set(pick(MANY, "7")).size, 5);
});

test("分层抽样:稀有层抽得到,层大小一并返回供还原权重", () => {
  const out = queryRunLedger(MANY, { sample: 6, seed: "1", stratify: "terminalStatus" });
  assert.deepEqual(out.sample.strata, [
    { key: "completed", size: 40, sampled: 4 },
    { key: "failed", size: 2, sampled: 2 },
  ]);
  assert.equal(queryRunLedger(ROWS, { sample: 99 }).rows.length, 4, "要的比有的多 → 全给");
});

// ── ⑤ 健康 ──────────────────────────────────────────────────────────────────

test("惯性高报:自报满分而实测不达标 → 偏差为正,按 agent 累积", () => {
  const report = (id, agentId, quality, closed) => contractEvents(id, { agentId, over: {
    declared: { status: "completed", selfReport: { quality } }, closed,
  } });
  const half = { terminalStatus: "failed", source: "expectation_check", expectations: { checked: 2, missing: 1 } };
  const full = { terminalStatus: "completed", source: "deliverable", expectations: { checked: 2, missing: 0 } };
  const health = summarizeRunHealth(project([
    ...report("TC-1", "worker-a", 5, half),
    ...report("TC-2", "worker-a", 5, full),
    ...report("TC-3", "worker-a", 5, { terminalStatus: "completed", source: "deliverable" }),
    ...report("TC-4", "worker-b", 3, half),
  ]), { by: ["agentId"] });
  const [a, b] = health;
  assert.deepEqual(a.calibration, { n: 2, selfReported: 3, selfMean: 1, measuredMean: 0.75, bias: 0.25 });
  assert.deepEqual(a.claims, { declaredCompleted: 3, contradicted: 1, contradictionRate: 0.3333 });
  assert.equal(b.calibration.bias, 0, "3 分 = 0.5,与实测一致");
  assert.deepEqual([a.contracts, a.closed, a.completed, a.completionRate], [3, 3, 2, 0.6667]);
});

test("没量过就是没量过:无自报或无实测 → n=0、偏差 null,不当成零偏差", () => {
  const [health] = summarizeRunHealth(project(contractEvents("TC-1")), { by: ["agentId"] });
  assert.deepEqual(health.calibration, { n: 0, selfReported: 0, selfMean: null, measuredMean: null, bias: null });
  assert.deepEqual(health.expectations, { n: 0, matchRate: null });
});

test("周快照:按 agent × ISO 周分组,只收已收口的", () => {
  const rows = project([
    ...contractEvents("TC-1"),
    ...contractEvents("TC-2", { at: T0 + 7 * 86_400_000 }),
    ...contractEvents("TC-3", { drop: ["collected", "closed"] }),
  ]);
  assert.deepEqual(summarizeRunHealth(rows, { by: ["agentId", "week"] }).map((h) => [h.agentId, h.week, h.contracts]),
    [["worker-a", "2026-W52", 1], ["worker-a", "2026-W53", 1]]);
});
