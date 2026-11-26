import { isGoalContinuePrompt } from "./agentHelpers.ts";
import type { DisplayEntry } from "@/types/ipc";

export interface TurnGroup {
  id: string;
  entries: DisplayEntry[];
}

export function isUserTurnBoundary(entry: DisplayEntry): boolean {
  if (entry.kind !== "message" || entry.message.role !== "user") return false;
  const text = entry.message.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
  return !isGoalContinuePrompt(text);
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
