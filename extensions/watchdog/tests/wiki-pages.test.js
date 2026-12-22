/**
 * wiki-pages.test.js — wiki 整页返回 + 按路径直取(rag-todo T1)
 *
 * 两个入口:search_knowledge 对 wiki 命中返回整页全文(子块定位、父块返回);read_wiki 列页 / 按路径取页。
 * 【环境隔离】在加载任何 lib 模块之前把 HOME/USERPROFILE 指到临时目录(state-paths.js 在 import 时固化 OC),
 * 语料、索引、链接夹具全部落在假 home 里,不碰仓内 wiki/。embedding 指向死端口 → 恒走词法降级,确定性。
 */

import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_HOME = await mkdtemp(join(tmpdir(), "wiki-pages-home-"));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
process.env.WIKI_RAG_EMBED_BASE_URL = "http://127.0.0.1:9";
const FAKE_OC = join(FAKE_HOME, ".openclaw");
const OUTSIDE = join(FAKE_HOME, "outside");

const LONG_TAIL = "整页尾标 TAIL-ALPHA";
const ALPHA = `# 甲概念\n\n> 一句话定义\n\n## 是什么\n\n甲概念的正文 zebra。${"填充。".repeat(400)}\n\n## 演化\n\n调试地址 ?token=abcdef0123456789abcdef0123456789 收尾。${LONG_TAIL}\n`;
const BETA = "# 乙决策\n\n## 决策\n\n乙决策的正文 yak。\n";

await mkdir(join(FAKE_OC, "wiki", "concepts"), { recursive: true });
await mkdir(join(FAKE_OC, "wiki", "decisions"), { recursive: true });
await mkdir(join(FAKE_OC, "control-plane"), { recursive: true });
await mkdir(OUTSIDE, { recursive: true });
await writeFile(join(FAKE_OC, "wiki", "index.md"), "# 索引\n\nMETA-PAGE\n");
await writeFile(join(FAKE_OC, "wiki", "concepts", "alpha.md"), ALPHA);
await writeFile(join(FAKE_OC, "wiki", "decisions", "beta.md"), BETA);
await writeFile(join(FAKE_OC, "wiki", "concepts", "notes.txt"), "NOT-MARKDOWN");
await writeFile(join(FAKE_OC, "outside-wiki.md"), "# 库外\n\nOUTSIDE-SECRET\n");
await writeFile(join(OUTSIDE, "leak.md"), "# 链外\n\nOUTSIDE-SECRET\n");
// 目录链:Windows 用 junction(无需特权),POSIX 忽略类型参数。
await symlink(OUTSIDE, join(FAKE_OC, "wiki", "linked"), "junction");
let fileLinkMade = true;
try {
  await symlink(join(OUTSIDE, "leak.md"), join(FAKE_OC, "wiki", "concepts", "leak.md"), "file");
} catch {
  fileLinkMade = false; // Windows 无特权时建不了文件符号链接;目录链用例仍覆盖"链接指向库外"
}

const { runtimeAgentConfigs } = await import("../lib/state.js");
const { listWikiPages, readWikiPage } = await import("../lib/knowledge/wiki-pages.js");
const { buildKnowledgeTools, listKnowledgeToolNames } = await import("../lib/knowledge/knowledge-toolface.js");
const { addKnowledgeBaseSource } = await import("../lib/knowledge/knowledge-base-registry.js");
const { knowledgeBaseIndexFile } = await import("../lib/control-plane/control-plane-paths.js");
const { getToolRestrictions } = await import("../lib/security/capability-preset-registry.js");
const { AGENT_ROLE } = await import("../lib/agent/agent-metadata.js");

const logger = { info() {}, warn() {}, error() {} };
const chunk = (sourcePath, heading, text) => ({ id: `${sourcePath}#${heading}#0`, sourcePath, heading, hash: text, dim: 1, vector: [1], text });
await writeFile(join(FAKE_OC, "control-plane", "wiki-rag-index.json"), JSON.stringify({
  model: "stub", builtAt: null,
  chunks: [
    chunk("wiki/concepts/alpha.md", "是什么", "甲概念的正文 zebra quagga okapi"),
    chunk("wiki/concepts/alpha.md", "演化", "zebra quagga 演化段"),
    chunk("wiki/decisions/beta.md", "决策", "zebra 乙决策的正文 yak"),
    chunk("wiki/concepts/removed.md", "旧段", "已删页残留 ibex"),
  ],
}));

after(async () => { await rm(FAKE_HOME, { recursive: true, force: true }); });

function tool(name) {
  runtimeAgentConfigs.set("worker", { id: "worker" });
  const found = buildKnowledgeTools({ agentId: "worker", logger }).find((t) => t.name === name);
  assert.ok(found, `工具 ${name} 应物化`);
  return found;
}

// ── 列页 / 取页 ──────────────────────────────────────────────────────────────

test("listWikiPages:只列 wiki 根内的 md 页,meta 页/非 md/链接指向的库外内容都不在", async () => {
  assert.deepEqual(await listWikiPages(), [
    { path: "wiki/concepts/alpha.md", title: "甲概念" },
    { path: "wiki/decisions/beta.md", title: "乙决策" },
  ]);
});

test("readWikiPage:返回整页原文(保留标题层级),密钥已脱敏", async () => {
  const page = await readWikiPage("wiki/concepts/alpha.md");
  assert.equal(page.title, "甲概念");
  assert.ok(page.content.startsWith("# 甲概念\n"));
  assert.ok(page.content.includes("## 演化"));
  assert.ok(page.content.includes(LONG_TAIL));
  assert.equal(page.content.includes("abcdef0123456789abcdef0123456789"), false, "索引侧脱敏过的密钥不得从整页入口漏出");
});

test("readWikiPage:越界路径一律取不到(.. / 绝对 / 其它盘符 / UNC / 链接 / 反斜杠 / NUL)", async () => {
  // 前置:这些目标真实存在且可读,取不到只能是因为被拒,不是因为夹具没建成。
  assert.match(await readFile(join(FAKE_OC, "wiki", "linked", "leak.md"), "utf8"), /OUTSIDE-SECRET/);
  assert.match(await readFile(join(FAKE_OC, "wiki", "..", "outside-wiki.md"), "utf8"), /OUTSIDE-SECRET/);
  const escapes = [
    "wiki/../outside-wiki.md",
    "wiki/concepts/../../outside-wiki.md",
    "../outside/leak.md",
    "outside-wiki.md",
    join(FAKE_OC, "wiki", "concepts", "alpha.md"),
    join(OUTSIDE, "leak.md"),
    "/etc/passwd",
    "C:/Windows/win.ini",
    "D:\\secret.md",
    "\\\\host\\share\\x.md",
    "wiki/linked/leak.md",
    "wiki/concepts/leak.md",
    "wiki\\concepts\\alpha.md",
    "wiki/concepts/alpha.md\0.md",
    "wiki/index.md",
    "wiki/concepts/notes.txt",
    "wiki/concepts",
    "", null, undefined, {},
  ];
  for (const path of escapes) assert.equal(await readWikiPage(path), null, `应拒绝 ${JSON.stringify(path)}`);
  if (!fileLinkMade) console.log("(文件符号链接用例:本机无建链特权,仅以路径不存在的形式覆盖)");
});

// ── read_wiki 工具 ──────────────────────────────────────────────────────────

test("read_wiki:无 path → 页表;有 path → 整页;取不到 → 说明并指向页表,不抛", async () => {
  const read = tool("read_wiki");
  const list = await read.execute("c1", {});
  assert.deepEqual(list.details.pages.map((p) => p.path), ["wiki/concepts/alpha.md", "wiki/decisions/beta.md"]);
  const page = await read.execute("c2", { path: "wiki/decisions/beta.md" });
  assert.deepEqual(page.details, { ok: true, source: "wiki/decisions/beta.md", title: "乙决策", content: BETA });
  assert.deepEqual(JSON.parse(page.content[0].text), page.details);
  const miss = await read.execute("c3", { path: "../../openclaw.json" });
  assert.equal(miss.details.ok, false);
  assert.match(miss.details.note, /页表/);
});

// ── search_knowledge 的 wiki 命中 = 整页 ─────────────────────────────────────

test("search_knowledge:wiki 命中按页归并返回全文,次序 = 首个命中块的名次", async () => {
  const out = await tool("search_knowledge").execute("s1", { query: "zebra quagga" });
  assert.deepEqual(out.details.results.map((r) => r.source), ["wiki/concepts/alpha.md", "wiki/decisions/beta.md"]);
  assert.equal(out.details.hitCount, 2, "两个块同属一页只算一条");
  const [alpha] = out.details.results;
  assert.equal(alpha.title, "甲概念");
  assert.ok(alpha.content.includes(LONG_TAIL), "必须是整页,不是命中块");
  assert.equal(alpha.excerpt, undefined);
});

test("search_knowledge:索引里有、页已删(索引陈旧)→ 退回该块摘录", async () => {
  const out = await tool("search_knowledge").execute("s2", { query: "ibex" });
  assert.equal(out.details.results.length, 1);
  assert.equal(out.details.results[0].source, "wiki/concepts/removed.md");
  assert.equal(out.details.results[0].content, undefined);
  assert.match(out.details.results[0].excerpt, /ibex/);
});

test("search_knowledge:非 wiki 库维持 500 字摘录(单篇可达 55KB,整篇不可行)", async () => {
  await addKnowledgeBaseSource("memos", OUTSIDE, { label: "备忘录" });
  await writeFile(knowledgeBaseIndexFile("memos"), JSON.stringify({
    model: "stub", builtAt: null,
    chunks: [chunk("use guide/m.md", "段一", `gnu ${"长".repeat(900)}`), chunk("use guide/m.md", "段二", "gnu 第二段")],
  }));
  const out = await tool("search_knowledge").execute("s3", { query: "gnu" });
  assert.equal(out.details.results.length, 2, "摘录库按块返回,不归并");
  for (const hit of out.details.results) {
    assert.equal(hit.kb, "memos");
    assert.equal(hit.content, undefined);
    assert.ok(hit.excerpt.length <= 500);
  }
});

// ── 全角色可用 ──────────────────────────────────────────────────────────────

test("带工具白名单的角色都放行知识工具族(只读平台知识,无角色维度)", () => {
  for (const role of Object.values(AGENT_ROLE)) {
    const allowed = getToolRestrictions(role)?.allowedTools;
    if (!allowed) continue;
    for (const name of listKnowledgeToolNames()) assert.ok(allowed.includes(name), `${role} 的白名单缺 ${name}`);
  }
});

test("配置模板:点名了 search_knowledge 的 agent 同时点名全部知识工具", async () => {
  const template = await readFile(new URL("../../../openclaw.example.json", import.meta.url), "utf8");
  const allowLists = [...template.matchAll(/"allow": \[([^\]]*)\]/g)].map((m) => m[1]).filter((l) => l.includes("search_knowledge"));
  assert.ok(allowLists.length >= 1);
  for (const list of allowLists) for (const name of listKnowledgeToolNames()) assert.ok(list.includes(`"${name}"`), `${name} 缺席: ${list}`);
});
