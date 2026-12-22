// lib/knowledge/knowledge-health.js — 知识库健康度走势(由评测运行历史派生,不落盘,随时可重算)
//
// 人工策展的知识会烂:页面被现实推翻后仍在索引里,recall@k 对此失明(外部实测 3 周 96% → 9 周 72%)。
// ghostHitRate = 带 ghost 标注的用例里,已知被取代的页仍进 top-k 的比例。单次数值由语料决定、没有好坏
// 刻度,有意义的是**同一评测集上的走势**:升高 = 过时内容正在变得更容易被检回。它是监控量,不是门。
//
// 检索对同一语料是确定性的,所以基线之上的任何升高都是真变化,不设容差。

const STATUS = Object.freeze({ UNMEASURED: "unmeasured", BASELINE: "baseline", STABLE: "stable", DECAYING: "decaying" });

// runs = listKnowledgeEvalRuns 的输出(newest-first)。逐评测集给出一条走势。
export function deriveGhostHealth(runs) {
  const bySet = new Map();
  for (const run of Array.isArray(runs) ? runs : []) {
    // 降级 run 是词法-only 的名次,与 hybrid 不同口径,不进走势。
    if (run?.kind !== "recall" || run.degraded) continue;
    if (!bySet.has(run.evalSetId)) bySet.set(run.evalSetId, []);
    bySet.get(run.evalSetId).push(run);
  }
  return [...bySet].map(([evalSetId, setRuns]) => {
    const measured = setRuns.filter((run) => run.ghostHitRate != null);
    if (measured.length === 0) {
      return { evalSetId, status: STATUS.UNMEASURED, latest: null, baseline: null, delta: null, ghostEvaluated: 0, points: [] };
    }
    // 标注增减会换分母,只与「标注数同最新一次」的点比;补标注 = 重立基线。
    const { ghostEvaluated } = measured[0];
    const points = measured
      .filter((run) => run.ghostEvaluated === ghostEvaluated)
      .reverse()
      .map((run) => ({ runId: run.runId, at: run.completedAt, ghostHitRate: run.ghostHitRate }));
    const baseline = points[0].ghostHitRate;
    const latest = points.at(-1).ghostHitRate;
    const status = points.length === 1 ? STATUS.BASELINE : latest > baseline ? STATUS.DECAYING : STATUS.STABLE;
    return { evalSetId, status, latest, baseline, delta: Number((latest - baseline).toFixed(4)), ghostEvaluated, points };
  });
}
