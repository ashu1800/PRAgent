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

export type EditLineOp = "replace" | "before" | "after" | "delete";

export interface EditLineEdit {
  op: EditLineOp;
  start: number;
  end: number;
  content: string;
}

function isEditLineOp(value: unknown): value is EditLineOp {
  return value === "replace" || value === "before" || value === "after" || value === "delete";
}

function readEditLineOp(value: unknown): EditLineEdit | null {
  if (!value || typeof value !== "object") return null;
  const edit = value as Record<string, unknown>;
  if (!isEditLineOp(edit.op) || typeof edit.content !== "string") return null;
  const { start, end } = edit;
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 1 ||
    end < start ||
    ((edit.op === "before" || edit.op === "after") && start !== end) ||
    (edit.op === "delete" && edit.content !== "")
  ) {
    return null;
  }
  return { op: edit.op, start, end, content: edit.content };
}

// 只提取已完整传输的快照操作，旧协议仍走下方的文本差异计算。
export function readEditLineOps(args: Record<string, unknown> | undefined | null): EditLineEdit[] {
  if (!args || !Array.isArray(args.edits)) return [];
  const out: EditLineEdit[] = [];
  for (const item of args.edits) {
    const edit = readEditLineOp(item);
    if (edit) out.push(edit);
  }
  return out;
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
    const lineEdits = readEditLineOps(args);
    if (lineEdits.length > 0) {
      let addedLines = 0;
      let removedLines = 0;
      for (const edit of lineEdits) {
        if (edit.op !== "before" && edit.op !== "after") {
          removedLines += edit.end - edit.start + 1;
        }
        if (edit.op !== "delete") {
          addedLines += countTextLines(edit.content);
        }
      }
      if (addedLines === 0 && removedLines === 0) return null;
      return { kind: "edit", addedLines, removedLines };
    }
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
  if (isError) return [];
  if (toolName === "code_refactor") return codeRefactorModifiedPaths(details);
  if (toolName === "write" || toolName === "edit") {
    const path = details?.path;
    return typeof path === "string" && path ? [path] : [];
  }
  return [];
}
