// 本地微基准，不把设备相关的时延设为 CI 门槛。浏览器端另测输入、长任务与 DOM 身份。
import assert from "node:assert/strict";
import { createMarkdownSplitter } from "../src/lib/markdownBlocks.ts";
import { createMarkdownEngine, parseMarkdown } from "../src/lib/content/markdown.ts";
import { applyMarkdownPatch } from "../src/lib/content/tablePatch.ts";

const samples = new Map();
function time(name, work) {
  const start = performance.now();
  const result = work();
  const values = samples.get(name) ?? [];
  values.push(performance.now() - start);
  samples.set(name, values);
  return result;
}

const splitter = createMarkdownSplitter(320);
const paragraph = "这是一个**示例段落**，含有 `inline`、列表说明和中文正文。\n\n";
let text = "";
let settledCount = 0;
parseMarkdown(paragraph);
while (text.length < 100_000) {
  text += paragraph;
  const blocks = time("分块（累计十万字符）", () => splitter.update(text));
  time("普通正文：变化块解析", () => {
    for (let i = settledCount; i < blocks.settled.length; i++) parseMarkdown(blocks.settled[i]);
    parseMarkdown(blocks.tail);
  });
  settledCount = blocks.settled.length;
}
const { settled, tail } = splitter.update(text);
assert.equal(settled.join("") + tail, text);

const engine = createMarkdownEngine();
let table = "| 编号 | 名称 | 备注 |\n| ---: | :--- | --- |\n";
let tree = engine.parse({ documentId: 1, base: 0, delta: table, streaming: true }, 1).tree;
for (let base = 1; base <= 100; base++) {
  const delta = Array.from({ length: 10 }, (_, i) => `| ${base * 10 + i - 10} | **项目** | \`状态\` |\n`).join("");
  table += delta;
  const result = time("后台：追加十行", () => engine.parse({ documentId: 1, base, delta, streaming: true }, base + 1));
  assert.equal(result.kind, "rows");
  assert.equal(result.rows.length, 10);
  const patch = time("结构化复制：十行补丁", () => structuredClone(result));
  tree = time("主线程：千行表格增量合并", () => applyMarkdownPatch(tree, patch));
}
assert.deepEqual(tree, parseMarkdown(table));
console.log(`Node ${process.version}，正文 ${text.length} 字符，稳定段 ${settledCount}，表格 1000 行。单位 ms，不含 React 和 DOM。`);
for (const [name, values] of samples) {
  values.sort((a, b) => a - b);
  const percentile = (q) => values[Math.ceil(q * values.length) - 1].toFixed(3);
  console.log(`${name}  n=${values.length}  p50=${percentile(0.5)}  p95=${percentile(0.95)}`);
}
