// Tests: closed 事件带终态署名与期望核对数(rag-todo T2)。
//
// 运行账(lib/record-plane/run-ledger.js)是 records.db 的投影:正本 terminalOutcome 里的
// source / expectationCheck 不进事件,「系统实测」这一侧就没有数可比。锁三件事:
//   ① 有则落键;② 缺则不落键(事件形状按需增列,与 collected 的 model/provider 同则),零期望不冒充核对过;
//   ③ 五个收口调用点都把终态的署名带上(接线拆除即红)。
//
// Run: node --test tests/run-closed-event-facts.test.js

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { wireClosed } from "../lib/archive/run-event-wiring.js";
import { flushRunEvents } from "../lib/archive/run-event-recorder.js";
import { tryReadRunEventsFromDb } from "../lib/record-plane/record-reader.js";

const LIB = join(dirname(fileURLToPath(import.meta.url)), "..", "lib");
const UNIQ = `closedfacts-${process.pid}`;

async function closedPayload(tag, fields) {
  const lineage = { threadId: `t-${UNIQ}-${tag}`, runId: `r-${UNIQ}-${tag}` };
  await wireClosed({ contract: { id: `TC-${UNIQ}-${tag}`, lineage }, logger: null, ...fields });
  await flushRunEvents(lineage);
  const closed = (tryReadRunEventsFromDb(lineage.runId) || []).find((event) => event.type === "closed");
  assert.ok(closed, "closed 事件应已落账");
  return closed.payload;
}

test("closed 带终态署名与期望核对数", async () => {
  assert.deepEqual(await closedPayload("full", {
    terminalStatus: "failed",
    reason: "report.md missing_file",
    source: "expectation_check",
    expectationCheck: { checked: 3, missing: 1 },
  }), {
    terminalStatus: "failed",
    reason: "report.md missing_file",
    source: "expectation_check",
    expectations: { checked: 3, missing: 1 },
  });
});

test("没有就不落键:零期望不冒充核对过", async () => {
  assert.deepEqual(
    await closedPayload("bare", { terminalStatus: "completed", expectationCheck: null }),
    { terminalStatus: "completed" },
  );
});

test("wiring guard:每个 wireClosed 调用点都带 source", () => {
  const callers = [
    ["lifecycle/agent-end/terminal.js", 1],
    ["lifecycle/crash-recovery.js", 2],
    ["runtime/hard-stop-terminalize.js", 1],
    ["formal-runtime/test-runner-terminalize.js", 1],
  ];
  for (const [file, expected] of callers) {
    const src = readFileSync(join(LIB, ...file.split("/")), "utf8");
    const calls = src.split("wireClosed({").slice(1).map((rest) => rest.slice(0, rest.indexOf("})")));
    assert.equal(calls.length, expected, `${file} 的收口调用点数变了,核对新调用点是否带 source`);
    for (const call of calls) assert.match(call, /source/, `${file}: wireClosed 缺 source`);
  }
});
