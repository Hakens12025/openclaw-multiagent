/**
 * knowledge-health.test.js — ghostHitRate 作为知识库健康度长期监控(rag-todo T7)
 *
 * 人工策展的知识会烂:页面被现实推翻后仍在索引里,recall@k 对此失明。ghostHitRate 记「已知被取代的页
 * 仍进 top-k」的比例;单次数值没有意义,看的是同一评测集上的走势。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { deriveGhostHealth } from "../lib/knowledge/knowledge-health.js";
import { inspectCliSystemSurface } from "../lib/cli-system/cli-surface-inspector.js";
import { getCliSystemSurface } from "../lib/cli-system/cli-surface-registry.js";
import { saveKnowledgeEvalSet, deleteKnowledgeEvalSet } from "../lib/knowledge/knowledge-eval-registry.js";
import { listKnowledgeEvalRuns, runKnowledgeEval } from "../lib/knowledge/knowledge-eval-runner.js";

const run = (completedAt, ghostHitRate, over = {}) => ({
  runId: completedAt, kind: "recall", kbId: "wiki", evalSetId: "wiki-core",
  ghostHitRate, ghostEvaluated: 4, degraded: false, completedAt, ...over,
});

test("走势:最新值高于基线 = decaying;持平或更低 = stable", () => {
  const decaying = deriveGhostHealth([run("2026-03", 0.75), run("2026-02", 0.25), run("2026-01", 0.25)]);
  assert.deepEqual(decaying, [{
    evalSetId: "wiki-core", status: "decaying", latest: 0.75, baseline: 0.25, delta: 0.5, ghostEvaluated: 4,
    points: [
      { runId: "2026-01", at: "2026-01", ghostHitRate: 0.25 },
      { runId: "2026-02", at: "2026-02", ghostHitRate: 0.25 },
      { runId: "2026-03", at: "2026-03", ghostHitRate: 0.75 },
    ],
  }]);
  assert.equal(deriveGhostHealth([run("2026-02", 0.25), run("2026-01", 0.5)])[0].status, "stable");
});

test("只有一个点 = baseline(还没有走势)", () => {
  const [health] = deriveGhostHealth([run("2026-01", 0.5)]);
  assert.deepEqual([health.status, health.delta], ["baseline", 0]);
});

// 三种不可比:降级 run(词法-only 与 hybrid 名次不同口径)、没有标注、标注数变了(分母换了)。
test("不可比的 run 不进走势:降级 / 无标注 / 标注数与最新一次不同 / 非 recall", () => {
  const [health] = deriveGhostHealth([
    run("2026-06", 0.5),
    run("2026-05", 1, { degraded: true }),
    run("2026-04", null, { ghostEvaluated: 0 }),
    run("2026-03", 0, { ghostEvaluated: 2 }),
    run("2026-02", 0, { kind: "faithfulness" }),
    run("2026-01", 0.5),
  ]);
  assert.deepEqual(health.points.map((p) => p.at), ["2026-01", "2026-06"]);
  assert.equal(health.status, "stable");
});

test("从未量到 = unmeasured,与「量到且健康」分开说", () => {
  const [health] = deriveGhostHealth([run("2026-01", null, { ghostEvaluated: 0 })]);
  assert.deepEqual([health.status, health.latest, health.points], ["unmeasured", null, []]);
  assert.deepEqual(deriveGhostHealth([]), []);
});

test("inspect.knowledge_health:注册 + 默认查 wiki", async () => {
  assert.equal(getCliSystemSurface("inspect.knowledge_health")?.family, "inspect");
  const out = await inspectCliSystemSurface({ surfaceId: "inspect.knowledge_health" });
  assert.equal(out.kbId, "wiki");
  assert.ok(Array.isArray(out.evalSets));
});

// 长期监控的历史不能被别的库冲掉:此前 100 条是全局上限,一轮 memos A/B 就能把 wiki 的走势挤空。
test("运行历史按评测集各自封顶,别的评测集刷屏不挤掉它", async () => {
  const stamp = Date.now();
  const quiet = `quiet-${stamp}`;
  const noisy = `noisy-${stamp}`;
  const cases = [{ query: "zz 不存在的词", expectedSourcePath: "wiki/x.md", category: "c" }];
  try {
    await saveKnowledgeEvalSet({ kbId: "wiki", evalSetId: quiet, cases });
    await saveKnowledgeEvalSet({ kbId: "wiki", evalSetId: noisy, cases });
    await runKnowledgeEval("wiki", quiet);
    for (let i = 0; i < 101; i += 1) await runKnowledgeEval("wiki", noisy);
    assert.equal((await listKnowledgeEvalRuns({ kbId: "wiki", evalSetId: quiet, limit: 500 })).length, 1);
    assert.equal((await listKnowledgeEvalRuns({ kbId: "wiki", evalSetId: noisy, limit: 500 })).length, 100);
  } finally {
    await deleteKnowledgeEvalSet("wiki", quiet);
    await deleteKnowledgeEvalSet("wiki", noisy);
  }
});
