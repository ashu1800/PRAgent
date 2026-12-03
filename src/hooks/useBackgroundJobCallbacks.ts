import { useEffect } from "react";
import { api } from "@/lib/tauri";
import {
  formatBackgroundJobNotice,
  isTerminalJobStatus,
} from "@/lib/backgroundJobNotice";
import { useBashJobs } from "@/hooks/useBashJobs";
import { useBashJobsStore } from "@/stores/useBashJobsStore";
import { useSessionStore } from "@/stores/useSessionStore";
import type { BashJobSnapshot, BashJobSummary } from "@/types/ipc";

/** Jobs whose completion has already been handed to the model (or was pre-existing). */
const handled = new Set<string>();
/** Delivery attempts per job; a transient IPC failure gets a few tries, not forever. */
const attempts = new Map<string, number>();
/** Sessions whose first snapshot has been recorded as the baseline. */
const seeded = new Set<string>();
/** Guards against delivering twice while the snapshot fetch is in flight. */
const delivering = new Set<string>();

const MAX_ATTEMPTS = 3;
const MAX_TRACKED = 500;

const keyOf = (sessionId: string, jobId: string) => `${sessionId}:${jobId}`;

/** Keeps the bookkeeping sets from growing without bound over a long app session. */
function remember(key: string): void {
  handled.add(key);
  attempts.delete(key);
  if (handled.size <= MAX_TRACKED) return;
  const overflow = handled.size - MAX_TRACKED;
  let dropped = 0;
  for (const entry of handled) {
    handled.delete(entry);
    if (++dropped >= overflow) break;
  }
}

async function deliver(sessionId: string, job: BashJobSummary): Promise<void> {
  const key = keyOf(sessionId, job.jobId);
  if (delivering.has(key)) return;
  delivering.add(key);
  try {
    let output = "";
    let truncated = false;
    try {
      const snapshot: BashJobSnapshot = await api.jobsSnapshot(sessionId, job.jobId);
      output = snapshot.output ?? "";
      truncated = Boolean(snapshot.outputTruncated);
    } catch {
      // The job may already have been pruned; the summary alone is still useful.
    }
    const store = useSessionStore.getState();
    const summary = store.sessions.find((item) => item.sessionId === sessionId);
    const active = store.current?.sessionId === sessionId ? store.current : undefined;
    const sessionPath = active?.sessionPath ?? summary?.sessionPath;
    const cwd = active?.cwd ?? summary?.cwd;
    if (!sessionPath || !cwd) {
      // The session is not resolvable right now (still loading, or just closed). Retrying
      // is pointless without a path, so stop after the attempt budget instead of looping.
      const tried = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, tried);
      if (tried >= MAX_ATTEMPTS) remember(key);
      return;
    }
    await store.deliverBackgroundNotice(
      sessionId,
      sessionPath,
      cwd,
      formatBackgroundJobNotice(job, output, truncated)
    );
    remember(key);
  } catch {
    // A failed wake must not retry forever: give it a few polls, then let it go. The job
    // stays visible (and stoppable) in the panel either way.
    const tried = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, tried);
    if (tried >= MAX_ATTEMPTS) remember(key);
  } finally {
    delivering.delete(key);
  }
}

/**
 * Calls the model back when a detached background job finishes.
 *
 * Mounted once for the whole app: any session whose job list is being polled will wake its
 * own run, even when the user has switched to another conversation. Only jobs the model
 * explicitly asked to be notified about are considered, and the first snapshot of a
 * session is treated as a baseline so restarting the app never re-announces old jobs.
 */
export function useBackgroundJobCallbacks(): void {
  const bySession = useBashJobsStore((s) => s.bySession);
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  // Keep the open conversation's jobs polled even when the side panel is collapsed: the
  // callback must not depend on a panel being visible.
  useBashJobs(sessionId, false);

  useEffect(() => {
    for (const [ownedSessionId, snapshot] of Object.entries(bySession)) {
      const jobs = snapshot.jobs;
      const isBaseline = !seeded.has(ownedSessionId);
      if (isBaseline) seeded.add(ownedSessionId);
      for (const job of jobs) {
        if (!isTerminalJobStatus(job.status)) continue;
        const key = keyOf(ownedSessionId, job.jobId);
        if (handled.has(key)) continue;
        if (job.notifyOnComplete !== true) {
          // Never call back for opted-out daemons or auto-promoted jobs (those resume
          // inside their own turn, so a second wake would duplicate the result).
          remember(key);
          continue;
        }
        if (isBaseline) {
          // Already finished before we started watching: do not replay history.
          remember(key);
          continue;
        }
        void deliver(ownedSessionId, job);
      }
    }
  }, [bySession]);
}
