export interface StreamingMarkdownSplit {
  settled: string[];
  tail: string;
}

export interface StreamingMarkdownSplitter {
  /** 传入当前完整 Markdown 快照并返回分块；追加时只推进增量，替换/回退时自动重置。 */
  update(markdown: string): StreamingMarkdownSplit;
  /** 清空流式状态，下一次 update 从头扫描。 */
  reset(): void;
}

const DEFAULT_CHUNK_CHARS = 1200;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const MATH_FENCE_RE = /^ {0,3}\$\$[ \t]*$/;
const REF_DEF_RE = /^ {0,3}\[[^\]]+\]:/m;
const TABLE_OR_QUOTE_OR_LIST_RE = /^\s*(?:\||>|(?:[-*+]|\d+[.)])\s)/;
const SETEXT_OR_INDENT_RE = /^(?:\s*(?:=+|-+)\s*$|(?:\t| {2,})\S)/;
const INDENT_LINE_RE = /^(?:\t| {2,})\S/;
// Top-level bullet items only (no indent): these can be split at the blank line between two
// items because the continuation renders as a sibling <ul> (spacing is flattened in CSS).
// Ordered lists are excluded: a split <ol> would restart numbering in the tail chunk.
const BULLET_ITEM_RE = /^[-*+]\s/;

// CRLF 行按 LF 同样的文本判定，偏移仍按原始字符切分，保证切出的片段拼回原文。
function stripCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function isUnsafeLine(line: string): boolean {
  return TABLE_OR_QUOTE_OR_LIST_RE.test(line) || SETEXT_OR_INDENT_RE.test(line);
}

type UnfinishedLineKind = "safe" | "unsafe" | "pending";

/**
 * 未换行的最后一行还可能继续追加字符，只有后续无论追加什么都保持同一判定时才提前结算；
 * 例如 "  " 可能长成缩进块，"-" 可能长成列表或 Setext 下划线，此时必须继续等待。
 */
function classifyUnfinishedLine(line: string): UnfinishedLineKind {
  if (line.trim() === "") return "pending";
  if (TABLE_OR_QUOTE_OR_LIST_RE.test(line) || INDENT_LINE_RE.test(line)) {
    return "unsafe";
  }
  // 只有 =- 的 Setext 样行之后接普通字符会变成安全段落。
  if (SETEXT_OR_INDENT_RE.test(line)) return "pending";
  const trimmed = line.trimStart();
  if (/^[-*+]$/.test(trimmed) || /^\d+$/.test(trimmed) || /^\d+[.)]$/.test(trimmed)) {
    return "pending";
  }
  return "safe";
}

/**
 * 状态化 Markdown 分块器：追加时复用已结算前缀，只扫描新增行、末尾未完成行及必要回溯。
 * 每次返回的 settled 数组与旧结果互不修改；没有新切点时沿用同一数组引用。
 */
export function createMarkdownSplitter(chunkChars = DEFAULT_CHUNK_CHARS): StreamingMarkdownSplitter {
  let previous = "";
  let hasPrevious = false;
  let settled: string[] = [];
  let lastCut = 0;
  // scanPos 始终落在已提交行的行首；未换行的尾行不提交，下次从该行行首重扫。
  let scanPos = 0;
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let inMath = false;
  let lastNonBlankLine = "";
  let pendingBlankCut: number | null = null;
  let refLocked = false;
  let lastResult: StreamingMarkdownSplit | null = null;

  function clearState(): void {
    previous = "";
    hasPrevious = false;
    settled = [];
    lastCut = 0;
    scanPos = 0;
    fenceChar = null;
    fenceLen = 0;
    inMath = false;
    lastNonBlankLine = "";
    pendingBlankCut = null;
    refLocked = false;
    lastResult = null;
  }

  function commitPendingCut(
    nextLine: string,
    nextUnsafe: boolean,
    markdown: string,
    added: string[]
  ): void {
    const cut = pendingBlankCut;
    pendingBlankCut = null;
    if (cut === null) return;
    const prevUnsafe = TABLE_OR_QUOTE_OR_LIST_RE.test(lastNonBlankLine);
    // 空行夹在两个顶层无序列表项之间可切：两侧各自成为独立列表，渲染结果不变。
    const bulletToBullet =
      BULLET_ITEM_RE.test(lastNonBlankLine) && BULLET_ITEM_RE.test(nextLine);
    const safeCut = (!prevUnsafe && !nextUnsafe) || bulletToBullet;
    if (safeCut && cut - lastCut >= chunkChars) {
      added.push(markdown.slice(lastCut, cut));
      lastCut = cut;
    }
  }

  function update(markdown: string): StreamingMarkdownSplit {
    if (lastResult !== null && hasPrevious && markdown === previous) return lastResult;

    // 只有完整保留旧前缀才算追加；替换或回退时清空状态从头扫描。
    const appended =
      hasPrevious && markdown.length >= previous.length && markdown.startsWith(previous);
    if (!appended) clearState();

    // 引用定义/脚注定义会影响任意切出块内的链接与脚注解析，存在时整篇不切分。
    if (refLocked) {
      previous = markdown;
      hasPrevious = true;
      lastResult = { settled, tail: markdown };
      return lastResult;
    }

    const added: string[] = [];
    const length = markdown.length;
    let foundRefDef = false;

    scan: while (scanPos < length) {
      const newline = markdown.indexOf("\n", scanPos);

      const text = stripCr(markdown.slice(scanPos, newline === -1 ? length : newline));
      // 围栏内的引用示例不改变前面段落的语义。
      if (!fenceChar && !inMath && REF_DEF_RE.test(text)) {
        foundRefDef = true;
        break scan;
      }
      if (newline === -1) {
        // 未完成行不提交围栏/math/上一非空行状态，只在其分类稳定时结算挂起的空行切点。
        if (pendingBlankCut !== null) {
          const kind = classifyUnfinishedLine(text);
          if (kind !== "pending") {
            commitPendingCut(text, kind === "unsafe", markdown, added);
          }
        }
        break;
      }

      const lineEnd = newline + 1;

      if (pendingBlankCut !== null) {
        if (text.trim() === "") {
          pendingBlankCut = lineEnd;
          scanPos = lineEnd;
          continue;
        }
        commitPendingCut(text, isUnsafeLine(text), markdown, added);
      }

      if (fenceChar !== null) {
        // 闭合围栏：缩进最多 3 空格、同字符、不短于起始围栏且行内无其他内容。
        const closeMatch = FENCE_CLOSE_RE.exec(text);
        if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
          fenceChar = null;
          fenceLen = 0;
        }
      } else if (inMath) {
        if (MATH_FENCE_RE.test(text)) inMath = false;
      } else {
        const fenceMatch = FENCE_OPEN_RE.exec(text);
        if (fenceMatch && !(fenceMatch[1].startsWith("`") && fenceMatch[2].includes("`"))) {
          fenceChar = fenceMatch[1][0] as "`" | "~";
          fenceLen = fenceMatch[1].length;
        } else if (MATH_FENCE_RE.test(text)) {
          inMath = true;
        } else if (text.trim() === "" && lastNonBlankLine !== "") {
          pendingBlankCut = lineEnd;
        }
      }

      if (text.trim() !== "") lastNonBlankLine = text;
      scanPos = lineEnd;
    }

    if (foundRefDef) {
      clearState();
      refLocked = true;
      previous = markdown;
      hasPrevious = true;
      lastResult = { settled, tail: markdown };
      return lastResult;
    }

    if (added.length > 0) settled = settled.concat(added);
    previous = markdown;
    hasPrevious = true;
    lastResult = { settled, tail: markdown.slice(lastCut) };
    return lastResult;
  }

  function reset(): void {
    clearState();
  }

  return { update, reset };
}

/**
 * Splits a long streaming Markdown document at safe top-level block boundaries so previously
 * completed sections can be memoized without reparsing the entire prefix on every delta.
 */
export function splitStreamingMarkdownBlocks(
  markdown: string,
  chunkChars = DEFAULT_CHUNK_CHARS
): StreamingMarkdownSplit {
  if (markdown.length <= chunkChars) {
    return { settled: [], tail: markdown };
  }
  return createMarkdownSplitter(chunkChars).update(markdown);
}
