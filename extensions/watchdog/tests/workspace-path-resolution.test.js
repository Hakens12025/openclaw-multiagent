import test from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { compactHomePath } from "../lib/agent/agent-enrollment-discovery.js";
import { agentWorkspace, expandHomePath, resolveWorkspacePath, runtimeAgentConfigs } from "../lib/state.js";
import { registerTestAgent } from "./helpers/register-agent.js";

test.afterEach(() => {
  runtimeAgentConfigs.clear();
});

test("relative paths resolve against the agent workspace", () => {
  const agentId = registerTestAgent(`ws-path-rel-${Date.now()}`);
  assert.equal(
    resolveWorkspacePath("outbox/result.md", agentWorkspace(agentId)),
    join(agentWorkspace(agentId), "outbox", "result.md"),
  );
});

test("ws/output/<basename> is NOT remapped to contract.output (fake-credit seam H4e closed)", () => {
  const agentId = registerTestAgent(`ws-path-noremap-${Date.now()}`);
  const localOutput = join(agentWorkspace(agentId), "output", "TC-999.md");
  // The old alias remap returned contract.output here, awarding commit credit
  // for bytes that never reached the truth file. Now the path stays itself.
  assert.equal(
    resolveWorkspacePath(localOutput, agentWorkspace(agentId)),
    localOutput,
  );
});

test("absolute paths pass through resolved; tilde expands; empty stays empty", () => {
  const agentId = registerTestAgent(`ws-path-abs-${Date.now()}`);
  const workspace = agentWorkspace(agentId);
  assert.equal(resolveWorkspacePath("/tmp/x/../y.md", workspace), resolve("/tmp/y.md"));
  assert.equal(
    resolveWorkspacePath("~/.openclaw/workspaces/z/outbox/a.md", workspace),
    join(homedir(), ".openclaw", "workspaces", "z", "outbox", "a.md"),
  );
  assert.equal(resolveWorkspacePath("", workspace), "");
});

test("compactHomePath and expandHomePath are inverses inside home; the compact form always uses '/'", () => {
  const inside = join(homedir(), ".openclaw", "workspaces", "z");
  assert.equal(compactHomePath(inside), "~/.openclaw/workspaces/z");
  assert.equal(expandHomePath("~/.openclaw/workspaces/z"), inside);
  assert.equal(compactHomePath(homedir()), "~");
  assert.equal(expandHomePath("~"), homedir());

  const sibling = `${homedir()}-other`;
  assert.equal(compactHomePath(sibling), sibling, "same prefix is not the same directory");
  assert.equal(expandHomePath("~user/x"), "~user/x", "only the own home is expanded");
  assert.equal(expandHomePath("  "), null);
});
