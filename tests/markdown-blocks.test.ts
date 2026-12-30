import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  createMarkdownSplitter,
  splitStreamingMarkdownBlocks,
} from "../src/lib/markdownBlocks.ts";
import type { StreamingMarkdownSplit } from "../src/lib/markdownBlocks.ts";

function joined(split: StreamingMarkdownSplit): string {
  return split.settled.join("") + split.tail;
}

function assertMatchesSingle(
  split: StreamingMarkdownSplit,
  markdown: string,
  chunkChars: number
): void {
  assert.equal(joined(split), markdown);
  assert.deepEqual(split, splitStreamingMarkdownBlocks(markdown, chunkChars));
}

function mixedDocument(): string {
  const paragraph = `第一段：${"流式分块内容".repeat(50)}`;
  const second = `第二段：${"继续补全段落".repeat(60)}`;
  const fence = "```ts\nconst a = 1;\n\nconst b = 2;\n```";
  const math = "$$\na = b + c\n\nc = d\n$$";
  const bullets = Array.from(
    { length: 8 },
    (_, i) => `- 列表项 ${i}：${"要点".repeat(12)}`
  ).join("\n\n");
  const table = "| 名称 | 值 |\n| --- | --- |\n| alpha | 1 |\n| beta | 2 |";
  const setext = "标题文字\n======\n\n正文段落";
  const quote = "> 引用第一行\n> 引用第二行";
  return (
    [
      paragraph,
      fence,
      second,
      math,
      bullets,
      table,
      setext,
      quote,
      "结尾 `inline` 和 $x$ 文本",
    ].join("\n\n") + "\n"
  );
}

function stressDocument(minLength: number): string {
  let doc = "";
  for (let i = 0; doc.length < minLength; i += 1) {
    let block: string;
    switch (i % 5) {
      case 0:
        block = `## 小节 ${i}\n\n${"这是用于压力测试的较长段落。".repeat(18 + (i % 7))}`;
        break;
      case 1:
        block = Array.from(
          { length: 5 },
          (_, j) => `- 条目 ${i}-${j}：${"内容".repeat(8)}`
        ).join("\n  ");
        break;
      case 2:
        block = "```ts\n" + `const v${i} = ${i};\n`.repeat(6) + "```";
        break;
      case 3:
        block = `| 键 | 值 |\n| --- | --- |\n| a${i} | ${i} |\n| b${i} | ${i * 2} |`;
        break;
      default:
        block = `$$\nx_${i} = y_${i}\n$$`;
        break;
    }
    doc += `${doc ? "\n\n" : ""}${block}`;
  }
  return doc;
}

describe("createMarkdownSplitter", () => {
  it("增量追加在每个前缀上与单次切分一致（LF/CRLF 与多种分片大小）", () => {
    const lf = mixedDocument();
    for (const eol of ["\n", "\r\n"]) {
      const doc = eol === "\n" ? lf : lf.replace(/\n/g, "\r\n");
      for (const chunkChars of [97, 320, 1200]) {
        const splitter = createMarkdownSplitter(chunkChars);
        const sizes = [1, 2, 3, 5, 8, 13, 21, 34, 55, 89];
        let end = 0;
        let step = 0;
        let previousResult = splitter.update("");
        assertMatchesSingle(previousResult, "", chunkChars);
        while (end < doc.length) {
          end = Math.min(doc.length, end + sizes[step % sizes.length]);
          step += 1;
          const prefix = doc.slice(0, end);
          const next = splitter.update(prefix);
          assertMatchesSingle(next, prefix, chunkChars);
          assert.ok(next.settled.length >= previousResult.settled.length);
          for (let i = 0; i < previousResult.settled.length; i += 1) {
            assert.equal(next.settled[i], previousResult.settled[i]);
          }
          previousResult = next;
        }
        assert.deepEqual(previousResult, splitStreamingMarkdownBlocks(doc, chunkChars));
      }
    }
  });

  it("复用稳定前缀与数组引用，且不修改已返回结果", () => {
    const splitter = createMarkdownSplitter(120);
    const para = "甲".repeat(150);

    const first = splitter.update(`${para}\n\n`);
    assert.deepEqual(first, { settled: [], tail: `${para}\n\n` });
    const firstSettled = first.settled;

    const second = splitter.update(`${para}\n\n下一段`);
    assert.deepEqual(second, { settled: [`${para}\n\n`], tail: "下一段" });
    assert.notEqual(second.settled, firstSettled);
    assert.equal(firstSettled.length, 0);
    assert.equal(first.settled, firstSettled);

    const third = splitter.update(`${para}\n\n下一段\n\n${"乙".repeat(30)}`);
    assert.equal(third.settled, second.settled);
    assert.equal(third.settled.length, 1);
    assert.equal(third.tail, `下一段\n\n${"乙".repeat(30)}`);

    const fourthDoc = `${para}\n\n下一段\n\n${"乙".repeat(130)}\n\n${"丙".repeat(10)}`;
    const fourth = splitter.update(fourthDoc);
    assert.equal(fourth.settled.length, 2);
    assert.equal(fourth.settled[0], second.settled[0]);
    assert.equal(fourth.settled[1], `下一段\n\n${"乙".repeat(130)}\n\n`);
    assert.equal(fourth.tail, "丙".repeat(10));
    // 旧结果与旧数组保持原样。
    assert.equal(second.settled.length, 1);
    assert.equal(third.settled.length, 1);
    assert.equal(third.tail, `下一段\n\n${"乙".repeat(30)}`);
  });

  it("引用定义/脚注定义跨块出现时与整篇不切分一致，reset 后可重新开始", () => {
    const para = "段落内容".repeat(40);
    const base = `${para}\n\n${para}\n\n`;
    const chunkChars = 120;

    const initial = createMarkdownSplitter(chunkChars);
    assert.deepEqual(initial.update(`${base}尾部`), {
      settled: [`${para}\n\n`, `${para}\n\n`],
      tail: "尾部",
    });

    for (const marker of ["[^1]: 脚注说明", "[id]: https://example.com"]) {
      const splitter = createMarkdownSplitter(chunkChars);
      let current = `${base}尾部`;
      let res = splitter.update(current);
      assert.deepEqual(res, {
        settled: [`${para}\n\n`, `${para}\n\n`],
        tail: "尾部",
      });

      let locked = false;
      for (const ch of `\n\n${marker}`) {
        current += ch;
        res = splitter.update(current);
        assertMatchesSingle(res, current, chunkChars);
        if (current.includes("]:")) {
          locked = true;
          assert.equal(res.settled.length, 0);
          assert.equal(res.tail, current);
        } else {
          assert.equal(res.settled.length, 2);
        }
      }
      assert.ok(locked);
      const extended = `${current}\n\n追加正文`;
      assert.deepEqual(splitter.update(extended), { settled: [], tail: extended });

      splitter.reset();
      const restarted = `${para}\n\n${para}\n\n新文档`;
      const afterReset = splitter.update(restarted);
      assertMatchesSingle(afterReset, restarted, chunkChars);
      assert.equal(afterReset.settled.length, 2);
    }
  });

  it("围栏内的引用示例不撤销已结算段落，围栏外的定义仍能触发回溯", () => {
    for (const fence of ["```", "~~~", "$$"]) {
      const splitter = createMarkdownSplitter(80);
      const prefix = "前文".repeat(48) + "\n\n";
      const sample = `${prefix}${fence}\n[id]: 示例`;
      assert.deepEqual(splitter.update(sample).settled, [prefix]);
      const closed = `${sample}\n${fence}\n\n`;
      assert.deepEqual(splitter.update(closed), splitStreamingMarkdownBlocks(closed, 80));
      assert.deepEqual(splitter.update(closed).settled, [prefix]);
      assert.deepEqual(splitter.update(`${closed}[id]: 实际定义`).settled, []);
    }
  });

  it("替换、同长度改写或回退输入时重置并从头计算", () => {
    const splitter = createMarkdownSplitter(100);
    const long = `${"甲".repeat(140)}\n\n${"乙".repeat(140)}\n\n尾`;
    const first = splitter.update(long);
    assert.equal(first.settled.length, 2);
    const firstSettled = first.settled;

    const replaced = `${"丙".repeat(110)}\n\n${"丁".repeat(120)}\n\n结束`;
    const second = splitter.update(replaced);
    assert.deepEqual(second, splitStreamingMarkdownBlocks(replaced, 100));
    assert.equal(second.settled[0], `${"丙".repeat(110)}\n\n`);
    assert.equal(firstSettled.length, 2);

    const shorter = long.slice(0, 141);
    const third = splitter.update(shorter);
    assert.deepEqual(third, splitStreamingMarkdownBlocks(shorter, 100));
    assert.deepEqual(third, { settled: [], tail: shorter });

    const sameLength = replaced.slice(0, 115) + "X" + replaced.slice(116);
    const fourth = splitter.update(sameLength);
    assert.deepEqual(fourth, splitStreamingMarkdownBlocks(sameLength, 100));
    assert.equal(fourth.settled.length, 2);
    assert.equal(second.settled[1], `${"丁".repeat(120)}\n\n`);
  });

  it("未完成下一行按最终形态判定，不提前冻结切点", () => {
    const prefix = `${"段落".repeat(80)}\n\n`;
    assert.deepEqual(createMarkdownSplitter(100).update(prefix), {
      settled: [],
      tail: prefix,
    });

    for (const finalLine of [
      "  code",
      "\tcode",
      "- 列表项",
      "* 列表项",
      "1. 有序项",
      "| a | b |",
      "> 引用",
      "---",
    ]) {
      const splitter = createMarkdownSplitter(100);
      assert.deepEqual(splitter.update(prefix), { settled: [], tail: prefix });
      let current = prefix;
      for (const ch of finalLine) {
        current += ch;
        const res = splitter.update(current);
        assertMatchesSingle(res, current, 100);
        assert.equal(
          res.settled.length,
          0,
          `危险下一行不应提前切分：${JSON.stringify(finalLine)} -> ${JSON.stringify(
            current.slice(prefix.length)
          )}`
        );
      }
      current += "\n继续正文";
      const afterNewline = splitter.update(current);
      assertMatchesSingle(afterNewline, current, 100);
      assert.equal(afterNewline.settled.length, 0);
    }

    // 空白未完成行先等待，成为真正的空行后再由后续正文结算切点。
    const blankish = createMarkdownSplitter(100);
    let blankDoc = `${prefix}   `;
    let blankResult = blankish.update(blankDoc);
    assert.deepEqual(blankResult, { settled: [], tail: blankDoc });
    blankDoc += "\n";
    blankResult = blankish.update(blankDoc);
    assert.deepEqual(blankResult, { settled: [], tail: blankDoc });
    blankDoc += "后文";
    blankResult = blankish.update(blankDoc);
    assert.deepEqual(blankResult, { settled: [`${prefix}   \n`], tail: "后文" });

    // 分类稳定的普通段落开头可以立即切分，继续追加复用同一稳定前缀。
    const safe = createMarkdownSplitter(100);
    let doc = prefix;
    for (const ch of "正文") {
      doc += ch;
      const res = safe.update(doc);
      assert.deepEqual(res, {
        settled: [prefix],
        tail: doc.slice(prefix.length),
      });
    }
    const extended = safe.update(`${doc}继续\n\n`);
    assert.equal(extended.settled.length, 1);
    assert.equal(extended.settled[0], prefix);
  });

  it("围栏、数学块、表格与 Setext 边界保持整篇语义", () => {
    const chunk = 80;
    const para = "段落".repeat(50);

    const unclosedFence = "```ts\n" + "const a = 1;\n".repeat(20) + "\nconst b = 2;";
    assert.deepEqual(splitStreamingMarkdownBlocks(unclosedFence, chunk), {
      settled: [],
      tail: unclosedFence,
    });
    const openMath = "$$\n" + "a = b\n".repeat(30) + "\n";
    assert.deepEqual(splitStreamingMarkdownBlocks(openMath, chunk), {
      settled: [],
      tail: openMath,
    });

    const tableDoc = `${para}\n\n| a | b |\n| --- | --- |\n| 1 | 2 |`;
    assert.deepEqual(splitStreamingMarkdownBlocks(tableDoc, chunk), {
      settled: [],
      tail: tableDoc,
    });
    const setextNext = `${para}\n\n---`;
    assert.deepEqual(splitStreamingMarkdownBlocks(setextNext, chunk), {
      settled: [],
      tail: setextNext,
    });

    const closedFence = "```ts\n" + "const a = 1;\n".repeat(20) + "\nconst b = 2;\n```";
    const closedFenceDoc = `${para}\n\n${closedFence}\n\n尾部`;
    const fenceSplit = splitStreamingMarkdownBlocks(closedFenceDoc, chunk);
    assert.equal(joined(fenceSplit), closedFenceDoc);
    assert.equal(fenceSplit.settled[0], `${para}\n\n`);
    assert.equal(fenceSplit.settled[1], `${closedFence}\n\n`);
    assert.equal(fenceSplit.tail, "尾部");

    const closedMath = "$$\n" + "a = b\n".repeat(30) + "\n$$";
    const mathDoc = `${para}\n\n${closedMath}\n\n尾部`;
    const mathSplit = splitStreamingMarkdownBlocks(mathDoc, chunk);
    assert.equal(joined(mathSplit), mathDoc);
    assert.equal(mathSplit.settled[0], `${para}\n\n`);
    assert.equal(mathSplit.settled[1], `${closedMath}\n\n`);
    assert.equal(mathSplit.tail, "尾部");

    const ordered = Array.from({ length: 20 }, (_, i) => `${i + 1}. 第 ${i} 项`).join("\n\n");
    assert.deepEqual(splitStreamingMarkdownBlocks(ordered, chunk), {
      settled: [],
      tail: ordered,
    });
  });

  it("CRLF 行按 LF 文本判定并原样保留换行符", () => {
    const para = "段落".repeat(50);
    const lfDoc = `${para}\n\n1.\n后续`;
    const crlfDoc = `${para}\r\n\r\n1.\r\n后续`;
    const lfSplit = splitStreamingMarkdownBlocks(lfDoc, 80);
    const crlfSplit = splitStreamingMarkdownBlocks(crlfDoc, 80);
    assert.equal(crlfSplit.settled[0], `${para}\r\n\r\n`);
    assert.equal(crlfSplit.tail, "1.\r\n后续");
    assert.deepEqual(
      crlfSplit.settled.map((chunk) => chunk.replace(/\r\n/g, "\n")),
      lfSplit.settled
    );
    assert.equal(crlfSplit.tail.replace(/\r\n/g, "\n"), lfSplit.tail);

    const tableCrlf = `${para}\r\n\r\n| a | b |\r\n| --- | --- |\r\n| 1 | 2 |`;
    assert.deepEqual(splitStreamingMarkdownBlocks(tableCrlf, 80), {
      settled: [],
      tail: tableCrlf,
    });

    const fenceLf = "```ts\n" + "const x = 1;\n\n".repeat(30);
    assert.deepEqual(splitStreamingMarkdownBlocks(fenceLf, 80), {
      settled: [],
      tail: fenceLf,
    });
    const fenceCrlf = fenceLf.replace(/\n/g, "\r\n");
    assert.deepEqual(splitStreamingMarkdownBlocks(fenceCrlf, 80), {
      settled: [],
      tail: fenceCrlf,
    });
  });

  it("超长无换行输入不切分，未完成长行也不阻塞增量", () => {
    const longLine = "字".repeat(100_000);
    const splitter = createMarkdownSplitter(200);
    let previous = splitter.update("");
    for (let end = 997; ; end += 997) {
      const bounded = Math.min(longLine.length, end);
      const prefix = longLine.slice(0, bounded);
      const res = splitter.update(prefix);
      assert.equal(res.settled.length, 0);
      assert.equal(res.settled, previous.settled);
      assert.equal(res.tail, prefix);
      previous = res;
      if (bounded >= longLine.length) break;
    }
    assert.deepEqual(previous, { settled: [], tail: longLine });

    const para = "段".repeat(300);
    const mixed = createMarkdownSplitter(120);
    const first = mixed.update(`${para}\n\n${longLine}`);
    assert.deepEqual(first, { settled: [`${para}\n\n`], tail: longLine });
    const extended = mixed.update(`${para}\n\n${longLine}尾`);
    assert.deepEqual(extended, { settled: [`${para}\n\n`], tail: `${longLine}尾` });
    assert.equal(extended.settled, first.settled);
  });

  it("10 万字压力输入：多种分片增量结果与单次切分一致且稳定", () => {
    const doc = stressDocument(100_000);
    assert.ok(doc.length >= 100_000);
    const chunkChars = 640;
    const sizes = [17, 251, 64, 1024, 33, 509, 7, 900];
    const reference = splitStreamingMarkdownBlocks(doc, chunkChars);
    assert.equal(joined(reference), doc);
    assert.ok(reference.settled.length > 10);

    const splitter = createMarkdownSplitter(chunkChars);
    let previous = splitter.update("");
    let end = 0;
    let step = 0;
    while (end < doc.length) {
      end = Math.min(doc.length, end + sizes[step % sizes.length]);
      step += 1;
      const prefix = doc.slice(0, end);
      const next = splitter.update(prefix);
      assert.equal(joined(next), prefix);
      assert.ok(next.settled.length >= previous.settled.length);
      for (let i = 0; i < previous.settled.length; i += 1) {
        assert.equal(next.settled[i], previous.settled[i]);
      }
      if (step % 10 === 0 || end === doc.length) {
        assert.deepEqual(next, splitStreamingMarkdownBlocks(prefix, chunkChars));
      }
      previous = next;
    }
    assert.deepEqual(previous, reference);
  });

  it("围栏内 4 空格缩进的围栏行不视为闭合，切分不改变代码块结构", async () => {
    const { parseMarkdown } = await import("../src/lib/content/markdown.ts");
    const para = "段落".repeat(60);
    const innerLines = "const inner = 1;\n\n普通文本行不应被切出去\n\n" + "more = 2;\n".repeat(10);
    const doc = `${para}\n\n\`\`\`ts\n${innerLines}    \`\`\`\n${innerLines}\n\`\`\`\n\n后续正文段落`;
    const split = splitStreamingMarkdownBlocks(doc, 120);
    assert.equal(joined(split), doc);
    const codeTexts = (root: unknown): string[] => {
      const out: string[] = [];
      const walk = (n: { tagName?: string; value?: string; children?: unknown[] }) => {
        if (n.tagName === "pre") {
          const texts: string[] = [];
          const collect = (m: { value?: string; children?: unknown[] }) => {
            if (typeof m.value === "string") texts.push(m.value);
            (m.children ?? []).forEach((c) => collect(c as typeof m));
          };
          collect(n);
          out.push(texts.join(""));
          return;
        }
        (n.children ?? []).forEach((c) => walk(c as typeof n));
      };
      walk(root as Parameters<typeof walk>[0]);
      return out;
    };
    const paragraphTexts = (root: unknown): string[] => {
      const out: string[] = [];
      const walk = (n: { tagName?: string; value?: string; children?: unknown[] }) => {
        if (n.tagName === "p") {
          const texts: string[] = [];
          const collect = (m: { value?: string; children?: unknown[] }) => {
            if (typeof m.value === "string") texts.push(m.value);
            (m.children ?? []).forEach((c) => collect(c as typeof m));
          };
          collect(n);
          out.push(texts.join(""));
          return;
        }
        (n.children ?? []).forEach((c) => walk(c as typeof n));
      };
      walk(root as Parameters<typeof walk>[0]);
      return out;
    };
    const expectedCode = codeTexts(parseMarkdown(doc));
    assert.equal(expectedCode.length, 1);
    const actualCode = [...split.settled, split.tail].flatMap((chunk) => codeTexts(parseMarkdown(chunk)));
    assert.deepEqual(actualCode, expectedCode, "围栏代码内容不应被切分或改写");
    for (const chunk of [...split.settled, split.tail]) {
      for (const pText of paragraphTexts(parseMarkdown(chunk))) {
        assert.ok(!pText.includes("const inner") && !pText.includes("more = 2"), `代码行落入了段落：<p>${pText}</p>`);
      }
    }
  });

  it("波浪号围栏 info 允许包含反引号，代码内容不被切进普通段落", async () => {
    const { parseMarkdown } = await import("../src/lib/content/markdown.ts");
    const para = "段落".repeat(60);
    const longLines = Array.from(
      { length: 20 },
      (_, i) => `const variableNumber${i} = ${i}; // 这是一段很长的代码注释用来超过分块阈值`
    ).join("\n\n");
    const doc = `${para}\n\n~~~js \`code\`\n${longLines}\n~~~\n\n后文段落`;
    const split = splitStreamingMarkdownBlocks(doc, 120);
    assert.equal(joined(split), doc);
    const trees = [...split.settled, split.tail].map((chunk) => parseMarkdown(chunk));
    const collectCode = (t: unknown): string[] => {
      const out: string[] = [];
      const walk = (n: { tagName?: string; children?: unknown[] }) => {
        if (n.tagName === "pre") {
          out.push(JSON.stringify(n));
          return;
        }
        (n.children ?? []).forEach((c) => walk(c as typeof n));
      };
      walk(t as Parameters<typeof walk>[0]);
      return out;
    };
    const preCount = trees.reduce((sum, t) => sum + collectCode(t).length, 0);
    assert.equal(preCount, 1, "波浪号代码块应整体只存在一个 <pre>");
    for (const t of trees) {
      for (const p of collectCode(t)) assert.ok(p.includes("variableNumber19"), "代码块尾部不应被切到其它分块");
    }
    for (const t of trees) {
    }
    const anyParagraphWithCode = trees.some((t) => {
      const hasInParagraph = (n: { tagName?: string; value?: string; children?: unknown[] }): boolean => {
        if (n.tagName === "p") {
          const str = JSON.stringify(n);
          return str.includes("variableNumber") || str.includes("后文段落") && str.includes("variableNumber");
        }
        return (n.children ?? []).some((c) => hasInParagraph(c as typeof n));
      };
      return hasInParagraph(t as Parameters<typeof hasInParagraph>[0]);
    });
    assert.equal(anyParagraphWithCode, false, "代码行不应落入普通段落");
  });

  it("4 空格缩进的 $$ 行不开启数学状态，后续普通段落可正常结算切分", () => {
    const para = "段落".repeat(60);
    // 首个段落已形成一个切点；4 空格缩进的 $$ 属于缩进代码内容，不应开启 inMath 阻塞后续切点。
    const doc = `${para}\n\n    $$\n\n${"后续普通段落内容".repeat(25)}\n\n尾部`;
    const split = splitStreamingMarkdownBlocks(doc, 120);
    assert.equal(joined(split), doc);
    assert.ok(split.settled.length >= 2, "缩进 $$ 不应开启数学块状态而卡住后续切分");
  });
});
