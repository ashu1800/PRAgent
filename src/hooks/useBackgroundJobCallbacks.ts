import { useEffect } from "react";
import { api } from "@/lib/tauri";
import {
  formatBackgroundJobNotice,
  isTerminalJobStatus,
} from "@/lib/backgroundJobNotice";
import { useBashJobs } from "@/hooks/useBashJobs";
import { useBashJobsStore } from "@/stores/useBashJobsStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { notifySessionAttention } from "@/lib/notifications";
import type { BashJobSnapshot, BashJobSummary } from "@/types/ipc";

/** Jobs whose completion has already been handed to the model (or was pre-existing). */
const handled = new Set<string>();
/** Jobs whose completion notification was already emitted; keeps retries from repeating it. */
const notified = new Set<string>();
/** Delivery attempts per job; a transient IPC failure gets a few tries, not forever. */
const attempts = new Map<string, number>();
/** Sessions whose first snapshot has been recorded as the baseline. */
const seeded = new Set<string>();
/** Guards against delivering twice while the snapshot fetch is in flight. */
const delivering = new Set<string>();
/** Jobs already waiting in the per-session delivery queue; prevents duplicate enqueues. */
const queued = new Set<string>();
/** Serializes delivery per session so multiple completing jobs cannot race into duplicate newTurns. */
const sessionQueues = new Map<string, Promise<void>>();

const MAX_ATTEMPTS = 3;
const MAX_TRACKED = 500;

const keyOf = (sessionId: string, jobId: string) => `${sessionId}:${jobId}`;

function rememberNotified(key: string): void {
  notified.add(key);
  if (notified.size <= MAX_TRACKED) return;
  const overflow = notified.size - MAX_TRACKED;
  let dropped = 0;
  for (const entry of notified) {
    notified.delete(entry);
    if (++dropped >= overflow) break;
  }
}

function notifyJobFinished(sessionId: string, job: BashJobSummary): void {
  const key = keyOf(sessionId, job.jobId);
  if (notified.has(key)) return;
  rememberNotified(key);
  const store = useSessionStore.getState();
  const summary = store.sessions.find((item) => item.sessionId === sessionId);
  const active = store.current?.sessionId === sessionId ? store.current : undefined;
  const sessionPath = active?.sessionPath ?? summary?.sessionPath ?? "";
  const sessionLabel = summary?.name || summary?.previewText || sessionId;
  void notifySessionAttention({
    kind: "job",
    sessionId,
    sessionPath,
    sessionLabel,
    isBackgroundSession: store.current?.sessionId !== sessionId,
    detailText: job.command,
  });
}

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
  if (handled.has(key) || delivering.has(key)) return;
  delivering.add(key);
  try {
    // A live run must be woken *inside* the run: queueing a follow-up message would surface
    // an editable "queued prompt" card in the composer with the raw XML notice in it.
    // Always ask the backend rather than trusting the local run flag, which can be stale
    // (another window started the run, or this view just reconnected).
    const ack = await api.jobsWake(sessionId, job.jobId).catch(() => "unavailable" as const);
    if (ack === "injected") {
      // Not remembered on purpose: the run could still end before consuming the notice, in
      // which case the backend releases it and the next poll starts a fresh turn instead.
      return;
    }
    if (ack === "already-delivered") {
      // A run already put this completion in front of the model — a second turn would make it
      // answer the same job twice.
      remember(key);
      return;
    }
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
      formatBackgroundJobNotice(job, output, truncated),
      // Always a fresh turn: the live-run case returned above, and the local run flag cannot
      // be trusted. Queueing here would put the raw XML back in the composer as an editable
      // "queued prompt" whenever the flag is stale.
      { newTurn: true }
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

async function enqueueDeliver(sessionId: string, job: BashJobSummary): Promise<void> {
  const key = keyOf(sessionId, job.jobId);
  // Polling re-renders can enqueue the same job several times before the first delivery
  // starts. `delivering` alone cannot catch that because the duplicates sit in the chain.
  if (handled.has(key) || delivering.has(key) || queued.has(key)) return;
  queued.add(key);
  const prev = sessionQueues.get(sessionId) ?? Promise.resolve();
  const next = prev.then(() => deliver(sessionId, job));
  const tracked = next.catch(() => {});
  sessionQueues.set(sessionId, tracked);
  try {
    await next;
  } finally {
    queued.delete(key);
    if (sessionQueues.get(sessionId) === tracked) {
      sessionQueues.delete(sessionId);
    }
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
        if (isBaseline) {
          // Already finished before we started watching: do not replay history.
          remember(key);
          continue;
        }
        if (job.notifyOnComplete !== true) {
          // Opted-out daemons stay silent. Auto-promoted jobs may be upgraded to `true`
          // after their run failed early, so this skip must stay reversible: remembering
          // them here would permanently lose the completion callback.
          continue;
        }
        notifyJobFinished(ownedSessionId, job);
        void enqueueDeliver(ownedSessionId, job);
      }
    }
  }, [bySession]);
}
