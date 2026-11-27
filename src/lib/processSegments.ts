import type { AssistantContentPart, DisplayEntry } from "@/types/ipc";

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
}

export const EMPTY_PROCESS_PLAN: ProcessPlan = { byEntry: new Map(), absorbed: new Set() };

/**
 * Splits the rendered entries at visible text (and any non-assistant bubble) and merges every
 * thinking/tool-call part between two such boundaries into one segment, across messages.
 * Segments with a single part are left out so they keep their native rendering.
 */
export function planProcessSegments(entries: DisplayEntry[], includeThinking: boolean): ProcessPlan {
  const byEntry = new Map<string, EntryProcessPlan>();
  let refs: ProcessRef[] = [];
  const flush = () => {
    if (refs.length >= 2) {
      const segment: ProcessSegment = {
        key: `seg-${refs[0].entryId}-${refs[0].partIdx}`,
        refs,
      };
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

  for (const entry of entries) {
    if (entry.kind !== "message") {
      flush();
      continue;
    }
    const message = entry.message;
    if (message.role === "toolResult") continue; // never rendered
    if (message.role !== "assistant") {
      flush();
      continue;
    }
    message.content.forEach((part, partIdx) => {
      if (part.type === "toolCall") {
        refs.push({ entryId: entry.id, partIdx, part });
      } else if (part.type === "thinking") {
        if (includeThinking && part.thinking.trim()) {
          refs.push({ entryId: entry.id, partIdx, part });
        }
      } else if (part.type === "text" && part.text.trim()) {
        flush();
      }
    });
  }
  flush();

  const absorbed = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "message" || entry.message.role !== "assistant") continue;
    const byPart = byEntry.get(entry.id);
    if (!byPart) continue;
    const empty = entry.message.content.every((part, idx) =>
      byPart.get(idx) === null ||
      (part.type === "text" && !part.text.trim()) ||
      (part.type === "thinking" && (!includeThinking || !part.thinking.trim()))
    );
    if (empty) absorbed.add(entry.id);
  }
  return { byEntry, absorbed };
}
