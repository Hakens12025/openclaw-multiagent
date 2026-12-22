// tests/child-process-windows-hide.test.js — 源码守卫:产品代码起子进程必须带 windowsHide: true。
// 网关在 Windows 上没有自己的控制台,漏掉这一项,每起一个子进程用户桌面就闪一个黑窗口。
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { toSlashPath } from "../lib/state.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SKIPPED_DIRS = new Set(["node_modules", "dist", "tests", ".git"]);

const EXEMPT = new Map([
  ["extensions/watchdog/lib/agent/agent-reveal-file.js", "打开的就是给用户看的文件管理器窗口"],
  ["scripts/public-sync.js", "靠 rsync/grep 干活,Windows 上跑不起来"],
]);

const SPAWN_CALL = /(?<![.\w])(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\(/g;

// 从左括号起取到配对的右括号(字符串里的括号不计)。
function callText(source, openIndex) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")" && (depth -= 1) === 0) return source.slice(openIndex, i + 1);
  }
  return source.slice(openIndex);
}

function callsWithoutWindowsHide(source) {
  if (!source.includes("child_process")) return [];
  return [...source.matchAll(SPAWN_CALL)]
    .map((match) => callText(source, match.index + match[0].length - 1))
    .filter((text) => !/windowsHide:\s*true/.test(text));
}

async function listSources(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) files.push(...await listSources(path));
    } else if (/\.(?:js|mjs|cjs|ts)$/.test(entry.name)) files.push(path);
  }
  return files;
}

test("扫描器认得出漏掉的调用,也不误报", () => {
  const source = (call) => `import { spawn } from "node:child_process";\n${call}`;
  assert.equal(callsWithoutWindowsHide(source('spawn("a)", ["b"], { cwd: f(1) });')).length, 1);
  assert.equal(callsWithoutWindowsHide(source('spawn("a)", ["b"], { cwd: f(1), windowsHide: true });')).length, 0);
  assert.equal(callsWithoutWindowsHide(source('pattern.exec("x"); spawnThing("y");')).length, 0);
});

test("产品代码的每个子进程调用都带 windowsHide: true", async () => {
  const files = [
    ...["benchmark.js", "openclawctl.js"].map((name) => join(REPO_ROOT, name)),
    ...await listSources(join(REPO_ROOT, "scripts")),
    ...await listSources(join(REPO_ROOT, "extensions")),
  ];
  const violations = [];
  for (const file of files) {
    const name = toSlashPath(relative(REPO_ROOT, file));
    if (EXEMPT.has(name)) continue;
    for (const call of callsWithoutWindowsHide(await readFile(file, "utf8").catch(() => ""))) {
      violations.push(`${name}: ${call.slice(0, 80)}`);
    }
  }
  assert.ok(files.length > 100, "应扫到产品源码");
  assert.deepEqual(violations, []);
});
