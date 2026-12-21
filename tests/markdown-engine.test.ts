import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Element, Root } from "hast";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { remarkMarkdownFileLinks } from "../src/lib/markdownFileLinks.ts";
import { remarkGithubAlerts } from "../src/lib/markdownAlerts.ts";
import { renderMarkdownNode } from "../src/lib/content/render.ts";

import {
  createMarkdownEngine,
  MATH_HINT_RE,
  parseMarkdown,
} from "../src/lib/content/markdown.ts";
import { applyMarkdownPatch } from "../src/lib/content/tablePatch.ts";
import type { MarkdownPatch } from "../src/lib/content/protocol.ts";

function findElement(node: Root | Element, tagName: string): Element | undefined {
  if (node.type === "element" && node.tagName === tagName) return node;
  for (const child of node.children) {
    if (child.type === "element") {
      const found = findElement(child, tagName);
      if (found) return found;
    }
  }
  return undefined;
}

function findAllElements(node: Root | Element, tagName: string): Element[] {
  const result: Element[] = [];
  if (node.type === "element" && node.tagName === tagName) result.push(node);
  for (const child of node.children) {
    if (child.type === "element") {
      result.push(...findAllElements(child, tagName));
    }
  }
  return result;
}

function textContent(node: Root | Element): string {
  let result = "";
  for (const child of node.children) {
    if (child.type === "text") result += child.value;
    else if (child.type === "element") result += textContent(child);
  }
  return result;
}

function createStream(
  engine: ReturnType<typeof createMarkdownEngine>,
  documentId: number
) {
  let base = 0;
  let nextRevision = 0;
  let source = "";
  let tree: Root | undefined;
  let treePatches = 0;
  let rowPatches = 0;

  function send(delta: string): MarkdownPatch {
    const revision = ++nextRevision;
    const patch = engine.parse(
      { documentId, base, delta, streaming: true },
      revision
    );
    if (patch.kind !== "reset") {
      tree = applyMarkdownPatch(tree, patch);
      source += delta;
      base = revision;
      if (patch.kind === "tree") treePatches += 1;
      else rowPatches += 1;
    }
    return patch;
  }

  return {
    send,
    get base() {
      return base;
    },
    get source() {
      return source;
    },
    get tree() {
      return tree;
    },
    get treePatches() {
      return treePatches;
    },
    get rowPatches() {
      return rowPatches;
    },
  };
}

function assertMatchesFull(stream: ReturnType<typeof createStream>) {
  assert.ok(stream.tree);
  assert.deepEqual(stream.tree, parseMarkdown(stream.source));
}

describe("parseMarkdown", () => {
  it("renders the same final markup as react-markdown after structured cloning", () => {
    for (const source of [
      "# 标题 &amp; 文本\n\n> [!TIP]\n> 参考 (docs/guide.md) 和 **链接**",
      "[前文][ref] 与脚注[^1]\n\n[ref]: https://example.com\n\n[^1]: 注释",
      "```ts\nconst a = 1;\n```\n\n- [x] 完成\n- [ ] 继续\n  - 子项",
      "| 左 | 右 |\n| :-- | --: |\n| ~~原文~~ | `代码` |",
      "$$\n\\frac{a}{b}\n$$\n\n行内公式 $x^2$",
      "[拒绝](javascript:alert) 与 <b>原样显示</b>",
    ]) {
      const math = MATH_HINT_RE.test(source);
      const reference = createElement(ReactMarkdown, {
        remarkPlugins: [remarkGfm, remarkGithubAlerts, remarkMarkdownFileLinks, ...(math ? [remarkMath] : [])],
        rehypePlugins: math ? [rehypeKatex] : [],
        children: source,
      });
      const result = renderMarkdownNode(structuredClone(parseMarkdown(source)), {});
      assert.equal(renderToStaticMarkup(result), renderToStaticMarkup(reference), source);
    }
  });
  it("matches the renderer pipeline and strips raw nodes, positions, and table whitespace", () => {
    const tree = parseMarkdown(
      [
        "before <b>bold</b> after",
        "",
        "> [!NOTE]",
        "> see README.md",
        "",
        "| a | b |",
        "| - | - |",
        "| 1 | 2 |",
        "",
      ].join("\n")
    );
    const json = JSON.stringify(tree);
    assert.equal(json.includes('"type":"raw"'), false);
    assert.equal(json.includes('"position"'), false);
    assert.ok(textContent(tree).includes("<b>bold</b>"));
    assert.equal(
      findElement(tree, "blockquote")?.properties["data-github-alert"],
      "NOTE"
    );
    assert.equal(findElement(tree, "a")?.properties.href, "README.md");

    for (const tag of ["table", "thead", "tbody", "tr"]) {
      const elements = findAllElements(tree, tag);
      assert.ok(elements.length > 0);
      for (const element of elements) {
        assert.ok(element.children.every((child) => child.type === "element"));
      }
    }

    const parenLink = findElement(parseMarkdown("(docs/guide.md)"), "a");
    assert.equal(parenLink?.properties["data-in-parens"], "true");
  });

  it("exports the renderer math hint and renders math with KaTeX", () => {
    assert.equal(MATH_HINT_RE.test("plain $x$"), false);
    assert.equal(MATH_HINT_RE.test("$$x^2$$"), true);
    assert.equal(MATH_HINT_RE.test("\\(x\\)"), true);

    const tree = parseMarkdown("| $$x^2$$ | y |\n| - | - |\n| 1 | 2 |\n");
    assert.ok(JSON.stringify(tree).includes("katex"));
  });
});

describe("applyMarkdownPatch", () => {
  it("merges rows immutably and reuses kept row identity", () => {
    const previous = parseMarkdown(
      "intro\n\n| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n"
    );
    const full = parseMarkdown(
      "intro\n\n| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n| 5 | 6 |\n"
    );
    const oldTable = findElement(previous, "table")!;
    const oldTbody = findElement(previous, "tbody")!;
    const newRow = findElement(full, "tbody")!.children[2] as Element;

    const merged = applyMarkdownPatch(previous, {
      kind: "rows",
      keep: 2,
      rows: [newRow],
    });
    const mergedTable = findElement(merged, "table")!;
    const mergedTbody = findElement(merged, "tbody")!;

    assert.notEqual(merged, previous);
    assert.notEqual(mergedTable, oldTable);
    assert.equal(merged.children[0], previous.children[0]);
    assert.equal(mergedTable.children[0], oldTable.children[0]);
    assert.equal(mergedTbody.children[0], oldTbody.children[0]);
    assert.equal(mergedTbody.children[1], oldTbody.children[1]);
    assert.equal(mergedTbody.children[2], newRow);
    assert.equal(oldTbody.children.length, 2);
    assert.deepEqual(merged, full);
  });

  it("creates a tbody for a header-only table", () => {
    const headerOnly = parseMarkdown("| a | b |\n| - | - |");
    const full = parseMarkdown("| a | b |\n| - | - |\n| 1 | 2 |");
    const row = findElement(full, "tbody")!.children[0] as Element;

    const merged = applyMarkdownPatch(headerOnly, {
      kind: "rows",
      keep: 0,
      rows: [row],
    });
    assert.deepEqual(merged, full);
    assert.equal(findElement(merged, "tbody")?.children[0], row);
  });

  it("throws on malformed row patches and accepts tree patches", () => {
    const previous = parseMarkdown("| a |\n| - |\n| 1 |\n");
    const row = findElement(previous, "tbody")!.children[0] as Element;

    assert.throws(() =>
      applyMarkdownPatch(undefined, { kind: "rows", keep: 0, rows: [row] })
    );
    assert.throws(() =>
      applyMarkdownPatch(parseMarkdown("plain"), {
        kind: "rows",
        keep: 0,
        rows: [row],
      })
    );
    assert.throws(() =>
      applyMarkdownPatch(previous, { kind: "rows", keep: 2, rows: [] })
    );
    assert.throws(() =>
      applyMarkdownPatch(previous, { kind: "rows", keep: -1, rows: [] })
    );
    assert.throws(() =>
      applyMarkdownPatch(previous, {
        kind: "rows",
        keep: 0,
        rows: [{ ...row, tagName: "div" } as Element],
      })
    );

    const tree = parseMarkdown("hello");
    assert.equal(applyMarkdownPatch(undefined, { kind: "tree", tree }), tree);
  });
});

describe("createMarkdownEngine", () => {
  it("incrementally updates a 1000-row table and a row split across packets", () => {
    const engine = createMarkdownEngine();
    const stream = createStream(engine, 1);
    const header = "| id | name | note |\n| ---: | :---: | --- |\n";
    const rows = Array.from(
      { length: 1000 },
      (_, i) => `| ${i} | **row-${i}** | \`value ${i}\` |`
    );

    let patch = stream.send(header + rows.slice(0, 40).join("\n") + "\n");
    assert.equal(patch.kind, "tree");
    assertMatchesFull(stream);

    for (let start = 40; start < rows.length; start += 100) {
      const chunk = rows.slice(start, start + 100).join("\n") + "\n";
      patch = stream.send(chunk);
      assert.equal(patch.kind, "rows");
      assertMatchesFull(stream);
    }

    patch = stream.send("| 1000 | split ");
    assert.equal(patch.kind, "rows");
    assertMatchesFull(stream);

    patch = stream.send("across ");
    assert.equal(patch.kind, "rows");
    assertMatchesFull(stream);

    patch = stream.send("packets | final |\n");
    assert.equal(patch.kind, "rows");
    assertMatchesFull(stream);

    assert.equal(stream.treePatches, 1);
    assert.ok(stream.rowPatches > 0);
  });

  it("updates a header-only table and keeps row identity across partial-row packets", () => {
    const engine = createMarkdownEngine();
    const stream = createStream(engine, 2);

    let patch = stream.send("| a | b |\n| - | - |");
    assert.equal(patch.kind, "tree");

    patch = stream.send("\n| 1 | 2 |\n");
    assert.equal(patch.kind, "rows");
    assert.equal(patch.keep, 0);
    assert.equal(patch.rows.length, 1);
    assertMatchesFull(stream);
    const firstRow = findElement(stream.tree!, "tbody")!.children[0];

    patch = stream.send("| 3 | 4");
    assert.equal(patch.kind, "rows");
    assert.equal(patch.keep, 1);
    assertMatchesFull(stream);
    assert.equal(findElement(stream.tree!, "tbody")!.children[0], firstRow);

    patch = stream.send(" extended |\n");
    assert.equal(patch.kind, "rows");
    assert.equal(patch.keep, 1);
    assertMatchesFull(stream);

    const tbody = findElement(stream.tree!, "tbody")!;
    assert.equal(tbody.children[0], firstRow);
    assert.equal(tbody.children.length, 2);
    assert.ok(textContent(tbody.children[1] as Element).includes("4 extended"));
  });

  it("falls back when reference definitions or footnotes affect the document", () => {
    const engine = createMarkdownEngine();

    const withDefinition = createStream(engine, 3);
    let patch = withDefinition.send(
      "[docs]: https://example.com\n\n| name | link |\n| --- | --- |\n| guide | [docs] |\n"
    );
    assert.equal(patch.kind, "tree");
    patch = withDefinition.send("| api | [docs] |\n");
    assert.equal(patch.kind, "tree");
    assertMatchesFull(withDefinition);

    const footnotes = createStream(engine, 4);
    patch = footnotes.send("| a | b |\n| - | - |\n| 1 | 2 |\n");
    assert.equal(patch.kind, "tree");
    patch = footnotes.send("| 3[^n] | 4 |\n\n[^n]: note\n");
    assert.equal(patch.kind, "tree");
    assertMatchesFull(footnotes);

    const definitionAfter = createStream(engine, 5);
    definitionAfter.send("| a | b |\n| - | - |\n| 1 | 2 |\n");
    patch = definitionAfter.send("\n[ref]: https://example.com\n");
    assert.equal(patch.kind, "tree");
    assertMatchesFull(definitionAfter);
  });

  it("switches processor when math context appears and then resumes row patches", () => {
    const engine = createMarkdownEngine();
    const stream = createStream(engine, 6);

    let patch = stream.send("| expr | value |\n| --- | --- |\n| 1 + 1 | 2 |\n");
    assert.equal(patch.kind, "tree");

    patch = stream.send("| $");
    assert.equal(patch.kind, "rows");
    assertMatchesFull(stream);

    patch = stream.send("$x^2$$ | 9 |\n");
    assert.equal(patch.kind, "tree");
    assertMatchesFull(stream);
    assert.ok(JSON.stringify(stream.tree).includes("katex"));

    patch = stream.send("| $$y^2$$ | 16 |\n");
    assert.equal(patch.kind, "rows");
    assertMatchesFull(stream);
  });

  it("falls back for following blocks, blank lines, and nested tables", () => {
    const engine = createMarkdownEngine();
    const stream = createStream(engine, 7);
    stream.send("| a | b |\n| - | - |\n| 1 | 2 |\n");

    let patch = stream.send("| 3 | 4 |\n# heading\n");
    assert.equal(patch.kind, "tree");
    assertMatchesFull(stream);

    patch = stream.send("\nnext paragraph\n");
    assert.equal(patch.kind, "tree");
    assertMatchesFull(stream);

    const nested = createStream(engine, 8);
    patch = nested.send("> | a | b |\n> | - | - |\n> | 1 | 2 |\n");
    assert.equal(patch.kind, "tree");
    patch = nested.send("> | 3 | 4 |\n");
    assert.equal(patch.kind, "tree");
    assertMatchesFull(nested);
  });

  it("handles resets, release, eviction, and non-streaming parses", () => {
    const engine = createMarkdownEngine();
    assert.deepEqual(
      engine.parse(
        { documentId: 20, base: 5, delta: "x", streaming: true },
        1
      ),
      { kind: "reset" }
    );

    let patch = engine.parse(
      { documentId: 20, base: 0, delta: "| a |\n| - |\n| 1 |\n", streaming: true },
      2
    );
    assert.equal(patch.kind, "tree");
    assert.deepEqual(
      engine.parse(
        { documentId: 20, base: 1, delta: "| 2 |\n", streaming: true },
        3
      ),
      { kind: "reset" }
    );
    patch = engine.parse(
      { documentId: 20, base: 2, delta: "| 2 |\n", streaming: true },
      4
    );
    assert.equal(patch.kind, "rows");
    engine.release(20);
    assert.deepEqual(
      engine.parse(
        { documentId: 20, base: 4, delta: "| 3 |\n", streaming: true },
        5
      ),
      { kind: "reset" }
    );
    engine.release(20);

    patch = engine.parse(
      {
        documentId: 21,
        base: 0,
        delta: "| a |\n| - |\n| 1 |\n",
        streaming: false,
      },
      6
    );
    assert.equal(patch.kind, "tree");
    assert.deepEqual(patch.tree, parseMarkdown("| a |\n| - |\n| 1 |\n"));
    assert.deepEqual(
      engine.parse(
        { documentId: 21, base: 6, delta: "| 2 |\n", streaming: true },
        7
      ),
      { kind: "reset" }
    );

    patch = engine.parse(
      { documentId: 22, base: 0, delta: "| a |\n| - |\n| 1 |", streaming: true },
      8
    );
    assert.equal(patch.kind, "tree");
    patch = engine.parse(
      {
        documentId: 22,
        base: 8,
        delta: "\n| 2 |\n",
        streaming: false,
      },
      9
    );
    assert.equal(patch.kind, "tree");
    assert.deepEqual(
      patch.tree,
      parseMarkdown("| a |\n| - |\n| 1 |\n| 2 |\n")
    );
    assert.deepEqual(
      engine.parse(
        { documentId: 22, base: 9, delta: "| 3 |\n", streaming: true },
        10
      ),
      { kind: "reset" }
    );

    for (let id = 30; id < 47; id += 1) {
      const result = engine.parse(
        { documentId: id, base: 0, delta: "x", streaming: true },
        100 + id
      );
      assert.equal(result.kind, "tree");
    }
    assert.deepEqual(
      engine.parse(
        { documentId: 30, base: 130, delta: "y", streaming: true },
        200
      ),
      { kind: "reset" }
    );
    const alive = engine.parse(
      { documentId: 46, base: 146, delta: "y", streaming: true },
      201
    );
    assert.notEqual(alive.kind, "reset");
  });
});
