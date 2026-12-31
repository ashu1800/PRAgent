import { toRelativeDisplayPath } from "./agentHelpers.ts";
import { toolSkipReason } from "./processSegments.ts";
import type { ToolResultContentPart, ToolResultDetails } from "@/types/ipc";

export type FileToolOp = "read" | "write" | "edit";

export interface FileMergeableCall {
  toolCallId: string;
  toolName: string;
  argumentsObj: Record<string, unknown>;
  status: "streamingArgs" | "running" | "done" | "error";
  startedAt?: number;
  durationMs?: number;
  details?: ToolResultDetails;
  resultContent?: readonly ToolResultContentPart[];
  missingResult?: boolean;
}

export interface MergedFileEntry<T extends FileMergeableCall> {
  kind: "file" | "single";
  key: string;
  call: T;
  /** Non-empty when >= 2 file tool calls on the same normalized path were merged. */
  mergedCalls?: T[];
  filePath?: string;
  latestOp?: FileToolOp;
  readCount?: number;
  editCount?: number;
  writeCount?: number;
  addedLines?: number;
  removedLines?: number;
}

export function normalizeFileToolOp(toolName: string): FileToolOp | null {
  const name = toolName.trim().toLowerCase();
  if (name === "read" || name === "read_file") return "read";
  if (name === "write" || name === "write_file") return "write";
  if (name === "edit" || name === "edit_file" || name === "multi_edit") return "edit";
  return null;
}

export function extractToolFilePath(
  argumentsObj: Record<string, unknown>,
  details?: ToolResultDetails
): string | null {
  if (typeof details?.path === "string" && details.path.trim()) {
    return details.path.trim();
  }
  const candidates = [argumentsObj?.file_path];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

/** 工具行、折叠摘要和运行状态共用同一个文件目标。参数未到齐时不从正文推断路径。 */
export function toolFileDisplayPath(
  args: Record<string, unknown>,
  cwd?: string | null,
  details?: ToolResultDetails
): string {
  const path = extractToolFilePath(args, details);
  return path ? toRelativeDisplayPath(path, cwd) : "";
}

export function normalizeFilePathKey(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  // Windows drive-letter paths compare case-insensitively on drive prefix and path.
  if (/^[A-Za-z]:\//.test(normalized)) {
    return normalized.toLowerCase();
  }
  return normalized;
}

/**
 * Merges multiple `read`/`write`/`edit` tool calls that touch the same normalized file path
 * within a tool call group or process segment into a single condensed row entry while keeping
 * all underlying calls available for inspection.
 */
export function mergeFileToolCalls<T extends FileMergeableCall>(
  calls: T[],
  separateCallId?: string
): MergedFileEntry<T>[] {
  const entries: MergedFileEntry<T>[] = [];
  const fileIndexByKey = new Map<string, number>();

  for (const call of calls) {
    const op = normalizeFileToolOp(call.toolName);
    const filePath = op ? extractToolFilePath(call.argumentsObj, call.details) : null;
    if (!op || !filePath || call.toolCallId === separateCallId || toolSkipReason(call)) {
      entries.push({
        kind: "single",
        key: call.toolCallId,
        call,
      });
      continue;
    }

    const pathKey = normalizeFilePathKey(filePath);
    const existingIdx = fileIndexByKey.get(pathKey);
    if (existingIdx === undefined) {
      fileIndexByKey.set(pathKey, entries.length);
      const added = typeof call.details?.addedLines === "number" ? call.details.addedLines : 0;
      const removed = typeof call.details?.removedLines === "number" ? call.details.removedLines : 0;
      entries.push({
        kind: "file",
        key: `file:${pathKey}:${call.toolCallId}`,
        call,
        mergedCalls: [call],
        filePath,
        latestOp: op,
        readCount: op === "read" ? 1 : 0,
        editCount: op === "edit" ? 1 : 0,
        writeCount: op === "write" ? 1 : 0,
        addedLines: added,
        removedLines: removed,
      });
      continue;
    }

    const existing = entries[existingIdx];
    const groupCalls = existing.mergedCalls ? [...existing.mergedCalls, call] : [existing.call, call];
    const readCount = (existing.readCount ?? 0) + (op === "read" ? 1 : 0);
    const editCount = (existing.editCount ?? 0) + (op === "edit" ? 1 : 0);
    const writeCount = (existing.writeCount ?? 0) + (op === "write" ? 1 : 0);
    const addedLines =
      (existing.addedLines ?? 0) +
      (typeof call.details?.addedLines === "number" ? call.details.addedLines : 0);
    const removedLines =
      (existing.removedLines ?? 0) +
      (typeof call.details?.removedLines === "number" ? call.details.removedLines : 0);

    // Latest active call takes precedence, preferring running/error over settled earlier reads.
    const latestActive =
      groupCalls.find((c) => c.status === "running" || c.status === "streamingArgs") ?? call;

    entries[existingIdx] = {
      ...existing,
      call: latestActive,
      mergedCalls: groupCalls,
      filePath,
      latestOp: op,
      readCount,
      editCount,
      writeCount,
      addedLines,
      removedLines,
    };
  }

  return entries.map((entry) => {
    if (entry.kind === "file" && (!entry.mergedCalls || entry.mergedCalls.length <= 1)) {
      return {
        kind: "single",
        key: entry.call.toolCallId,
        call: entry.call,
      };
    }
    return entry;
  });
}
