import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { classifyRuntimeControlPayload } from "../lib/delivery/runtime-user-facing-output.js";
import { toSlashPath } from "../lib/state.js";

test("localized read failure text is classified as runtime control residue", () => {
  const payload = [
    "[error] 读取 `/Users/hakens/.openclaw/workspaces/worker2/inbox/contract.json` 失败，需要相对路径。",
    "",
    "请提供以下信息：",
    "1. 当前会话的 inbox 目录路径",
    "2. 当前会话的 contract.json 文件路径",
  ].join("\n");

  assert.equal(
    classifyRuntimeControlPayload(payload, { outputPath: "/tmp/contract-output.md" }),
    "tool_error_text",
  );
});

test("a bare echo of the output path is residue, in the platform's own spelling too", () => {
  const outputPath = join(tmpdir(), "workspaces", "w", "output", "TC-1.md");
  for (const echo of [outputPath, toSlashPath(outputPath), join("output", "TC-1.md"), "output/TC-1.md"]) {
    assert.equal(classifyRuntimeControlPayload(echo, { outputPath }), "path_residue", echo);
  }
  assert.notEqual(classifyRuntimeControlPayload(join("output", "TC-2.md"), { outputPath }), "path_residue");
});
