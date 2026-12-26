import { isInternalContinuationPrompt, normalizeWorkspacePathKey } from "./agentHelpers.ts";
import { splitAttachedFiles } from "./userMessageLayout.ts";
import type { DiffHunk, DisplayEntry, QueuedInput } from "@/types/ipc";

export interface TurnGroup {
  id: string;
  entries: DisplayEntry[];
}

export interface TurnDiffFile {
  path: string;
  addedLines: number;
  removedLines: number;
  edits: Array<{ id: string; tool: "write" | "edit" | "code_refactor"; hunks: DiffHunk[] }>;
}

export interface TurnDiffSummary {
  fileCount: number;
  addedLines: number;
  removedLines: number;
  files: TurnDiffFile[];
  commands: Array<{ id: string; sourceId?: string; command?: string; exitCode?: number; status?: string; failed: boolean }>;
  canRewind: boolean;
}

/** 按文件合并单文件编辑与已应用重构的行数和差异。 */
export function summarizeTurnDiff(entries: DisplayEntry[]): TurnDiffSummary | null {
  const filesByKey = new Map<string, TurnDiffFile>();
  let addedLines = 0;
  let removedLines = 0;
  let canRewind = true;
  let editCount = 0;
  const commands: TurnDiffSummary["commands"] = [];
  const shellCalls = new Map<string, { sourceId: string; command?: string }>();

  for (const entry of entries) {
    if (entry.kind === "bashExecution") {
      const exitCode = typeof entry.exitCode === "number" ? entry.exitCode : undefined;
      commands.push({ id: entry.id, sourceId: entry.id, command: entry.command, exitCode,
        failed: entry.cancelled || (exitCode != null && exitCode !== 0) });
      continue;
    }
    if (entry.kind === "message" && entry.message.role === "assistant") {
      for (const part of entry.message.content) {
        if (part.type !== "toolCall" || part.name !== "bash") continue;
        const command = part.arguments.command;
        shellCalls.set(part.id, { sourceId: entry.id, command: typeof command === "string" ? command : undefined });
      }
      continue;
    }
    if (entry.kind !== "message" || entry.message.role !== "toolResult") continue;
    if (entry.message.toolName === "bash") {
      const { details, isError, toolCallId } = entry.message;
      const call = shellCalls.get(toolCallId);
      const exitCode = typeof details?.exitCode === "number" ? details.exitCode : undefined;
      const status = details?.status ?? (details?.jobId ? "background" : undefined);
      commands.push({ id: entry.id, ...call, exitCode, status,
        failed: isError || !!(details?.timedOut || details?.cancelled || details?.aborted) ||
          (exitCode != null && exitCode !== 0) || ["failed", "error", "cancelled", "aborted", "timedOut", "timed_out"].includes(status ?? ""),
      });
      continue;
    }
    if (entry.message.isError) continue;
    const toolName = entry.message.toolName;
    if (toolName !== "edit" && toolName !== "write" && toolName !== "code_refactor") continue;

    const details = entry.message.details;
    if (details?.fileUnchanged === true) continue;
    const batch = toolName === "code_refactor";
    const files = batch ? details?.files : [details];
    if (!Array.isArray(files) || files.length === 0) {
      canRewind = false;
      continue;
    }
    for (const file of files) {
      editCount += 1;
      const path = file?.recordedPath ?? file?.path;
      const rawPath = typeof path === "string" ? path.trim() : "";
      canRewind &&= editCount <= 32 && typeof file?.fileRewindId === "string";
      if (batch) {
        canRewind &&= Boolean(rawPath && file?.fileRewindId?.trim()) &&
          Number.isFinite(file?.addedLines) && Number.isFinite(file?.removedLines) && Array.isArray(file?.hunks);
      }
      const added = typeof file?.addedLines === "number" && Number.isFinite(file.addedLines) ? Math.max(0, file.addedLines) : 0;
      const removed = typeof file?.removedLines === "number" && Number.isFinite(file.removedLines) ? Math.max(0, file.removedLines) : 0;
      addedLines += added;
      removedLines += removed;
      if (!rawPath) continue;
      const key = normalizeWorkspacePathKey(rawPath);
      const item: TurnDiffFile = filesByKey.get(key) ?? { path: rawPath, addedLines: 0, removedLines: 0, edits: [] };
      item.addedLines += added;
      item.removedLines += removed;
      item.edits.push({ id: entry.id, tool: toolName, hunks: Array.isArray(file?.hunks) ? file.hunks : [] });
      filesByKey.set(key, item);
    }
  }

  if (filesByKey.size === 0 && commands.length === 0 && addedLines === 0 && removedLines === 0) {
    return null;
  }

  return {
    fileCount: filesByKey.size,
    addedLines,
    removedLines,
    files: Array.from(filesByKey.values()),
    commands,
    canRewind: canRewind && editCount > 0,
  };
}

export function isUserTurnBoundary(entry: DisplayEntry): boolean {
  if (entry.kind !== "message" || entry.message.role !== "user") return false;
  if (entry.source) return false;
  const text = entry.message.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
  return !isInternalContinuationPrompt(text);
}

/** 与后端 retryable_user_message 一致，只跨过失败残片和已有结果的工具步骤。 */
export function lastRetryablePromptEntry(
  entries: readonly DisplayEntry[]
): DisplayEntry | null {
  const results = new Set<string>();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.kind !== "message" || entry.source) continue;
    const { message } = entry;
    if (message.role === "user") {
      return !results.size && isUserTurnBoundary(entry) && !entry.id.startsWith("pending-") ? entry : null;
    }
    if (message.role === "toolResult") {
      results.add(message.toolCallId);
      continue;
    }
    let hasCalls = false;
    for (const part of message.content) {
      if (part.type !== "toolCall") continue;
      hasCalls = true;
      if (!results.delete(part.id)) return null;
    }
    if (!hasCalls && message.stopReason !== "error") return null;
  }
  return null;
}

/** Keep whole turns from the tail. A session switch can cap the first render by turn count too. */
export function windowTurnGroups(
  groups: TurnGroup[],
  maxEntries: number,
  maxTurns = groups.length
): { visible: TurnGroup[]; hiddenEntryCount: number } {
  let shown = 0;
  let start = groups.length;
  while (start > 0 && shown < maxEntries && groups.length - start < maxTurns) {
    start -= 1;
    shown += groups[start].entries.length;
  }
  let total = shown;
  for (let i = 0; i < start; i += 1) total += groups[i].entries.length;
  return { visible: start === 0 ? groups : groups.slice(start), hiddenEntryCount: total - shown };
}

export function queuedEntry(item: QueuedInput): DisplayEntry {
  return {
    kind: "message",
    id: item.id,
    timestamp: new Date(item.createdAt).toISOString(),
    message: {
      role: "user",
      timestamp: item.createdAt,
      content: [
        { type: "text", text: item.text },
        ...item.images.map(({ data, mimeType }) => ({ type: "image" as const, data, mimeType })),
      ],
    },
  };
}

// 插话先显示在流式回复后方。后端落盘沿用队列 ID，正式条目可能先于队列刷新到达。
export function withSteeringTurns(turns: TurnGroup[], steering: readonly QueuedInput[]): TurnGroup[] {
  if (!steering.length) return turns;
  const shown = new Set(turns.map((turn) => turn.id));
  const pending: TurnGroup[] = [];
  for (const item of steering) {
    if (item.mode !== "steer" || shown.has(item.id) || isInternalContinuationPrompt(item.text)) continue;
    shown.add(item.id);
    pending.push({ id: item.id, entries: [queuedEntry(item)] });
  }
  return pending.length ? turns.concat(pending) : turns;
}

export function groupEntriesIntoTurns(entries: DisplayEntry[]): TurnGroup[] {
  const groups: TurnGroup[] = [];
  let current: TurnGroup | undefined;
  for (const entry of entries) {
    if (!current || isUserTurnBoundary(entry)) {
      current = { id: entry.id, entries: [] };
      groups.push(current);
    }
    current.entries.push(entry);
  }
  return groups;
}

/**
 * Content key for matching an optimistic user entry (id `pending-*`) to its persisted twin.
 * Optimistic ids never equal backend ids, so content is the only bridge.
 */
export function userEntryKey(entry: DisplayEntry): string {
  if (entry.kind !== "message" || entry.message.role !== "user") return "";
  const rawText = entry.message.content
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("");
  const text = splitAttachedFiles(rawText).prompt;
  const images = entry.message.content.filter((p) => p.type === "image").length;
  return `${text}\u0000${images}`;
}

function getEntryTimestampMs(entry: DisplayEntry): number {
  if (entry.kind === "message" && typeof entry.message.timestamp === "number" && Number.isFinite(entry.message.timestamp)) {
    return entry.message.timestamp;
  }
  const parsed = Date.parse(entry.timestamp);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Append the pending (optimistic / in-flight) entries that are not already present in the freshly
 * loaded list. Ids handle everything except user messages, which need content matching; counts
 * (not a Set) ensure two identical prompts keep both occurrences.
 */
export function mergePendingEntries(
  loadedEntries: DisplayEntry[],
  pendingEntries: DisplayEntry[]
): DisplayEntry[] {
  if (pendingEntries.length === 0) return loadedEntries;
  const seenToolResults = new Set<string>();
  const seenIds = new Set<string>();
  const pendingUserKeys = new Set<string>();
  let minPendingUserTs = Number.POSITIVE_INFINITY;
  for (const pe of pendingEntries) {
    if (pe.kind === "message" && pe.message.role === "user") {
      pendingUserKeys.add(userEntryKey(pe));
      const ts = getEntryTimestampMs(pe);
      if (ts > 1000 && ts < minPendingUserTs) {
        minPendingUserTs = ts;
      }
    }
  }

  let tailStart = 0;
  for (let i = 0; i < loadedEntries.length; i += 1) {
    const e = loadedEntries[i];
    seenIds.add(e.id);
    if (e.kind === "message" && e.message.role === "toolResult") {
      seenToolResults.add(e.message.toolCallId);
    }
    if (e.kind === "message" && e.message.role === "user") {
      const key = userEntryKey(e);
      const ts = getEntryTimestampMs(e);
      const isOlderThanPendingWindow =
        Number.isFinite(minPendingUserTs) && ts > 1000 && ts < minPendingUserTs - 500;
      if (isOlderThanPendingWindow || !pendingUserKeys.has(key)) {
        tailStart = i + 1;
      }
    }
  }

  const loadedUserKeyCounts = new Map<string, number>();
  for (let i = tailStart; i < loadedEntries.length; i += 1) {
    const e = loadedEntries[i];
    if (e.kind === "message" && e.message.role === "user") {
      const key = userEntryKey(e);
      loadedUserKeyCounts.set(key, (loadedUserKeyCounts.get(key) ?? 0) + 1);
    }
  }
  const consumedUserKeys = new Map<string, number>();
  const extra = pendingEntries.filter((pe) => {
    if (seenIds.has(pe.id)) return false;
    if (pe.kind === "message" && pe.message.role === "toolResult") {
      return !seenToolResults.has(pe.message.toolCallId);
    }
    if (pe.kind === "message" && pe.message.role === "user") {
      const key = userEntryKey(pe);
      const consumed = consumedUserKeys.get(key) ?? 0;
      consumedUserKeys.set(key, consumed + 1);
      return consumed >= (loadedUserKeyCounts.get(key) ?? 0);
    }
    return true;
  });
  return extra.length > 0 ? [...loadedEntries, ...extra] : loadedEntries;
}
