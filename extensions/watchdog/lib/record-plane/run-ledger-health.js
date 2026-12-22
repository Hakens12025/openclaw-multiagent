// lib/record-plane/run-ledger-health.js — 运行健康指标:从运行账派生,不落盘(rag-todo T2)
//
// 要抓的是**惯性高报**:agent 每轮都自评满分,而平台核对出来的不是。单轮自评没有意义,按 agent 累积的偏差
// 才有。口径:只比「自评过、且平台真的量过」的轮次;没量过就报 n=0,不当成零偏差。
//
// 同一函数出两种视图:by=["agentId"] 是累积值;by=["agentId","week"] 是周快照。快照不持久化 ——
// records.db 只增不删,历史周随时重算得出同样的数,存一份反而会过期。

import { summarizeMetric } from "./run-ledger-query.js";

const SELF_RATING_MIN = 1;
const SELF_RATING_MAX = 5;

const round4 = (value) => (value == null ? null : Number(value.toFixed(4)));
const ratio = (part, whole) => (whole > 0 ? round4(part / whole) : null);
const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);

// 自评 1-5 → 0-1,与 measuredQuality 同刻度。
const normalizeRating = (rating) => (rating - SELF_RATING_MIN) / (SELF_RATING_MAX - SELF_RATING_MIN);

function calibrate(rows) {
  const selfReported = rows.filter((row) => row.selfQuality != null);
  const pairs = selfReported.filter((row) => row.measuredQuality != null);
  const selfMean = mean(pairs.map((row) => normalizeRating(row.selfQuality)));
  const measuredMean = mean(pairs.map((row) => row.measuredQuality));
  return {
    n: pairs.length,
    selfReported: selfReported.length,
    selfMean: round4(selfMean),
    measuredMean: round4(measuredMean),
    bias: pairs.length ? round4(selfMean - measuredMean) : null, // 正 = 高报
  };
}

function summarizeGroup(rows) {
  const closed = rows.filter((row) => row.closedAt != null);
  const completed = closed.filter((row) => row.terminalStatus === "completed").length;
  const checked = closed.filter((row) => row.expectationsChecked > 0);
  const declaredCompleted = closed.filter((row) => row.declaredStatus === "completed").length;
  const flagged = (flag) => closed.filter((row) => row.flags.includes(flag)).length;
  const { n, p50, p90, p99 } = summarizeMetric(closed, "executeMs");
  return {
    contracts: rows.length,
    closed: closed.length,
    completed,
    completionRate: ratio(completed, closed.length),
    interrupted: flagged("interrupted"),
    executeMs: { n, p50, p90, p99 },
    expectations: { n: checked.length, matchRate: round4(mean(checked.map((row) => row.measuredQuality))) },
    claims: { declaredCompleted, contradicted: flagged("claim_contradicted"), contradictionRate: ratio(flagged("claim_contradicted"), declaredCompleted) },
    calibration: calibrate(closed),
  };
}

// by 里有 week 时未收口的合约没有归属周,不进快照。
export function summarizeRunHealth(rows, { by }) {
  const scoped = by.includes("week") ? rows.filter((row) => row.week != null) : rows;
  const groups = [...Map.groupBy(scoped, (row) => JSON.stringify(by.map((name) => row[name])))];
  return groups
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, groupRows]) => ({
      ...Object.fromEntries(by.map((name) => [name, groupRows[0][name]])),
      ...summarizeGroup(groupRows),
    }));
}
