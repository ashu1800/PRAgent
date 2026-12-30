import { useBashJobsStore } from "@/stores/useBashJobsStore";
import { useSubagentStore } from "@/stores/useSubagentStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";

export interface WaitingWorkCounts {
  runningJobs: number;
  runningSubagents: number;
}

/**
 * Counts the detached work a run is currently parked on for one session.
 *
 * Only primitive numbers are selected so every poll tick doesn't re-render consumers;
 * the shared poller itself is owned by the session UI (status pill / activity rail).
 */
export function useWaitingWorkCounts(sessionId: string | undefined): WaitingWorkCounts {
  const runningJobs = useBashJobsStore((s) => {
    const snapshot = sessionId ? s.bySession[sessionId] : undefined;
    if (!snapshot) return 0;
    let count = 0;
    for (const job of snapshot.jobs) {
      if (job.status === "running" || job.status === "stopping") count += 1;
    }
    return count;
  });
  const runningSubagents = useSubagentStore((s) => {
    const tree = sessionId ? s.subagentTrees[sessionId] : undefined;
    if (!tree) return 0;
    let count = 0;
    for (const sub of tree.subagents) {
      if (sub.status === "running") count += 1;
    }
    return count;
  });
  return { runningJobs, runningSubagents };
}

/**
 * What the run is actually waiting for, or null when it is waiting on the model itself.
 * Mirrors the priority used by StickyRunningStatus so both waiting surfaces agree.
 */
export function useWaitingWorkLabel(sessionId: string | undefined): string | null {
  const { t } = useI18n();
  const { runningJobs, runningSubagents } = useWaitingWorkCounts(sessionId);
  if (runningJobs > 0) return t("chat.wait.backgroundJobs", { count: runningJobs });
  if (runningSubagents > 0) return t("chat.wait.subagents", { count: runningSubagents });
  return null;
}

export function useFollowupLabel(waiting: boolean): string {
  const sessionId = useSessionStore(s => waiting ? s.current?.sessionId : undefined);
  const work = useWaitingWorkLabel(sessionId);
  const { t } = useI18n();
  return work ?? t("session.status.waitingModel");
}
