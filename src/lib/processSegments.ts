import { isComputerToolName } from "./computerTool.ts";
import { isBackgroundJobNoticeEntry } from "./agentHelpers.ts";
import type { AssistantContentPart, DisplayEntry, ToolResultContentPart, ToolResultDetails } from "@/types/ipc";

interface ToolOutcomeInput {
  status: string;
  toolName: string;
  details?: ToolResultDetails;
  resultContent?: readonly ToolResultContentPart[];
  missingResult?: boolean;
}

export function toolSkipReason({ status, details, resultContent, missingResult }: Partial<ToolOutcomeInput>) {
  if (status !== "error" || missingResult) return;
  if (details?.status === "skipped" && details.skipReason) return details.skipReason;
  // 旧版插队结果没有原因字段，且普通工具连 status 也没有。只匹配宿主生成的完整回执。
  if ((!details?.status || details.status === "skipped") && resultContent?.length === 1 &&
      resultContent[0].type === "text" && resultContent[0].text === "Skipped due to queued user message.") {
    return "queuedUserMessage";
  }
  if (details?.status === "skipped") return "other";
}

// 按结果元数据补齐历史记录，不把命令的正常非零退出误判为工具故障。
export function toolOutcome(call: ToolOutcomeInput) {
  const { status, toolName, details, missingResult } = call;
  if (status === "running" || status === "streamingArgs") return "active";
  if (missingResult) return "missing";
  if (isComputerToolName(toolName) && details?.status === "denied") return "denied";
  if (details?.timedOut || details?.status === "timed_out" || details?.status === "timedOut") return "timeout";
  if (details?.aborted || details?.cancelled || details?.status === "cancelled" || details?.status === "aborted") return "interrupted";
  if (toolName === "bash" && details?.signal != null) return "failed";
  if (toolName === "bash" && typeof details?.exitCode === "number" && details.exitCode !== 0) return "nonzero";
  if (status === "error" && details?.recoverableMiss === true) return "miss";
  if (toolSkipReason(call)) return "skipped";
  return status === "error" || (toolName === "bash" && (details?.status === "failed" || details?.status === "error")) ? "failed" : "done";
}

export function isToolSummaryError(call: ToolOutcomeInput): boolean {
  const outcome = toolOutcome(call);
  return outcome === "failed" || outcome === "timeout" || outcome === "interrupted" || outcome === "missing";
}

export function summarizeToolOutcomes(calls: readonly (ToolOutcomeInput & { durationMs?: number })[]) {
  const counts = { completed: 0, skipped: 0, failed: 0, missed: 0, timeout: 0, incomplete: 0, nonzero: 0, duration: 0 };
  for (const call of calls) {
    counts.duration += call.durationMs ?? 0;
    const result = toolOutcome(call);
    if (result === "done") counts.completed++;
    else if (result === "skipped") counts.skipped++;
    else if (result === "miss") counts.missed++;
    else if (result === "missing" || result === "interrupted") counts.incomplete++;
    else if (result === "failed" || result === "timeout" || result === "nonzero") counts[result]++;
  }
  return { ...counts, errorCount: counts.failed + counts.timeout + counts.incomplete };
}

export type ProcessPart = Extract<AssistantContentPart, { type: "thinking" | "toolCall" }>;

export interface ProcessRef {
  entryId: string;
  partIdx: number;
  part: ProcessPart;
}

export interface ProcessSegment {
  key: string;
  refs: ProcessRef[];
}

/** partIdx -> segment (at its first part) or null (rendered by an earlier anchor). */
export type EntryProcessPlan = Map<number, ProcessSegment | null>;

export interface ProcessPlan {
  byEntry: Map<string, EntryProcessPlan>;
  /** Assistant entries with nothing left to render once merged parts are removed. */
  absorbed: Set<string>;
  /** Segment key when the tail of the analyzed entries ends directly in a merged segment. */
  trailingSegmentKey: string | null;
}

export const EMPTY_PROCESS_PLAN: ProcessPlan = {
  byEntry: new Map(),
  absorbed: new Set(),
  trailingSegmentKey: null,
};

export const LIVE_PROCESS_ENTRY_ID = "__live_streaming_process__";

export interface StreamProcessPartLike {
  type: string;
  thinking?: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

/**
 * Splits the rendered entries at visible text (and any non-assistant bubble) and merges every
 * thinking/tool-call part between two such boundaries into one segment, across messages.
 * Segments with a single part are left out so they keep their native rendering.
 */
export function planProcessSegments(entries: DisplayEntry[], includeThinking: boolean): ProcessPlan {
  const byEntry = new Map<string, EntryProcessPlan>();
  let refs: ProcessRef[] = [];
  let trailingSegmentKey: string | null = null;
  const flush = (atTail = false) => {
    if (refs.length >= 2) {
      const segment: ProcessSegment = {
        key: `seg-${refs[0].entryId}-${refs[0].partIdx}`,
        refs,
      };
      if (atTail) trailingSegmentKey = segment.key;
      refs.forEach((ref, i) => {
        let byPart = byEntry.get(ref.entryId);
        if (!byPart) {
          byPart = new Map();
          byEntry.set(ref.entryId, byPart);
        }
        byPart.set(ref.partIdx, i === 0 ? segment : null);
      });
    }
    refs = [];
  };

  const isVisibleThinking = (entry: DisplayEntry, partIdx: number, thinking: string): boolean => {
    if (!includeThinking) return false;
    if (thinking.trim().length > 0) return true;
    return (
      entry.id === LIVE_PROCESS_ENTRY_ID &&
      entry.kind === "message" &&
      entry.message.role === "assistant" &&
      partIdx === entry.message.content.length - 1
    );
  };

  for (const entry of entries) {
    if (entry.kind !== "message") {
      flush();
      continue;
    }
    const message = entry.message;
    if (message.role === "toolResult" || isBackgroundJobNoticeEntry(entry)) continue; // never rendered
    if (message.role !== "assistant") {
      flush();
      continue;
    }
    message.content.forEach((part, partIdx) => {
      if (part.type === "toolCall") {
        refs.push({ entryId: entry.id, partIdx, part });
      } else if (part.type === "thinking") {
        if (isVisibleThinking(entry, partIdx, part.thinking)) {
          refs.push({ entryId: entry.id, partIdx, part });
        }
      } else if (part.type === "text" && part.text.trim()) {
        flush();
      }
    });
  }
  flush(true);

  const absorbed = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "message" || entry.message.role !== "assistant") continue;
    const byPart = byEntry.get(entry.id);
    if (!byPart) continue;
    const empty = entry.message.content.every((part, idx) =>
      byPart.get(idx) === null ||
      (part.type === "text" && !part.text.trim()) ||
      (part.type === "thinking" && !isVisibleThinking(entry, idx, part.thinking))
    );
    if (empty) absorbed.add(entry.id);
  }
  return { byEntry, absorbed, trailingSegmentKey };
}

/**
 * Returns the index of the actively streaming thinking block at the tail of `parts`,
 * or `-1` once non-empty answer prose or a tool call follows it.
 */
export function findActiveThinkingIndex(
  parts: readonly (StreamProcessPartLike | null | undefined)[] | undefined
): number {
  if (!parts) return -1;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const p = parts[i];
    if (!p) continue;
    if (p.type === "thinking") {
      if (p.thinking?.trim() || i === parts.length - 1) return i;
      continue;
    }
    if (p.type === "text") {
      if (p.text && p.text.length > 0) return -1;
      continue;
    }
    return -1;
  }
  return -1;
}

/**
 * Returns true when `entries` ends in an open process sequence (tool calls or visible thinking
 * with no subsequent visible text or non-assistant message).
 */
export function hasTrailingProcessEntries(
  entries: readonly DisplayEntry[],
  includeThinking: boolean
): boolean {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry || entry.kind !== "message") return false;
    if (entry.message.role === "toolResult" || isBackgroundJobNoticeEntry(entry)) continue;
    if (entry.message.role !== "assistant") return false;
    for (let j = entry.message.content.length - 1; j >= 0; j -= 1) {
      const part = entry.message.content[j];
      if (part.type === "text" && part.text.trim()) return false;
      if (part.type === "toolCall") return true;
      if (part.type === "thinking" && includeThinking && part.thinking.trim()) return true;
    }
  }
  return false;
}

/** Returns true when the trailing persisted assistant message contains at least one tool call. */
export function hasTrailingProcessToolCall(entries: readonly DisplayEntry[]): boolean {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry || entry.kind !== "message") return false;
    if (entry.message.role === "toolResult" || isBackgroundJobNoticeEntry(entry)) continue;
    if (entry.message.role !== "assistant") return false;
    if (entry.message.content.some((p) => p.type === "toolCall")) return true;
    if (entry.message.content.some((p) => p.type === "text" && p.text.trim())) return false;
  }
  return false;
}

/**
 * Computes how many leading `streaming.parts` can fold into the active turn's trailing process row
 * so persisted and live streaming steps share a single compact line without jumping.
 */
export function countMergedStreamProcessPrefix(
  entries: readonly DisplayEntry[],
  parts: readonly (StreamProcessPartLike | null | undefined)[] | undefined,
  includeThinking: boolean,
  activeThinkingIdx: number
): number {
  if (!parts || parts.length === 0) return 0;
  if (!hasTrailingProcessEntries(entries, includeThinking)) return 0;

  let mergeCount = 0;
  let hasProcessContent = false;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) {
      mergeCount = i + 1;
      continue;
    }
    if (part.type === "toolCall" && part.id && part.name) {
      mergeCount = i + 1;
      hasProcessContent = true;
      continue;
    }
    if (part.type === "thinking") {
      mergeCount = i + 1;
      const isTailActive = activeThinkingIdx >= 0 ? i === activeThinkingIdx : i === parts.length - 1;
      if (includeThinking && (part.thinking?.trim() || isTailActive)) {
        hasProcessContent = true;
      }
      continue;
    }
    if (part.type === "text" && !part.text) {
      mergeCount = i + 1;
      continue;
    }
    break;
  }
  return hasProcessContent ? mergeCount : 0;
}
