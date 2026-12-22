/**
 * wiki-single-entry.test.js — wiki 单入口(rag-todo T6)
 *
 * 此前 wiki 有两条检索入口(searchWiki 直读索引文件 / searchKb("wiki") 经 spec)和两条建库入口
 * (开机与 apply.wiki_reindex 直调 buildWikiRagIndex / buildKbIndex("wiki") 经 spec)。直读那条拿不到
 * KB spec,per-KB 参数加上去会单入口静默失效。本文件锁两件事:
 *  ① 三个检索消费者(inspect 面 / grounding 回落 / knowledge suite)都落到 searchKb("wiki");
 *  ② lib/knowledge 之外没有代码直接碰 wiki 索引的建/读函数。
 */

import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import * as realKnowledgeBase from "../lib/knowledge/knowledge-base.js";
import * as wikiSearch from "../lib/knowledge/wiki-rag-search.js";

const kbCalls = [];
mock.module("../lib/knowledge/knowledge-base.js", {
  namedExports: {
    ...realKnowledgeBase,
    searchKb: async (kbId, query, options) => {
      kbCalls.push({ kbId, query, options });
      return { ok: true, degraded: false, results: [{ sourcePath: "wiki/concepts/a.md", heading: "A", text: "正文" }] };
    },
  },
});

const { inspectCliSystemSurface } = await import("../lib/cli-system/cli-surface-inspector.js");
const { retrieveGroundingNotes } = await import("../lib/operator/operator-knowledge.js");

test.beforeEach(() => { kbCalls.length = 0; });

test("wiki 种子规格不带 sources(语料根由 wiki 专用读页器决定,字段从未被读)", async () => {
  const wiki = await realKnowledgeBase.getKnowledgeBaseSpec("wiki");
  assert.equal(Object.hasOwn(wiki, "sources"), false);
  const summary = await realKnowledgeBase.summarizeKnowledgeBases();
  const row = summary.knowledgeBases.find((kb) => kb.id === "wiki");
  assert.deepEqual(row.sources, [], "概览面形状不变:sources 仍是数组");
});

test("wiki-rag-search 只剩无库绑定核心,没有直读 wiki 索引的检索入口", () => {
  assert.equal(wikiSearch.searchWiki, undefined);
  assert.equal(wikiSearch.searchWikiVector, undefined);
  assert.equal(typeof wikiSearch.hybridSearchOverIndex, "function");
});

test("inspect.knowledge_search 经 searchKb('wiki')", async () => {
  const out = await inspectCliSystemSurface({
    surfaceId: "inspect.knowledge_search",
    params: { query: "传送带", topK: "3" },
  });
  assert.equal(out.ok, true);
  assert.deepEqual(kbCalls, [{ kbId: "wiki", query: "传送带", options: { topK: 3 } }]);
});

test("grounding 无 agentId 回落经 searchKb('wiki'),note 不带 kbId", async () => {
  const notes = await retrieveGroundingNotes("传送带", 4);
  assert.deepEqual(kbCalls, [{ kbId: "wiki", query: "传送带", options: { topK: 4 } }]);
  assert.deepEqual(notes, [{ title: "A", sourcePath: "wiki/concepts/a.md", excerpt: "正文" }]);
});

// 源扫描:建库侧(开机 reindex / apply.wiki_reindex)走不进 mock,用扫描锁住。
test("lib/knowledge 之外不直接引用 wiki 索引的建/读函数", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = [join(root, "index.js")];
  for (const top of ["lib", "hooks", "routes"]) {
    for (const entry of await readdir(join(root, top), { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".js")) files.push(join(entry.parentPath, entry.name));
    }
  }
  const offenders = [];
  for (const file of files) {
    const rel = relative(root, file).split(sep).join("/");
    if (rel.startsWith("lib/knowledge/")) continue;
    if (/\b(?:buildWikiRagIndex|loadWikiRagIndex|searchWiki)\b/.test(await readFile(file, "utf8"))) offenders.push(rel);
  }
  assert.deepEqual(offenders, []);
});
