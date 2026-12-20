export interface StreamingMarkdownSplit {
  settled: string[];
  tail: string;
}

const DEFAULT_CHUNK_CHARS = 1200;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^`]*)$/;
const MATH_FENCE_RE = /^\s*\$\$\s*$/;
const REF_DEF_RE = /^ {0,3}\[[^\]]+\]:/m;
const TABLE_OR_QUOTE_OR_LIST_RE = /^\s*(?:\||>|(?:[-*+]|\d+[.)])\s)/;
const SETEXT_OR_INDENT_RE = /^(?:\s*(?:=+|-+)\s*$|(?:\t| {2,})\S)/;
// Top-level bullet items only (no indent): these can be split at the blank line between two
// items because the continuation renders as a sibling <ul> (spacing is flattened in CSS).
// Ordered lists are excluded: a split <ol> would restart numbering in the tail chunk.
// ponytail: ordered lists still stay unsplit; upgrade = carry a `start` counter per chunk.
const BULLET_ITEM_RE = /^[-*+]\s/;

/**
 * Splits a long streaming Markdown document at safe top-level block boundaries so previously
 * completed sections can be memoized without reparsing the entire prefix on every delta.
 */
export function splitStreamingMarkdownBlocks(
  markdown: string,
  chunkChars = DEFAULT_CHUNK_CHARS
): StreamingMarkdownSplit {
  // 新段首字出现即可切分，避免等待数百字后重挂载已显示的尾段。
  if (markdown.length <= chunkChars || REF_DEF_RE.test(markdown)) {
    return { settled: [], tail: markdown };
  }

  const lines = markdown.split("\n");
  const settled: string[] = [];

  let offset = 0;
  let lastCut = 0;
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let inMath = false;
  let lastNonBlankLine = "";
  let pendingBlankCut: number | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineEnd = offset + line.length + (i < lines.length - 1 ? 1 : 0);

    if (pendingBlankCut !== null) {
      if (line.trim() === "") {
        pendingBlankCut = lineEnd;
        offset = lineEnd;
        continue;
      }
      const prevUnsafe = TABLE_OR_QUOTE_OR_LIST_RE.test(lastNonBlankLine);
      const nextUnsafe =
        TABLE_OR_QUOTE_OR_LIST_RE.test(line) || SETEXT_OR_INDENT_RE.test(line);
      // Blank line between two top-level bullet items is a safe cut: each side is a
      // self-contained list, so memoizing the prefix does not change how either renders.
      const bulletToBullet =
        BULLET_ITEM_RE.test(lastNonBlankLine) && BULLET_ITEM_RE.test(line);
      const safeCut = (!prevUnsafe && !nextUnsafe) || bulletToBullet;
      if (safeCut && pendingBlankCut - lastCut >= chunkChars) {
        settled.push(markdown.slice(lastCut, pendingBlankCut));
        lastCut = pendingBlankCut;
      }
      pendingBlankCut = null;
    }

    if (fenceChar) {
      const trimmed = line.trim();
      // Closing fence: same char, at least as long as the opener, nothing else on the line.
      // (Plain string checks instead of a per-line `new RegExp` — this runs every frame.)
      if (trimmed.length >= fenceLen && trimmed === fenceChar.repeat(trimmed.length)) {
        fenceChar = null;
        fenceLen = 0;
      }
    } else if (inMath) {
      if (MATH_FENCE_RE.test(line)) {
        inMath = false;
      }
    } else {
      const fenceMatch = FENCE_OPEN_RE.exec(line);
      if (fenceMatch && !(fenceMatch[1].startsWith("`") && fenceMatch[2].includes("`"))) {
        fenceChar = fenceMatch[1][0] as "`" | "~";
        fenceLen = fenceMatch[1].length;
      } else if (MATH_FENCE_RE.test(line)) {
        inMath = true;
      } else if (line.trim() === "" && lastNonBlankLine !== "") {
        pendingBlankCut = lineEnd;
      }
    }

    if (line.trim() !== "") {
      lastNonBlankLine = line;
    }
    offset = lineEnd;
  }

  return {
    settled,
    tail: markdown.slice(lastCut),
  };
}
