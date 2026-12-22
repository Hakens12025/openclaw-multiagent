/**
 * run-notes-kb.test.js — 运行账自由文本 → 词法-only 知识库(rag-todo T2)
 *
 * 锁的事:
 *   ① lexicalOnly 库:建库与检索都不碰 embed(ollama 挂着也不算降级),其它库行为不变;
 *   ② apply.run_notes_reindex:从运行账导出自由文本 → 首次注册成普通用户库(scope:agent 绑 operator)→ 建索引;
 *      再跑不覆盖用户改过的配置,已消失的条目随之消失;
 *   ③ 命中带 runId/agentId/时间,asOf 点时查询不漏未来;
 *   ④ 不进 worker 的检索面。
 *
 * 真建索引、真落 control-plane → 必须隔离 HOME(OC 在 import 时定死)。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "openclaw-run-notes-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
const CONTROL_PLANE = join(HOME, ".openclaw", "control-plane");
await mkdir(CONTROL_PLANE, { recursive: true });
process.env.OPENCLAW_RECORD_DB = join(HOME, "records.db"); // 店根门卫:测试不得用默认落点

let embedCalls = 0;
globalThis.fetch = async () => { embedCalls += 1; throw new Error("ollama down"); };

const { writeRunEvents } = await import("../lib/record-plane/record-writer.js");
const { executeAdminSurfaceOperation } = await import("../lib/admin/operations/admin-surface-operations.js");
const { searchAgentKnowledge, searchKb, summarizeKnowledgeBases } = await import("../lib/knowledge/knowledge-base.js");
const { configureKnowledgeBase, listPersistedKnowledgeBases } = await import("../lib/knowledge/knowledge-base-registry.js");
const { RUN_NOTES_KB_ID } = await import("../lib/knowledge/run-notes.js");

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 1);

function seedContract(contractId, { agentId = "worker-a", at = T0, declared, closed }) {
  const base = { threadId: "t1", runId: `r-${contractId}`, contractId };
  writeRunEvents([
    { ...base, seq: 1, ts: at, type: "contract_created", agentId },
    { ...base, seq: 2, ts: at + 1000, type: "declared", agentId, payload: declared },
    { ...base, seq: 3, ts: at + 2000, type: "closed", payload: closed },
  ]);
}

seedContract("TC-1", {
  declared: { status: "failed", reason: "上游没给汇率口径", selfReport: { blockers: ["交易所接口限流"] } },
  closed: { terminalStatus: "failed", source: "declaration", reason: "上游没给汇率口径" },
});
seedContract("TC-2", {
  agentId: "worker-b", at: T0 + 5 * DAY,
  declared: { status: "completed", summary: "汇率换算脚本写完", selfReport: { deviations: ["没做图表"] } },
  closed: { terminalStatus: "completed", source: "deliverable", reason: "汇率换算脚本写完" },
});
seedContract("TC-3", { declared: { status: "completed" }, closed: { terminalStatus: "completed", source: "deliverable", reason: "deliverable verified" } });

const reindex = () => executeAdminSurfaceOperation({ surfaceId: "apply.run_notes_reindex", payload: {}, logger: null });

test("首次:导出 → 注册为绑 operator 的词法库 → 建索引,全程不碰 embed", async () => {
  const out = await reindex();
  assert.equal(out.ok, true);
  assert.equal(out.noteCount, 2, "没有自由文本的合约不产条目");
  assert.equal(out.index.degraded, undefined);
  assert.equal(embedCalls, 0);
  const kb = (await listPersistedKnowledgeBases()).find((entry) => entry.id === RUN_NOTES_KB_ID);
  assert.deepEqual([kb.kind, kb.scope, kb.agentId, kb.lexicalOnly, kb.temporal], ["user", "agent", "operator", true, true]);
  const summary = (await summarizeKnowledgeBases()).knowledgeBases.find((entry) => entry.id === RUN_NOTES_KB_ID);
  assert.equal(summary.lexicalOnly, true);
  assert.ok(summary.chunkCount >= 2);
});

test("检索:命中带 runId/agentId/时间;不因 ollama 挂着而报降级", async () => {
  const out = await searchKb(RUN_NOTES_KB_ID, "交易所接口限流");
  assert.deepEqual([out.ok, out.degraded], [true, false]);
  assert.equal(embedCalls, 0);
  assert.deepEqual(await searchKb(RUN_NOTES_KB_ID, "zzz-no-such-term"), { ok: true, degraded: false, results: [] }, "没命中 ≠ 降级");
  assert.deepEqual(out.results[0].meta, {
    source: "worker-a",
    time: new Date(T0 + 2000).toISOString(),
    fields: { runId: "r-TC-1", contractId: "TC-1", agentId: "worker-a", terminalStatus: "failed" },
  });
});

test("asOf 点时查询看不到之后的记录", async () => {
  const hits = async (asOf) => (await searchKb(RUN_NOTES_KB_ID, "汇率", { asOf })).results.map((r) => r.meta.fields.contractId).sort();
  assert.deepEqual(await hits(null), ["TC-1", "TC-2"]);
  assert.deepEqual(await hits(new Date(T0 + 2 * DAY).toISOString()), ["TC-1"]);
});

test("只有绑定的 agent 检索得到", async () => {
  const bases = async (agentId) => (await searchAgentKnowledge(agentId, "汇率")).bases.map((base) => base.id);
  assert.deepEqual(await bases("operator"), [RUN_NOTES_KB_ID]);
  assert.deepEqual(await bases("worker-a"), []);
});

test("再跑:保留用户改过的配置,条目跟着账走", async () => {
  await configureKnowledgeBase(RUN_NOTES_KB_ID, { scope: "agent", agentId: "auditor" });
  seedContract("TC-4", { declared: { status: "failed", reason: "磁盘写满" }, closed: { terminalStatus: "failed", source: "declaration", reason: "磁盘写满" } });
  assert.equal((await reindex()).noteCount, 3);
  const kb = (await listPersistedKnowledgeBases()).find((entry) => entry.id === RUN_NOTES_KB_ID);
  assert.equal(kb.agentId, "auditor");
  assert.equal((await searchKb(RUN_NOTES_KB_ID, "磁盘写满")).results[0].meta.fields.contractId, "TC-4");
});

test("lexicalOnly 可配置,缺省关;未开的库照旧走向量腿", async () => {
  const { addKnowledgeBaseSource } = await import("../lib/knowledge/knowledge-base-registry.js");
  const { buildKbIndex } = await import("../lib/knowledge/knowledge-base.js");
  await addKnowledgeBaseSource("plain", "control-plane/run-notes");
  const before = embedCalls;
  assert.equal((await buildKbIndex("plain")).degraded, true);
  assert.ok(embedCalls > before);
  assert.equal((await configureKnowledgeBase("plain", { lexicalOnly: true })).lexicalOnly, true);
  const atSwitch = embedCalls;
  assert.equal((await buildKbIndex("plain")).degraded, undefined);
  assert.equal((await searchKb("plain", "磁盘写满")).degraded, false);
  assert.equal(embedCalls, atSwitch);
  const index = JSON.parse(readFileSync(join(CONTROL_PLANE, "kb-plain-index.json"), "utf8"));
  assert.equal(index.chunks.some((chunk) => "vector" in chunk), false);
});

test("运行账不可读:如实失败,不清空已有条目", async () => {
  const { exportRunNotes } = await import("../lib/knowledge/run-notes.js");
  await assert.rejects(() => exportRunNotes({ dbPath: join(HOME, "missing.db") }), /records DB/);
  assert.ok(existsSync(join(CONTROL_PLANE, "run-notes")));
});
