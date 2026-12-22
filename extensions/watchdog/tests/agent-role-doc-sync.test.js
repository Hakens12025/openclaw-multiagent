// agent-role-doc-sync.test.js — 角色与运维脚本的文档说法以代码为准,防止再次漂移。
//
// 两个层次分开锁:文档对外只讲「两族」(executor 干活 / controller 前台分诊),
// 代码里的 role 标识是五个。增删 role 时第三条会红,提醒回来核对文档还成不成立。
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";

import { AGENT_IDS, AGENT_ROLE, GATEWAY_AGENT_IDS, SUPPORTED_AGENT_ROLES } from "../lib/agent/agent-metadata.js";

const readRepoFile = (name) => readFile(new URL(`../../../${name}`, import.meta.url), "utf8");

const FAMILIES = [AGENT_ROLE.EXECUTOR, AGENT_IDS.CONTROLLER].sort();
const RETIRED_ROLES = /\b(evaluator|contractor|reviewer)\b/i;

function boldNames(text) {
  return [...text.matchAll(/\*\*([a-z][a-z-]*)\*\*/g)].map((match) => match[1]).sort();
}

test("SYSTEM_MAP §3 只讲 executor / controller 两族,不提退役角色", async () => {
  const section = /^## 3\. Agent 角色\n([\s\S]*?)^## 4\./m.exec(await readRepoFile("SYSTEM_MAP.md"))?.[1];
  assert.ok(section, "SYSTEM_MAP.md 应保留「## 3. Agent 角色」一节");
  assert.match(section, /两族/);
  assert.deepEqual(boldNames(section), FAMILIES);
  assert.doesNotMatch(section, RETIRED_ROLES);
});

test("README「两族角色」与 SYSTEM_MAP 同一说法", async () => {
  const paragraph = /^- \*\*两族角色\*\*.*$/m.exec(await readRepoFile("README.md"))?.[0];
  assert.ok(paragraph, "README.md 应保留「两族角色」一条");
  assert.deepEqual(boldNames(paragraph), FAMILIES);
  assert.doesNotMatch(paragraph, RETIRED_ROLES);
});

test("role 标识恰为五个,示例配置只用其中的,controller 是唯一前台", async () => {
  assert.deepEqual([...SUPPORTED_AGENT_ROLES].sort(), ["agent", "bridge", "executor", "planner", "researcher"]);
  assert.deepEqual(Object.values(AGENT_ROLE).sort(), [...SUPPORTED_AGENT_ROLES].sort());
  assert.deepEqual([...GATEWAY_AGENT_IDS], [AGENT_IDS.CONTROLLER]);

  const roster = JSON.parse(await readRepoFile("openclaw.example.json")).agents.list
    .map((agent) => [agent.id, agent.role]);
  for (const [id, role] of roster) assert.ok(SUPPORTED_AGENT_ROLES.has(role), `${id}: ${role}`);
  assert.equal(Object.fromEntries(roster)[AGENT_IDS.CONTROLLER], AGENT_ROLE.BRIDGE);
  assert.equal(roster.some(([id]) => id === "contractor"), false, "benchmark.js 头注的依据");
});

test("benchmark.js 头注标明 LEGACY 并指向唯一测试入口", async () => {
  const header = (await readRepoFile("benchmark.js")).split("*/")[0];
  assert.match(header, /LEGACY/);
  assert.match(header, /extensions\/watchdog\/test-runner\.js/);
});

test("ssh-tunnel.sh 头注说清谁会拉起它,且与现状相符", async () => {
  const header = (await readRepoFile("ssh-tunnel.sh")).split("\nOPENCLAW_DIR=")[0];
  assert.match(header, /openclawctl\.js start.*不会拉起本脚本/);
  for (const user of ["scripts/ssh-tunnel-service.sh", "skills/qqbot-repair"]) assert.ok(header.includes(user), user);

  const ctlFiles = (await readdir(new URL("../../../scripts/ctl/", import.meta.url))).map((name) => `scripts/ctl/${name}`);
  for (const name of ["openclawctl.js", "start.sh", ...ctlFiles]) {
    assert.doesNotMatch(await readRepoFile(name), /ssh-tunnel/, name);
  }
  assert.match(await readRepoFile("scripts/ssh-tunnel-service.sh"), /ssh-tunnel\.sh/);
  assert.match(await readRepoFile("skills/qqbot-repair/SKILL.md"), /ssh-tunnel\.sh/);
});
