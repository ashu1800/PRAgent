import type { Element, Root } from "hast";
import { unified } from "unified";
import type { PluggableList } from "unified";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { VFile } from "vfile";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { remarkGithubAlerts } from "../markdownAlerts.ts";
import { remarkMarkdownFileLinks } from "../markdownFileLinks.ts";
import type { MarkdownInput, MarkdownPatch } from "./protocol.ts";

// 与主线程渲染器保持一致的公式嗅探规则。
export const MATH_HINT_RE = /\$\$|\\\(|\\\[|\\\begin\{/;

const BASE_REMARK_PLUGINS: PluggableList = [
  remarkGfm,
  remarkGithubAlerts,
  remarkMarkdownFileLinks,
];
const MATH_REMARK_PLUGINS: PluggableList = [...BASE_REMARK_PLUGINS, remarkMath];
const EMPTY_REHYPE_PLUGINS: PluggableList = [];
const MATH_REHYPE_PLUGINS: PluggableList = [rehypeKatex];

const TABLE_WHITESPACE_TAGS = new Set(["table", "thead", "tbody", "tfoot", "tr"]);
const SENSITIVE_MDAST_TYPES = new Set([
  "definition",
  "footnoteDefinition",
  "footnoteReference",
]);
const MAX_DOCUMENTS = 16;
const MAX_TOTAL_CHARS = 2_000_000;

interface MdastPoint {
  line: number;
  column: number;
  offset?: number;
}

interface MdastPosition {
  start: MdastPoint;
  end: MdastPoint;
}

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
  position?: MdastPosition;
}

interface MutableHastNode {
  type: string;
  tagName?: string;
  value?: string;
  children?: MutableHastNode[];
  position?: unknown;
}

interface TableState {
  header: string;
  delimiter: string;
  bodyRows: number;
}

interface DocumentState {
  source: string;
  revision: number;
  hasMath: boolean;
  table: TableState | null;
}

interface ParsedDocument {
  tree: Root;
  hasMath: boolean;
  table: TableState | null;
}

function createProcessor(hasMath: boolean) {
  const remarkPlugins = hasMath ? MATH_REMARK_PLUGINS : BASE_REMARK_PLUGINS;
  const rehypePlugins = hasMath ? MATH_REHYPE_PLUGINS : EMPTY_REHYPE_PLUGINS;
  // 与 react-markdown createProcessor 保持相同顺序和配置。
  return unified()
    .use(remarkParse)
    .use(remarkPlugins)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypePlugins);
}

type MarkdownProcessor = ReturnType<typeof createProcessor>;

let baseProcessor: MarkdownProcessor | undefined;
let mathProcessor: MarkdownProcessor | undefined;

function getProcessor(hasMath: boolean): MarkdownProcessor {
  if (hasMath) {
    mathProcessor ??= createProcessor(true);
    return mathProcessor;
  }
  baseProcessor ??= createProcessor(false);
  return baseProcessor;
}

function parseSource(processor: MarkdownProcessor, source: string) {
  const file = new VFile();
  file.value = source;
  const mdast = processor.parse(file) as unknown as MdastNode;
  return { file, mdast };
}

function runToHast(processor: MarkdownProcessor, mdast: MdastNode, file: VFile): Root {
  const tree = processor.runSync(mdast as never, file) as unknown as Root;
  finalizeTree(tree);
  return tree;
}

function isHtmlWhitespace(value: string): boolean {
  return value.replace(/[ \t\n\f\r]/g, "") === "";
}

/**
 * 对齐 react-markdown post 与 toJsxRuntime 的后处理：
 * raw 节点转为纯文本、移除表格结构间的空白文本、去掉传输不需要的 position。
 */
function finalizeTree(root: Root): void {
  const stack: MutableHastNode[] = [root as unknown as MutableHastNode];
  while (stack.length > 0) {
    const node = stack.pop()!;
    delete node.position;
    const children = node.children;
    if (!Array.isArray(children)) continue;
    const nextChildren: MutableHastNode[] = [];
    for (const child of children) {
      if (child.type === "raw") {
        nextChildren.push({
          type: "text",
          value: typeof child.value === "string" ? child.value : "",
        });
        continue;
      }
      nextChildren.push(child);
      stack.push(child);
    }
    node.children =
      node.type === "element" &&
      node.tagName !== undefined &&
      TABLE_WHITESPACE_TAGS.has(node.tagName)
        ? nextChildren.filter(
            (child) => !(child.type === "text" && isHtmlWhitespace(child.value ?? ""))
          )
        : nextChildren;
  }
}

function hasSensitiveMdast(root: MdastNode): boolean {
  const stack: MdastNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (SENSITIVE_MDAST_TYPES.has(node.type)) return true;
    if (node.children) {
      for (const child of node.children) stack.push(child);
    }
  }
  return false;
}

function deriveTableState(mdast: MdastNode, source: string): TableState | null {
  const children = mdast.children;
  if (!children || children.length === 0) return null;
  const table = children[children.length - 1];
  if (!table || table.type !== "table" || !table.children) return null;
  const position = table.position;
  if (!position || source.includes("\r") || hasSensitiveMdast(mdast)) return null;

  const lines = source.split("\n");
  if (source.endsWith("\n")) lines.pop();
  const startLine = position.start.line;
  const endLine = position.end.line;
  // 末尾必须是表格自身，追加内容才会继续落在这张表里。
  if (endLine !== lines.length) return null;
  const startIndex = startLine - 1;
  if (startIndex < 0 || startIndex + 1 >= lines.length) return null;

  const bodyRows = table.children.length - 1;
  if (bodyRows < 0 || endLine !== startLine + 1 + bodyRows) return null;
  return {
    header: lines[startIndex],
    delimiter: lines[startIndex + 1],
    bodyRows,
  };
}

function parseFull(source: string, streaming = false): ParsedDocument {
  const hasMath = MATH_HINT_RE.test(source);
  const processor = getProcessor(hasMath);
  const { file, mdast } = parseSource(processor, source);
  const table = streaming ? deriveTableState(mdast, source) : null;
  const tree = runToHast(processor, mdast, file);
  return { tree, hasMath, table };
}

export function parseMarkdown(source: string): Root {
  return parseFull(source).tree;
}

function isBlankLine(line: string): boolean {
  return /^[ \t]*$/.test(line);
}

function tableOpenAtEnd(source: string): boolean {
  if (source.endsWith("\n")) {
    if (source.endsWith("\n\n")) return false;
    const lastNewline = source.lastIndexOf("\n", source.length - 2);
    return !isBlankLine(source.slice(lastNewline + 1, source.length - 1));
  }
  const lastNewline = source.lastIndexOf("\n");
  return !isBlankLine(source.slice(lastNewline + 1));
}

function splitNewContentLines(text: string): string[] {
  if (text === "") return [];
  const content = text.endsWith("\n") ? text.slice(0, -1) : text;
  return content.split("\n");
}

function isSyntheticTable(mdast: MdastNode, bodyCount: number): boolean {
  if (mdast.type !== "root" || !mdast.children || mdast.children.length !== 1) {
    return false;
  }
  const table = mdast.children[0];
  if (!table || table.type !== "table" || !table.children) return false;
  if (hasSensitiveMdast(mdast)) return false;
  if (table.children.length !== bodyCount + 1) return false;

  const position = table.position;
  if (
    !position ||
    position.start.line !== 1 ||
    position.end.line !== bodyCount + 2
  ) {
    return false;
  }
  for (let index = 0; index < table.children.length; index += 1) {
    const row = table.children[index];
    if (!row || row.type !== "tableRow" || !row.position) return false;
    const expectedLine = index === 0 ? 1 : index + 2;
    if (
      row.position.start.line !== expectedLine ||
      row.position.end.line !== expectedLine
    ) {
      return false;
    }
  }
  return true;
}

function isElement(node: unknown, tagName: string): node is Element {
  if (!node || typeof node !== "object") return false;
  const element = node as Partial<Element>;
  return element.type === "element" && element.tagName === tagName;
}

function extractTableBodyRows(tree: Root): Element[] | null {
  if (tree.children.length !== 1) return null;
  const table = tree.children[0];
  if (!isElement(table, "table") || table.children.length !== 2) return null;
  const [thead, tbody] = table.children;
  if (!isElement(thead, "thead") || !isElement(tbody, "tbody")) return null;
  const rows: Element[] = [];
  for (const child of tbody.children) {
    if (!isElement(child, "tr")) return null;
    rows.push(child);
  }
  return rows;
}

function tryIncremental(
  state: DocumentState,
  fullSource: string,
  delta: string
): { keep: number; rows: Element[] } | null {
  const table = state.table;
  if (!table || delta.includes("\r")) return null;
  // 公式提示可能跨包拆分（如上一包以 `$` 结尾、下一包以 `$` 开头），带上尾部重叠再嗅探。
  if (!state.hasMath && MATH_HINT_RE.test(state.source.slice(-6) + delta)) {
    return null;
  }
  if (delta === "") return { keep: table.bodyRows, rows: [] };

  const previousSource = state.source;
  const previousEndsWithNewline = previousSource.endsWith("\n");
  const deltaStartsWithNewline = delta.startsWith("\n");
  // 上版已以换行结束，再追加换行会插入空行并结束表格。
  if (previousEndsWithNewline && deltaStartsWithNewline) return null;

  let keep = table.bodyRows;
  let carryLine: string | undefined;
  let newText: string;
  if (deltaStartsWithNewline) {
    // 换行只收束上一行，内容未变，旧行保留。
    newText = delta.slice(1);
  } else if (previousEndsWithNewline) {
    newText = delta;
  } else {
    // 上一行仍未结束，本次追加会改写它；仅表头+分隔行时改写的是分隔行，直接回退。
    if (table.bodyRows === 0) return null;
    const newlineIndex = delta.indexOf("\n");
    const oldLastLine = previousSource.slice(previousSource.lastIndexOf("\n") + 1);
    carryLine =
      newlineIndex === -1
        ? oldLastLine + delta
        : oldLastLine + delta.slice(0, newlineIndex);
    newText = newlineIndex === -1 ? "" : delta.slice(newlineIndex + 1);
    keep = table.bodyRows - 1;
  }

  if (!tableOpenAtEnd(fullSource)) return null;
  const newContentLines = splitNewContentLines(newText);
  const bodyLines =
    carryLine === undefined ? newContentLines : [carryLine, ...newContentLines];
  if (bodyLines.length === 0) return { keep, rows: [] };

  const synthetic =
    table.header +
    "\n" +
    table.delimiter +
    "\n" +
    bodyLines.join("\n") +
    (fullSource.endsWith("\n") ? "\n" : "");
  const processor = getProcessor(state.hasMath);
  const { file, mdast } = parseSource(processor, synthetic);
  // 只接受所有候选行都被原样解析为同一张表的场景。
  if (!isSyntheticTable(mdast, bodyLines.length)) return null;
  const tree = runToHast(processor, mdast, file);
  const rows = extractTableBodyRows(tree);
  if (!rows || rows.length !== bodyLines.length) return null;
  return { keep, rows };
}

export function createMarkdownEngine() {
  const documents = new Map<number, DocumentState>();
  let totalChars = 0;

  function drop(documentId: number): void {
    const existing = documents.get(documentId);
    if (!existing) return;
    documents.delete(documentId);
    totalChars -= existing.source.length;
  }

  function put(documentId: number, state: DocumentState): void {
    drop(documentId);
    if (state.source.length > MAX_TOTAL_CHARS) return;
    documents.set(documentId, state);
    totalChars += state.source.length;
    while (documents.size > MAX_DOCUMENTS || totalChars > MAX_TOTAL_CHARS) {
      const oldest = documents.keys().next().value as number | undefined;
      if (oldest === undefined) break;
      drop(oldest);
    }
  }

  function parse(input: MarkdownInput, revision: number): MarkdownPatch {
    const { documentId, base, delta, streaming } = input;
    const existing = base === 0 ? undefined : documents.get(documentId);
    if (base !== 0 && (!existing || existing.revision !== base)) {
      return { kind: "reset" };
    }

    const source = existing ? existing.source + delta : delta;
    if (!streaming) {
      drop(documentId);
      return { kind: "tree", tree: parseMarkdown(source) };
    }

    const incremental = existing && tryIncremental(existing, source, delta);
    if (existing?.table && incremental) {
      put(documentId, {
        source,
        revision,
        hasMath: existing.hasMath,
        table: { ...existing.table, bodyRows: incremental.keep + incremental.rows.length },
      });
      return { kind: "rows", ...incremental };
    }

    const full = parseFull(source, true);
    put(documentId, {
      source,
      revision,
      hasMath: full.hasMath,
      table: full.table,
    });
    return { kind: "tree", tree: full.tree };
  }

  return { parse, release: drop };
}
