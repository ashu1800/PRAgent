/**
 * Live line statistics for `write` / `edit` tool calls.
 *
 * While the model is still streaming tool-call arguments the file body is incomplete, so
 * the executed result (`details.addedLines/removedLines`) does not exist yet. These helpers
 * derive a cheap, monotonic estimate from the partially streamed arguments so the UI can
 * tick numbers up as lines arrive.
 */

let lastCountedText: string | null = null;
let lastCountedLines = 0;

/** Number of lines in `text`; a trailing newline does not add an empty extra line. */
export function countTextLines(text: string): number {
  if (!text) return 0;
  // Renders repeat on every stream frame while the argument string is only re-decoded a
  // few times per second; pointer-fast equality keeps large bodies from being rescanned.
  if (text === lastCountedText) return lastCountedLines;
  let lines = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  const total = text.charCodeAt(text.length - 1) === 10 ? lines : lines + 1;
  lastCountedText = text;
  lastCountedLines = total;
  return total;
}

/** Above this many middle lines the exact LCS pass is skipped for responsiveness. */
const MAX_LCS_LINES = 240;

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  // A trailing newline terminates the last line instead of opening an extra empty one.
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Length of the longest common subsequence of two line arrays (rolling DP). */
function lcsLineCount(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const rows = a.length + 1;
  const cols = b.length + 1;
  let prev = new Uint16Array(cols);
  let curr = new Uint16Array(cols);
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      curr[j] =
        a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], curr[j - 1]);
    }
    const swap = prev;
    prev = curr;
    curr = swap;
    curr.fill(0);
  }
  return prev[cols - 1];
}

export interface LineDiffCounts {
  addedLines: number;
  removedLines: number;
}

/**
 * Line-level added/removed counts between the old and new snippets. Common leading and
 * trailing lines are trimmed first; the middle is diffed exactly while small enough, else
 * counted by line membership so huge replacements stay `O(n)`.
 */
export function diffLineCounts(oldText: string, newText: string): LineDiffCounts {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  if (midA.length === 0 || midB.length === 0) {
    return { addedLines: midB.length, removedLines: midA.length };
  }
  if (midA.length > MAX_LCS_LINES || midB.length > MAX_LCS_LINES) {
    const remaining = new Map<string, number>();
    for (const line of midB) remaining.set(line, (remaining.get(line) ?? 0) + 1);
    let matched = 0;
    for (const line of midA) {
      const left = remaining.get(line) ?? 0;
      if (left > 0) {
        remaining.set(line, left - 1);
        matched++;
      }
    }
    return {
      addedLines: midB.length - matched,
      removedLines: midA.length - matched,
    };
  }
  const common = lcsLineCount(midA, midB);
  return { addedLines: midB.length - common, removedLines: midA.length - common };
}

export type LiveFileStats =
  | { kind: "write"; lines: number }
  | { kind: "edit"; addedLines: number; removedLines: number };

/** Derives live stats from (possibly partially streamed) tool arguments. */
export function getLiveFileStats(
  toolName: string,
  args: Record<string, unknown> | undefined | null
): LiveFileStats | null {
  if (!args) return null;
  if (toolName === "write") {
    const content = typeof args.content === "string" ? args.content : "";
    const lines = countTextLines(content);
    return lines > 0 ? { kind: "write", lines } : null;
  }
  if (toolName === "edit") {
    // 兼容旧会话和仍在传输中的旧格式调用。
    const edits = Array.isArray(args.edits)
      ? args.edits
      : [{ oldText: args.oldText, newText: args.newText }];
    let addedLines = 0;
    let removedLines = 0;
    for (const edit of edits) {
      if (!edit || typeof edit !== "object") continue;
      const { oldText, newText } = edit as Record<string, unknown>;
      // 参数逐字段流入：newText 尚未开始时不提前显示删除，空 oldText 也无效。
      if (typeof oldText !== "string" || typeof newText !== "string" || oldText.length === 0) {
        continue;
      }
      const diff = diffLineCounts(oldText, newText);
      addedLines += diff.addedLines;
      removedLines += diff.removedLines;
    }
    if (addedLines === 0 && removedLines === 0) return null;
    return { kind: "edit", addedLines, removedLines };
  }
  return null;
}
