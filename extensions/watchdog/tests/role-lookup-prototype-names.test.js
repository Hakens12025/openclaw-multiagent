// role-lookup-prototype-names.test.js — role 是配置里的自由字符串,normalizeAgentRole 不校验;
// 按 role 取表时,原型成员名("constructor"、"__proto__"…)必须与任何未知 role 同判,
// 不能取到 Object.prototype 上的东西(此前注册这样一个 agent 会直接抛错)。
import test from "node:test";
import assert from "node:assert/strict";

import { AGENT_ROLE } from "../lib/agent/agent-metadata.js";
import { getAgentRole, registerRuntimeAgents } from "../lib/agent/agent-identity.js";
import { getRoleOutputDirectives, getRoleSoulProfile, getRoleSummary } from "../lib/prompt/role-spec-registry.js";
import {
  getCapabilityDirectoryOrder,
  getCapabilityPreset,
  getToolRestrictions,
} from "../lib/security/capability-preset-registry.js";
import { runtimeAgentConfigs } from "../lib/state.js";

const PROTOTYPE_NAMES = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"];

test("原型成员名作 role:能力预设与角色说明都落到通用 agent 档", () => {
  for (const role of PROTOTYPE_NAMES) {
    assert.deepEqual(getCapabilityPreset(role), getCapabilityPreset(AGENT_ROLE.AGENT), role);
    assert.equal(getCapabilityDirectoryOrder(role), getCapabilityDirectoryOrder(AGENT_ROLE.AGENT), role);
    assert.equal(getToolRestrictions(role), null, role);
    assert.equal(getRoleSummary(role), getRoleSummary(AGENT_ROLE.AGENT), role);
    assert.deepEqual(getRoleSoulProfile(role), getRoleSoulProfile(AGENT_ROLE.AGENT), role);
    assert.deepEqual(getRoleOutputDirectives(role), getRoleOutputDirectives(AGENT_ROLE.AGENT), role);
  }
});

test("已知 role 照旧取自己的表", () => {
  assert.ok(getToolRestrictions(AGENT_ROLE.PLANNER)?.allowedTools.includes("read"));
  for (const role of Object.values(AGENT_ROLE)) {
    assert.ok(getCapabilityPreset(role).tools.length > 0, role);
    assert.ok(getRoleSummary(role), role);
  }
  assert.notEqual(getRoleSummary(AGENT_ROLE.EXECUTOR), getRoleSummary(AGENT_ROLE.AGENT));
});

test("配置里 role 写成原型成员名:注册不抛,与未知 role 同样登记", () => {
  try {
    const list = PROTOTYPE_NAMES.map((role, index) => ({ id: `odd-role-${index}`, role, model: { primary: "demo/x" } }));
    registerRuntimeAgents({ agents: { list } });
    for (const [index, role] of PROTOTYPE_NAMES.entries()) {
      assert.equal(getAgentRole(`odd-role-${index}`), role.toLowerCase());
    }
  } finally {
    runtimeAgentConfigs.clear();
  }
});
