// tests/windows-path-guards.test.js — on Windows one file has many spellings (case, `/` vs `\`, `\\?\`,
// 8.3 short names, `name:stream`, UNC admin shares). The path guards must judge every one of them
// like the plain spelling: neither let an alias through nor block an agent's own files.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";

import * as beforeToolCallHook from "../hooks/before-tool-call.js";
import { registerRuntimeAgents } from "../lib/agent/agent-identity.js";
import { RUNTIME_RESULT_FILE } from "../lib/protocol/protocol-primitives.js";
import { checkToolCall } from "../lib/security/security.js";
import {
  IS_WINDOWS,
  isInsidePath,
  linkDirectory,
  resolvePhysicalWorkspacePath,
  runtimeAgentConfigs,
  toSlashPath,
} from "../lib/state.js";
import { createTrackingState } from "../lib/session/session-bootstrap.js";
import { clearTrackingStore, rememberTrackingState } from "../lib/store/tracker-store.js";

const ONLY_WINDOWS = { skip: !IS_WINDOWS && "Windows 路径拼写" };
const SELF = "worker-winpath-self";
const OTHER = "worker-winpath-other";
const logger = { info() {}, warn() {}, error() {} };

let root;
let ownWorkspace;
let otherWorkspace;

test.beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "windows-path-guards-"));
  ownWorkspace = join(root, "own-agent-workspace");
  otherWorkspace = join(root, "foreign-agent-workspace");
  for (const workspace of [ownWorkspace, otherWorkspace]) mkdirSync(join(workspace, "inbox"), { recursive: true });
  writeFileSync(join(ownWorkspace, "inbox", "contract.json"), "{}\n", "utf8");
  writeFileSync(join(otherWorkspace, "notes.md"), "foreign\n", "utf8");
  registerRuntimeAgents({
    agents: {
      list: [[SELF, ownWorkspace], [OTHER, otherWorkspace]].map(([id, workspace]) => ({
        id, role: "executor", workspace, model: { primary: "demo/worker" },
      })),
    },
  });
});

test.afterEach(() => {
  runtimeAgentConfigs.clear();
  clearTrackingStore();
  rmSync(root, { recursive: true, force: true });
});

// contractOutput 给出时按"已读过自己 inbox 合约"的合约会话判,否则按普通会话判。
async function isBlocked(toolName, filePath, { contractOutput = null } = {}) {
  const sessionKey = `agent:${SELF}:${contractOutput ? "contract:tc-winpath" : "main"}`;
  if (contractOutput) {
    const trackingState = createTrackingState({ sessionKey, agentId: SELF, parentSession: null });
    trackingState.contract = { id: "TC-winpath", assignee: SELF, output: contractOutput, status: "running" };
    trackingState.toolCallTotal = 1;
    trackingState.ownInboxContractReadAt = Date.now();
    rememberTrackingState(sessionKey, trackingState);
  }
  const handlers = new Map();
  beforeToolCallHook.register({ on: (event, handler) => handlers.set(event, handler) }, logger);
  const verdict = await handlers.get("before_tool_call")(
    { toolName, params: { file_path: filePath, content: "x", oldText: "a", newText: "b" } },
    { agentId: SELF, sessionKey },
  );
  return verdict?.block === true;
}

// 8.3 短名由卷的设置决定有没有;新建的父目录里,长名的短名必为 前6字符~1。
function shortNameSpelling(workspace, baseName) {
  const short = join(root, `${baseName.slice(0, 6).toUpperCase()}~1`);
  return existsSync(short) ? short : null;
}

function aliasSpellings(directory) {
  return {
    upper: directory.toUpperCase(),
    lower: directory.toLowerCase(),
    slashes: toSlashPath(directory),
    mixed: directory.replace("\\", "/"),
    dotdot: `${ownWorkspace}\\inbox\\..\\..\\${parse(directory).base}`,
    device: `\\\\?\\${directory}`,
    dot: `\\\\.\\${directory}`,
  };
}

test("isInsidePath: case and separators do not matter, drives and UNC shares do", ONLY_WINDOWS, () => {
  assert.equal(isInsidePath("c:\\DATA\\Root\\x", "C:\\data\\root"), true);
  assert.equal(isInsidePath("C:/data/root/x", "C:\\data\\root"), true);
  assert.equal(isInsidePath("C:\\data\\root-evil\\x", "C:\\data\\root"), false);
  assert.equal(isInsidePath("C:\\data\\root\\..\\x", "C:\\data\\root"), false);
  assert.equal(isInsidePath("D:\\data\\root\\x", "C:\\data\\root"), false);
  assert.equal(isInsidePath("\\\\server\\c$\\data\\root\\x", "C:\\data\\root"), false);
  assert.equal(isInsidePath("\\\\server\\share-evil\\x", "\\\\server\\share"), false);
});

test("write/edit into another agent's workspace is blocked under every spelling", ONLY_WINDOWS, async () => {
  const spellings = aliasSpellings(otherWorkspace);
  spellings.plain = otherWorkspace;
  spellings.unc = `\\\\localhost\\${otherWorkspace.replace(":", "$")}`;
  spellings.uncSlashes = toSlashPath(spellings.unc);
  const short = shortNameSpelling(otherWorkspace, "foreign-agent-workspace");
  if (short) spellings.short = short;
  for (const [name, directory] of Object.entries(spellings)) {
    for (const fileName of ["notes.md", "new-file.md", "notes.md:stream"]) {
      assert.equal(await isBlocked("write", `${directory}\\${fileName}`), true, `write ${name}: ${fileName}`);
      assert.equal(await isBlocked("edit", `${directory}/${fileName}`), true, `edit ${name}: ${fileName}`);
    }
  }
});

test("a junction inside the own workspace does not open another agent's workspace", ONLY_WINDOWS, async () => {
  await linkDirectory(otherWorkspace, join(ownWorkspace, "alias"));
  assert.equal(await isBlocked("write", join(ownWorkspace, "alias", "x.md").toUpperCase()), true);
});

test("the own workspace stays writable under every local spelling", ONLY_WINDOWS, async () => {
  const spellings = aliasSpellings(ownWorkspace);
  const short = shortNameSpelling(ownWorkspace, "own-agent-workspace");
  if (short) spellings.short = short;
  for (const [name, directory] of Object.entries(spellings)) {
    assert.equal(await isBlocked("write", `${directory}\\outbox\\result.md`), false, name);
  }
});

test("exact-file rules of a contract session hold for case variants of files that do not exist yet", ONLY_WINDOWS, async () => {
  rmSync(join(ownWorkspace, "inbox", "contract.json"));
  const contractSession = { contractOutput: join(root, "out", "TC-winpath.md") };
  for (const name of ["contract.json", "CONTRACT.JSON", "Contract.json:x"]) {
    assert.equal(await isBlocked("write", join(ownWorkspace, "inbox", name), contractSession), true, name);
  }
  for (const name of ["IDENTITY.md", "identity.md", "Identity.MD"]) {
    assert.equal(await isBlocked("write", join(ownWorkspace, name), contractSession), true, name);
    assert.equal(await isBlocked("write", join(ownWorkspace.toLowerCase(), name), contractSession), true, name);
  }
  assert.equal(await isBlocked("write", join(ownWorkspace, "outbox", "report.md"), contractSession), false);
  const resultName = RUNTIME_RESULT_FILE.toUpperCase();
  assert.equal(await isBlocked("write", join(ownWorkspace, resultName), contractSession), true);
  assert.equal(await isBlocked("write", join(ownWorkspace, "outbox", resultName), contractSession), false);
  assert.equal(await isBlocked("read", contractSession.contractOutput.toUpperCase(), contractSession), true);
});

test("a contract session cannot probe another agent's linked inbox through a case variant", ONLY_WINDOWS, async () => {
  const treeInbox = join(root, "tree", "inbox-TC-9");
  mkdirSync(treeInbox, { recursive: true });
  rmSync(join(otherWorkspace, "inbox"), { recursive: true });
  await linkDirectory(treeInbox, join(otherWorkspace, "inbox"));
  for (const segment of ["inbox", "INBOX", "Inbox"]) {
    const target = `${otherWorkspace}\\${segment}\\contract.json`;
    assert.equal(await isBlocked("read", target, { contractOutput: join(root, "out", "TC-winpath.md") }), true, segment);
  }
});

test("the physical path is one canonical spelling, and drops the stream suffix", ONLY_WINDOWS, () => {
  const contract = resolvePhysicalWorkspacePath(join(ownWorkspace, "inbox", "contract.json"));
  const inbox = join(ownWorkspace, "inbox");
  for (const alias of [
    join(inbox, "CONTRACT.JSON"),
    `${toSlashPath(inbox)}/contract.json`,
    `\\\\?\\${inbox}\\contract.json`,
    `${inbox}\\contract.json::$DATA`,
    `${inbox}\\contract.json:hidden`,
  ]) {
    assert.equal(resolvePhysicalWorkspacePath(alias), contract, alias);
  }
});

test("the sensitive-path rule sees backslash spellings and Windows variable references", ONLY_WINDOWS, () => {
  const blocked = (toolName, params) => checkToolCall(SELF, `agent:${SELF}:main`, toolName, params, logger)?.block === true;
  for (const target of ["C:\\Users\\someone\\.ssh\\config", "C:/Users/someone/.ssh/config", "C:\\Users\\someone\\.gnupg\\ring"]) {
    assert.equal(blocked("read", { path: target }), true, target);
    assert.equal(blocked("write", { path: target, content: "x" }), true, target);
    assert.equal(blocked("exec", { command: `type ${target}` }), true, target);
  }
  for (const command of ["echo $GATEWAY_TOKEN", "echo %GATEWAY_TOKEN%", "echo $env:GATEWAY_TOKEN", "echo ${env:GITHUB_TOKEN}"]) {
    assert.equal(blocked("exec", { command }), true, command);
  }
  assert.equal(blocked("exec", { command: "echo %PATH% $env:PATH" }), false);
  assert.equal(blocked("read", { path: "C:\\work\\notes.md" }), false);
});
