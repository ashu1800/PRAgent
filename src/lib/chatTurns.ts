import { isGoalContinuePrompt, normalizeWorkspacePathKey } from "./agentHelpers.ts";
import type { DisplayEntry } from "@/types/ipc";

export interface TurnGroup {
  id: string;
  entries: DisplayEntry[];
}

export interface TurnDiffFile {
  path: string;
  addedLines: number;
  removedLines: number;
}

export interface TurnDiffSummary {
  fileCount: number;
  addedLines: number;
  removedLines: number;
  files: TurnDiffFile[];
}

/** Aggregate per-turn file changes and +/- line counts from successful edit/write tool results. */
export function summarizeTurnDiff(entries: DisplayEntry[]): TurnDiffSummary | null {
  const filesByKey = new Map<string, TurnDiffFile>();
  let addedLines = 0;
  let removedLines = 0;

  for (const entry of entries) {
    if (entry.kind !== "message" || entry.message.role !== "toolResult") continue;
    if (entry.message.isError) continue;
    if (entry.message.toolName !== "edit" && entry.message.toolName !== "write") continue;

    const details = entry.message.details;
    const added =
      typeof details?.addedLines === "number" && Number.isFinite(details.addedLines)
        ? Math.max(0, details.addedLines)
        : 0;
    const removed =
      typeof details?.removedLines === "number" && Number.isFinite(details.removedLines)
        ? Math.max(0, details.removedLines)
        : 0;
    addedLines += added;
    removedLines += removed;

    const rawPath = typeof details?.path === "string" ? details.path.trim() : "";
    if (rawPath) {
      const key = normalizeWorkspacePathKey(rawPath);
      const existing = filesByKey.get(key);
      if (existing) {
        existing.addedLines += added;
        existing.removedLines += removed;
      } else {
        filesByKey.set(key, {
          path: rawPath,
          addedLines: added,
          removedLines: removed,
        });
      }
    }
  }

  if (filesByKey.size === 0 && addedLines === 0 && removedLines === 0) {
    return null;
  }

  return {
    fileCount: filesByKey.size,
    addedLines,
    removedLines,
    files: Array.from(filesByKey.values()),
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
  return !isGoalContinuePrompt(text);
}

/** Keep the newest whole turns until at least `maxEntries` entries are shown. */
export function windowTurnGroups(
  groups: TurnGroup[],
  maxEntries: number
): { visible: TurnGroup[]; hiddenEntryCount: number } {
  let shown = 0;
  let start = groups.length;
  while (start > 0 && shown < maxEntries) {
    start -= 1;
    shown += groups[start].entries.length;
  }
  let total = shown;
  for (let i = 0; i < start; i += 1) total += groups[i].entries.length;
  return { visible: start === 0 ? groups : groups.slice(start), hiddenEntryCount: total - shown };
}

export function groupEntriesIntoTurns(entries: DisplayEntry[]): TurnGroup[] {
  const groups: TurnGroup[] = [];
  let current: DisplayEntry[] = [];
  const flush = () => {
    if (current.length === 0) return;
    const userEntry = current.find((entry) => isUserTurnBoundary(entry));
    groups.push({ id: userEntry?.id ?? current[0].id, entries: current });
    current = [];
  };
  for (const entry of entries) {
    if (isUserTurnBoundary(entry) && current.length > 0) flush();
    current.push(entry);
  }
  flush();
  return groups;
}
