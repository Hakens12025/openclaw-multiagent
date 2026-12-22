/**
 * execution-policy-config-path.test.js — openclaw.json 里写的执行预算必须真的生效
 *
 * 预算的默认梯度、合并、三个消费点各有单测,但从配置文件到会话的这一段一直没有:
 * binding 读取器的数字白名单漏列预算字段,配置在半路被静默丢掉,单测照样全绿。
 * 所以这里不直接喂 createTrackingState,只写 openclaw.json,经真实的
 * before_agent_start → before/after_tool_call 走到底。
 *
 * 【环境隔离】在加载任何 lib 模块之前把 HOME/USERPROFILE 指到临时目录
 * (state-paths.js 在 import 时固化 OC),不碰真实配置。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "openclaw-budget-config-"));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
const CONFIG_PATH = join(FAKE_HOME, ".openclaw", "openclaw.json");

const { registerRuntimeAgents } = await import("../lib/agent/agent-identity.js");
const { changeAgentPolicies } = await import("../lib/agent/admin/agent-admin-policies.js");
const { loadConfig } = await import("../lib/agent/admin/agent-admin-store.js");
const { clearAllSessions, getSessionHardStopReason, HARD_STOP_REASON } =
  await import("../lib/runtime/execution-hard-stop-registry.js");
const { resolveSessionEpochKey } = await import("../lib/runtime/session-epoch-key.js");
const { runtimeAgentConfigs } = await import("../lib/state.js");
const { clearTrackingStore, getTrackingState } = await import("../lib/store/tracker-store.js");
const beforeAgentStart = await import("../hooks/before-agent-start.js");
const beforeToolCall = await import("../hooks/before-tool-call.js");
const afterToolCall = await import("../hooks/after-tool-call.js");

const logger = { info() {}, warn() {}, error() {} };

function writeConfig(agents) {
  const list = agents.map(({ id, role = "executor", executionPolicy }) => ({
    id,
    workspace: `~/.openclaw/workspaces/${id}`,
    binding: { roleRef: role, policies: { executionPolicy } },
  }));
  mkdirSync(join(FAKE_HOME, ".openclaw"), { recursive: true });
  for (const { id } of agents) {
    mkdirSync(join(FAKE_HOME, ".openclaw", "workspaces", id, "inbox"), { recursive: true });
  }
  writeFileSync(CONFIG_PATH, JSON.stringify({ agents: { list } }, null, 2), "utf8");
  registerRuntimeAgents({ agents: { list } });
}

function storedExecutionPolicy(agentId) {
  const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  return config.agents.list.find((agent) => agent.id === agentId)?.binding?.policies?.executionPolicy;
}

async function startSession(agentId) {
  const handlers = new Map();
  const api = { on: (event, handler) => handlers.set(event, handler) };
  beforeAgentStart.register(api, logger);
  beforeToolCall.register(api, logger);
  afterToolCall.register(api, logger);
  const sessionKey = `agent:${agentId}:hook:budget`;
  const ctx = { agentId, sessionKey };
  await handlers.get("before_agent_start")({}, ctx);
  return {
    tracking: () => getTrackingState(sessionKey),
    before: (toolName, params) => handlers.get("before_tool_call")({ toolName, params }, ctx),
    after: (toolName, params, result) => handlers.get("after_tool_call")({ toolName, params, result }, ctx),
  };
}

test.afterEach(() => {
  clearAllSessions();
  clearTrackingStore();
  runtimeAgentConfigs.clear();
});

test.after(() => rmSync(FAKE_HOME, { recursive: true, force: true }));

test("openclaw.json 的 maxToolCalls:到数即硬停,下一次调用被拦", async () => {
  writeConfig([{ id: "budget-calls", executionPolicy: { maxToolCalls: 2 } }]);
  const session = await startSession("budget-calls");

  for (const name of ["a.md", "b.md"]) {
    const params = { path: `inbox/${name}` };
    assert.notEqual((await session.before("read", params))?.block, true, `${name} 在预算内`);
    await session.after("read", params, "ok");
  }
  assert.equal(
    getSessionHardStopReason(resolveSessionEpochKey(session.tracking())),
    HARD_STOP_REASON.MAX_TOOL_CALLS,
  );
  assert.equal((await session.before("read", { path: "inbox/c.md" }))?.block, true);
});

test("openclaw.json 的 maxOutputBytes:工具产出累计到顶即硬停", async () => {
  writeConfig([{ id: "budget-output", executionPolicy: { maxOutputBytes: 1000 } }]);
  const session = await startSession("budget-output");

  await session.after("read", { path: "inbox/a.md" }, "x".repeat(1200));
  assert.equal(
    getSessionHardStopReason(resolveSessionEpochKey(session.tracking())),
    HARD_STOP_REASON.OUTPUT_BUDGET_EXHAUSTED,
  );
});

test("openclaw.json 的 maxWriteBytes:单次写超限被拦,限内放行", async () => {
  writeConfig([{ id: "budget-write", executionPolicy: { maxWriteBytes: 100 } }]);
  const session = await startSession("budget-write");

  const write = (bytes) => session.before("write", { path: "outbox/a.md", content: "x".repeat(bytes) });
  assert.equal((await write(101))?.block, true);
  assert.notEqual((await write(100))?.block, true);
});

test("不成立的预算值(0/负数/小数零头/非数字)不生效,角色默认梯度照旧", async () => {
  for (const [index, bad] of [0, -5, 0.5, "12", null].entries()) {
    const id = `budget-bad-${index}`;
    writeConfig([{ id, role: "bridge", executionPolicy: { maxToolCalls: bad, noDirectIntake: true } }]);
    const session = await startSession(id);
    assert.equal(session.tracking().executionPolicy.maxToolCalls, 15, `maxToolCalls=${JSON.stringify(bad)}`);
  }
});

test("读配置与改策略都保留预算:load 归一不删、changeAgentPolicies 能写入", async () => {
  writeConfig([{ id: "budget-admin", executionPolicy: { maxToolCalls: 7, maxWriteBytes: 1000, maxOutputBytes: 2000 } }]);
  await loadConfig();
  assert.deepEqual(storedExecutionPolicy("budget-admin"), { maxToolCalls: 7, maxWriteBytes: 1000, maxOutputBytes: 2000 });

  await changeAgentPolicies({ agentId: "budget-admin", executionPolicy: { maxToolCalls: 9 }, logger });
  assert.deepEqual(storedExecutionPolicy("budget-admin"), { maxToolCalls: 9, maxWriteBytes: 1000, maxOutputBytes: 2000 });
});
