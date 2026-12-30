/**
 * Live line statistics for `write` / `edit` tool calls.
 *
 * While the model is still streaming tool-call arguments the file body is incomplete, so
 * the executed result (`details.addedLines/removedLines`) does not exist yet. These helpers
 * derive a cheap, monotonic estimate from the partially streamed arguments so the UI can
 * tick numbers up as lines arrive.
 */

import type { ToolFileEditResult, ToolResultDetails } from "@/types/ipc";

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
  | { kind: "batch"; blocks: number }
  | { kind: "edit"; addedLines: number; removedLines: number };

function isValidEditBlock(block: unknown): boolean {
  if (!block || typeof block !== "object") return false;
  const { old_string: before, new_string: after, replace_all } = block as Record<string, unknown>;
  return typeof before === "string" && before.length > 0 && typeof after === "string"
    && before !== after && !after.includes("\0")
    && before.replace(/\r\n/g, "\n") !== after.replace(/\r\n/g, "\n")
    && (replace_all === undefined || typeof replace_all === "boolean")
    && Object.keys(block).every(key => key === "old_string" || key === "new_string" || key === "replace_all");
}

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
    if ("edits" in args) {
      if (!Array.isArray(args.edits) || "old_string" in args || "new_string" in args || "replace_all" in args) return null;
      const blocks = args.edits.filter(isValidEditBlock).length;
      return blocks ? { kind: "batch", blocks } : null;
    }
    const oldText = typeof args.old_string === "string" ? args.old_string : "";
    const newText = typeof args.new_string === "string" ? args.new_string : "";
    if (!oldText || typeof args.new_string !== "string") return null;
    const diff = diffLineCounts(oldText, newText);
    return diff.addedLines || diff.removedLines ? { kind: "edit", ...diff } : null;
  }
  return null;
}

/** `code_refactor` 预览、影响分析与应用结果中的逐文件记录。 */
export function readCodeRefactorFiles(
  details: ToolResultDetails | undefined | null
): ToolFileEditResult[] {
  const files = details?.files;
  if (!Array.isArray(files)) return [];
  return files.filter(
    (file): file is ToolFileEditResult =>
      Boolean(file) && typeof file.path === "string" && file.path.trim().length > 0
  );
}

/** 预览和影响查询带有 `fileUnchanged`，只有实际应用的写入才算文件变更。 */
export function isCodeRefactorWrite(details: ToolResultDetails | undefined | null): boolean {
  return details?.fileUnchanged !== true && readCodeRefactorFiles(details).length > 0;
}

/** 成功应用的 `code_refactor` 写入路径；预览和影响查询返回空列表。 */
export function codeRefactorModifiedPaths(
  details: ToolResultDetails | undefined | null
): string[] {
  if (!isCodeRefactorWrite(details)) return [];
  const paths: string[] = [];
  for (const file of readCodeRefactorFiles(details)) {
    const path = file.recordedPath ?? file.path;
    if (typeof path === "string" && path.trim()) paths.push(path.trim());
  }
  return paths;
}

/** 内置文件工具实际写入的路径；失败调用或非写入结果返回空列表。 */
export function toolModifiedPaths(
  toolName: string,
  isError: boolean,
  details: ToolResultDetails | undefined | null
): string[] {
  if (isError || details?.fileUnchanged === true) return [];
  if (toolName === "code_refactor") return codeRefactorModifiedPaths(details);
  if (toolName === "write" || toolName === "edit") {
    const path = details?.path;
    return typeof path === "string" && path ? [path] : [];
  }
  return [];
}
