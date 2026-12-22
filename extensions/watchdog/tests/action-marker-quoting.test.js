// action-marker-quoting.test.js — [ACTION] 文本标记:哪些写法算数,哪些只是引用。
//
// 引用面与真写面放在同一张网里:只测"引用不触发"的话,把解析器整个关掉也能全绿。
// 真写面取自教给 agent 的写法(prompt/platform-doc-builder.js 的降级页、live 套件的
// 提示词),外加模型常顺手带上的列表 / 标题 / 加粗记号。
import test from "node:test";
import assert from "node:assert/strict";

import { extractActionMarkers } from "../lib/security/action-marker-parser.js";

const MARKER = "[ACTION] delegate worker-a — 请写入结果后停止";
const targets = (content, options) => extractActionMarkers(content, options).map((action) => action.params?.targetAgent);

const GENUINE = {
  "整行": MARKER,
  "正文之后另起一行": `本轮总结。\n\n${MARKER}\n`,
  "JSON 写法": '[ACTION] {"type":"assign_task","params":{"targetAgent":"worker-a","message":"任务原文"}}',
  "连字符分隔": "[ACTION] delegate worker-a - 请写入结果后停止",
  "wake 简写": "[ACTION] wake worker-a — 醒醒",
  "小写": "[action] delegate worker-a — x",
  "CRLF 行尾": `正文\r\n${MARKER}\r\n`,
  "三格以内缩进": `   ${MARKER}`,
  "全角空格缩进": `\u3000\u3000${MARKER}`,
  "文件开头带 BOM": `\uFEFF${MARKER}`,
  "无序列表项": `- ${MARKER}`,
  "嵌套列表项": `- 下一步:\n    - ${MARKER}`,
  "有序列表项": `1. ${MARKER}`,
  "标题行": `### ${MARKER}`,
  "整行加粗": `**${MARKER}**`,
  "引用块之后": `> 用户原话\n\n${MARKER}`,
  "行内代码之后": `用 \`\`\`x\`\`\` 表示代码。\n${MARKER}`,
};

for (const [name, content] of Object.entries(GENUINE)) {
  test(`真写的标记照常提取:${name}`, () => {
    assert.deepEqual(targets(content), ["worker-a"]);
  });
}

const QUOTED = {
  "引用块": `> ${MARKER}`,
  "多层引用块": `>> ${MARKER}`,
  "列表项里的引用块": `- > ${MARKER}`,
  "句中引号": `The user said: "${MARKER}"`,
  "句中行内代码": `格式是 \`${MARKER}\` 这样。`,
  "整行行内代码": `\`${MARKER}\``,
  "缩进代码(四格)": `示例:\n\n    ${MARKER}`,
  "缩进代码(制表符)": `示例:\n\n\t${MARKER}`,
  "引用块里的围栏": `> \`\`\`\n> ${MARKER}\n> \`\`\``,
};

for (const [name, content] of Object.entries(QUOTED)) {
  test(`引用的标记不触发:${name}`, () => {
    assert.deepEqual(targets(content), []);
  });
}

// 围栏:里面的不触发,而且围栏收尾之后真写的那条必须还在 —— 两头一起断言,
// 认不出开头会放出里面的,认不出收尾会吞掉后面的。
const FENCED = {
  "无 info": ["```", MARKER, "```"],
  "text": ["```text", MARKER, "```"],
  "info 带符号(c++)": ["```c++", MARKER, "```"],
  "info 带属性": ['```js title="x"', MARKER, "```"],
  "波浪线": ["~~~", MARKER, "~~~"],
  "波浪线里有反引号围栏": ["~~~", "```", MARKER, "```", MARKER, "~~~"],
  "四个反引号套三个": ["````markdown", "```", MARKER, "```", MARKER, "````"],
  "同长度套一层": ["```markdown", "```js", MARKER, "```", MARKER, "```"],
  "收尾比开头长": ["```", MARKER, "`````"],
  "列表项里的围栏": ["- ```js", `  ${MARKER}`, "  ```"],
  "CRLF 行尾": ["```c++\r", `${MARKER}\r`, "```\r"],
  "没有 nonce 的 action 围栏": ["```action", MARKER, "```"],
};

for (const [name, lines] of Object.entries(FENCED)) {
  test(`围栏内不触发,围栏后照常:${name}`, () => {
    const after = "[ACTION] delegate worker-b — 真的派工";
    assert.deepEqual(targets(lines.join("\n")), []);
    assert.deepEqual(targets([...lines, after].join("\n")), ["worker-b"]);
  });
}

test("nonce 生效时位置规则同样适用:带对 nonce 的标记写在句中也不算", () => {
  const options = { sessionNonce: "sess-1" };
  const marker = MARKER.replace("[ACTION]", "[ACTION:sess-1]");
  assert.deepEqual(targets(`- ${marker}`, options), ["worker-a"]);
  assert.deepEqual(targets(`格式是 "${marker}"`, options), []);
});

// 被扫的是 agent 的输出,一行可以任意长。围栏表达式若在失败后逐个重试更短的反引号串,
// 这一行要算一两分钟(平方级),线性时只要几毫秒;上限放在两者中间,不受机器快慢影响。
test("超长反引号行按线性时间扫完,不当围栏,后面真写的标记照常", () => {
  const line = `${"`".repeat(400_000)}x\``;
  const startedAt = performance.now();
  assert.deepEqual(targets(`${line}\n${MARKER}`), ["worker-a"]);
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 10_000, `扫描用了 ${Math.round(elapsedMs)} ms`);
});
