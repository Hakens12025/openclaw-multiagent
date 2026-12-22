// tests/after-tool-call-delivery-cleanup.test.js — 终端投递件(deliveries/*.json)读后 5s 自动清;
// 路径用本机分隔符,Windows 的反斜杠路径也要认得。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import * as afterToolCallHook from "../hooks/after-tool-call.js";

test("a consumed delivery file is deleted, other json files are left alone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const root = mkdtempSync(join(tmpdir(), "delivery-cleanup-"));
  const logger = { info() {}, warn() {}, error() {} };
  const handlers = new Map();
  afterToolCallHook.register({ on: (event, handler) => handlers.set(event, handler) }, logger);
  try {
    const delivery = join(root, "deliveries", "d-1.json");
    const other = join(root, "notes", "d-1.json");
    for (const file of [delivery, other]) {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "{}", "utf8");
      await handlers.get("after_tool_call")(
        { toolName: "read", params: { file_path: file } },
        { agentId: "controller", sessionKey: "agent:controller:main" },
      );
    }
    t.mock.timers.tick(5000);
    for (let i = 0; i < 200 && existsSync(delivery); i += 1) await nextTurn();
    assert.equal(existsSync(delivery), false);
    assert.equal(existsSync(other), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
