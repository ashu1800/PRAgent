import type { GoalState } from "../types/ipc.ts";

/** Elapsed time while the goal was in the `active` phase only. */
export function goalActiveElapsedMs(
  goal: Pick<GoalState, "phase" | "activeMs" | "activeSince" | "updatedAt">,
  now = Date.now()
): number {
  const accumulated = Math.max(0, goal.activeMs ?? 0);
  if (goal.phase !== "active") return accumulated;
  const startedAt = goal.activeSince ?? goal.updatedAt;
  return accumulated + Math.max(0, now - startedAt);
}

/** Formats elapsed milliseconds in the compact `4h 9m 1s` style. */
export function formatGoalDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  if (minutes > 0 || hours > 0 || days > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(" ");
}
