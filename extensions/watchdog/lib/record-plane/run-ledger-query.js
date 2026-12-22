// lib/record-plane/run-ledger-query.js — 运行账查询:过滤 / 排序 / 聚合 / 抽样(纯函数,零依赖)
//
// 为什么是结构化查询而不是向量检索:运行记录是同一张表单的高重复模板,嵌入空间塌缩;而对它的提问九成是
// 过滤、聚合、抽样,正确性靠类型与字段名,不靠相似度。所以写错的查询一律抛错 —— 未知字段静默返回空集,
// 比报错更误导。
//
// 语法(HTTP query 与 CLI 参数都能直接写):
//   filter   逗号分隔取交集(值里要含逗号就传数组):agentId=worker-a,executeMs>=60000,flags~contradicted
//            运算符 = != > >= < <= ~(包含,不分大小写);时间字段可写 2026-12-01;null 用 =null / !=null
//   sort     逗号分隔,前缀 - 为降序;null 恒在末尾。缺省 -gseq(最近的在前)
//   groupBy  逗号分隔的分组字段;metrics = 要给分位数的数值字段
//   sample   抽几条;seed 复现;stratify = 分层字段
//
// 证据列(字段表里 store: "trace")按需补:查询用到它们 → 先用其余条件收窄,再给剩下的行补;没用到 → 只给
// 最终返回的行补。

import { sha256Hex } from "../core/sha256-hex.js";
import { RUN_LEDGER_FIELDS } from "./run-ledger.js";

const DEFAULT_LIMIT = 50;
const DEFAULT_SEED = "0";
const FILTER_PATTERN = /^([A-Za-z]+)(!=|>=|<=|=|>|<|~)([^]*)$/;
const ORDERED_TYPES = new Set(["number", "time"]);

const needsEvidence = (name) => RUN_LEDGER_FIELDS[name].store === "trace";

const splitList = (value) => (Array.isArray(value) ? value : String(value ?? "").split(","))
  .map((item) => String(item).trim()).filter(Boolean);

function fieldType(name) {
  if (!Object.hasOwn(RUN_LEDGER_FIELDS, name)) {
    throw new Error(`run_ledger: 未知字段 ${JSON.stringify(name)}(可用:${Object.keys(RUN_LEDGER_FIELDS).join(", ")})`);
  }
  return RUN_LEDGER_FIELDS[name].type;
}

function scalarField(name, purpose) {
  if (fieldType(name) === "list") throw new Error(`run_ledger: 列表字段 ${name} 不能用于${purpose}`);
  return name;
}

function parseOperand(name, type, raw) {
  if (raw === "null") return null;
  if (type === "boolean") {
    if (raw !== "true" && raw !== "false") throw new Error(`run_ledger: ${name} 的值 ${JSON.stringify(raw)} 不是 true/false`);
    return raw === "true";
  }
  if (!ORDERED_TYPES.has(type)) return raw;
  let value = raw.trim() === "" ? NaN : Number(raw);
  if (type === "time" && Number.isNaN(value)) value = Date.parse(raw);
  if (Number.isNaN(value)) throw new Error(`run_ledger: ${name} 的值 ${JSON.stringify(raw)} ${type === "time" ? "不是时间" : "不是数字"}`);
  return value;
}

function parseCondition(text) {
  const match = FILTER_PATTERN.exec(text);
  if (!match) throw new Error(`run_ledger: 无法解析过滤条件 ${JSON.stringify(text)}(形如 agentId=worker-a)`);
  const [, name, op, raw] = match;
  return { name, matches: buildPredicate(name, op, raw) };
}

function buildPredicate(name, op, raw) {
  const type = fieldType(name);
  if (op === "~") {
    if (type !== "string" && type !== "list") throw new Error(`run_ledger: ${name} 不支持 ~(只用于文本与列表)`);
    const needle = raw.toLowerCase();
    return (row) => [row[name] ?? []].flat().some((item) => item.toLowerCase().includes(needle));
  }
  const operand = parseOperand(name, type, raw);
  if (type === "list" && operand !== null) throw new Error(`run_ledger: 列表字段 ${name} 不支持 ${op},用 ~`);
  if (op === "=") return (row) => row[name] === operand;
  if (op === "!=") return (row) => row[name] !== operand;
  if (!ORDERED_TYPES.has(type) || operand === null) throw new Error(`run_ledger: ${name} 不支持 ${op}(只用于数字与时间)`);
  const compare = { ">": (v) => v > operand, ">=": (v) => v >= operand, "<": (v) => v < operand, "<=": (v) => v <= operand }[op];
  return (row) => row[name] != null && compare(row[name]);
}

function parseSort(sort) {
  return splitList(sort).map((item) => {
    const descending = item.startsWith("-");
    return { name: scalarField(descending ? item.slice(1) : item, "排序"), sign: descending ? -1 : 1 };
  });
}

function compareBy(keys) {
  return (a, b) => {
    for (const { name, sign } of keys) {
      if (a[name] === b[name]) continue;
      if (a[name] == null) return 1;
      if (b[name] == null) return -1;
      return a[name] < b[name] ? -sign : sign;
    }
    return a.gseq - b.gseq;
  };
}

function parseCount(value, name) {
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1) throw new Error(`run_ledger: ${name} 须为正整数,收到 ${JSON.stringify(value)}`);
  return count;
}

// 线性插值分位数。values 必须已升序。
export function quantile(values, q) {
  if (values.length === 0) return null;
  const position = (values.length - 1) * q;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return values[low] + (values[high] - values[low]) * (position - low);
}

export function summarizeMetric(rows, name) {
  const values = rows.map((row) => row[name]).filter((value) => value != null).sort((a, b) => a - b);
  return {
    n: values.length,
    mean: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null,
    min: values[0] ?? null,
    p50: quantile(values, 0.5),
    p90: quantile(values, 0.9),
    p99: quantile(values, 0.99),
    max: values.at(-1) ?? null,
  };
}

function metricField(name) {
  if (fieldType(name) !== "number") throw new Error(`run_ledger: metrics 只收数值字段,${name} 不是`);
  return name;
}

function aggregate(rows, names, metricNames) {
  const groups = Map.groupBy(rows, (row) => JSON.stringify(names.map((name) => row[name])));
  return [...groups.values()].map((groupRows) => ({
    key: Object.fromEntries(names.map((name) => [name, groupRows[0][name]])),
    count: groupRows.length,
    metrics: Object.fromEntries(metricNames.map((name) => [name, summarizeMetric(groupRows, name)])),
  })).sort((a, b) => b.count - a.count);
}

// 可复现抽样:按 sha256(seed | runId | contractId) 排序取前 N —— 结果只由 seed 与行的身份决定,与行序无关,
// 账增长后老样本也大体不动。分层时各层轮流出一条(等额而非按比例),稀有层(失败、中断)才抽得到;
// 层大小一并返回,要还原总体比例自行加权。
function drawSample(rows, { size, seed, stratify }) {
  const strata = [...Map.groupBy(rows, (row) => (stratify ? String(row[stratify]) : "all"))]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, members]) => ({
      key,
      members: members
        .map((row) => ({ row, rank: sha256Hex(`${seed}|${row.runId}|${row.contractId}`) }))
        .sort((a, b) => (a.rank < b.rank ? -1 : 1))
        .map(({ row }) => row),
      sampled: 0,
    }));
  const picked = [];
  const target = Math.min(size, rows.length);
  while (picked.length < target) {
    for (const stratum of strata) {
      if (picked.length === target || stratum.sampled === stratum.members.length) continue;
      picked.push(stratum.members[stratum.sampled]);
      stratum.sampled += 1;
    }
  }
  return { picked, strata: strata.map(({ key, members, sampled }) => ({ key, size: members.length, sampled })) };
}

export function queryRunLedger(rows, { filter, sort = "-gseq", limit = DEFAULT_LIMIT, groupBy, metrics, sample, seed = DEFAULT_SEED, stratify } = {}, { attachEvidence = () => {} } = {}) {
  // 先把整条查询解析完再动数据:写错的查询不该因为恰好没有行而蒙混过去。
  const conditions = splitList(filter).map(parseCondition);
  const sortKeys = parseSort(sort);
  const groupNames = splitList(groupBy).map((name) => scalarField(name, "分组"));
  const metricNames = splitList(metrics).map(metricField);
  const stratum = stratify ? scalarField(stratify, "分层") : null;
  const max = parseCount(limit, "limit");
  const sampleSize = sample ? parseCount(sample, "sample") : null;
  if (groupNames.length && sampleSize) throw new Error("run_ledger: groupBy 与 sample 不能同用(先抽样再聚合会把样本当总体)");

  const apply = (input, list) => input.filter((row) => list.every(({ matches }) => matches(row)));
  let matched = apply(rows, conditions.filter(({ name }) => !needsEvidence(name)));
  const evidenceUsed = [
    ...conditions, ...(groupNames.length || sampleSize ? [] : sortKeys),
    ...[...groupNames, ...metricNames, ...(stratum ? [stratum] : [])].map((name) => ({ name })),
  ].some(({ name }) => needsEvidence(name));
  if (evidenceUsed) {
    matched.forEach(attachEvidence);
    matched = apply(matched, conditions.filter(({ name }) => needsEvidence(name)));
  }

  if (groupNames.length) return { matched: matched.length, groups: aggregate(matched, groupNames, metricNames) };
  const result = { matched: matched.length };
  if (sampleSize) {
    const { picked, strata } = drawSample(matched, { size: sampleSize, seed, stratify: stratum });
    result.sample = { seed: String(seed), stratify: stratum, strata };
    result.rows = picked;
  } else {
    result.truncated = matched.length > max;
    result.rows = matched.sort(compareBy(sortKeys)).slice(0, max);
  }
  if (!evidenceUsed) result.rows.forEach(attachEvidence);
  return result;
}
