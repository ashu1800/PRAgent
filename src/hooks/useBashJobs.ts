import { useEffect, useRef } from "react";
import { api } from "@/lib/tauri";
import {
  selectRunningJobs,
  useBashJobsStore,
  type BashJobsSnapshot,
} from "@/stores/useBashJobsStore";
import type { BashJobSummary } from "@/types/ipc";

/** A run can spawn a job at any moment, and live jobs want a second-by-second clock. */
const FAST_POLL_MS = 1000;
/** Nothing can start a job while the session is idle, so a slow refresh is enough. */
const IDLE_POLL_MS = 3000;

interface Poller {
  refs: number;
  timer: number;
  inFlight: boolean;
  /** Consumers that asked for the fast cadence (run active / status pill visible). */
  fast: Set<symbol>;
  /** Whether the last snapshot still had a live job; keeps the fast cadence until it ends. */
  liveJobs: boolean;
  consecutiveErrors: number;
  disposed: boolean;
}

const pollers = new Map<string, Poller>();

function wantsFast(poller: Poller): boolean {
  return poller.liveJobs || poller.fast.size > 0;
}

function schedulePoll(sessionId: string, poller: Poller): void {
  window.clearTimeout(poller.timer);
  poller.timer = window.setTimeout(
    () => void poll(sessionId, poller),
    wantsFast(poller) ? FAST_POLL_MS : IDLE_POLL_MS
  );
}

/**
 * Stops polling and drops the poller, but **keeps the last snapshot**.
 *
 * The final poll of a detached job is the one that reveals its completion, and the
 * completion callback runs from a React effect on the store. Clearing the snapshot here
 * would race that effect and silently swallow the wake-up; the next successful poll
 * overwrites the data anyway, and it is a few KB at most.
 */
function forget(sessionId: string, poller: Poller): void {
  poller.disposed = true;
  window.clearTimeout(poller.timer);
  if (pollers.get(sessionId) === poller) {
    pollers.delete(sessionId);
  }
}

export function disposeBashJobPoller(sessionId: string): void {
  const poller = pollers.get(sessionId);
  if (poller) forget(sessionId, poller);
}

async function poll(sessionId: string, poller: Poller): Promise<void> {
  if (poller.disposed || poller.inFlight) return;
  poller.inFlight = true;
  try {
    const jobs = await api.jobsList(sessionId);
    if (poller.disposed) return;
    poller.consecutiveErrors = 0;
    poller.liveJobs = jobs.some(
      (job) => job.status === "running" || job.status === "stopping"
    );
    const snapshot: BashJobsSnapshot = { jobs, fetchedAt: Date.now() };
    useBashJobsStore.getState().setSnapshot(sessionId, snapshot);
  } catch {
    poller.consecutiveErrors += 1;
    // Allow transient IPC hiccups while watching a detached background job before giving up.
    if (poller.refs === 0 && poller.consecutiveErrors >= 3) {
      poller.liveJobs = false;
    }
  } finally {
    poller.inFlight = false;
    if (poller.disposed) return;
    if (poller.refs === 0 && !poller.liveJobs) {
      // Nobody is watching any more and the last job ended: stop polling and forget it.
      forget(sessionId, poller);
      return;
    }
    schedulePoll(sessionId, poller);
  }
}

function acquire(sessionId: string): Poller {
  const existing = pollers.get(sessionId);
  if (existing) {
    existing.refs += 1;
    return existing;
  }
  const poller: Poller = {
    refs: 1,
    timer: 0,
    inFlight: false,
    fast: new Set(),
    liveJobs: false,
    consecutiveErrors: 0,
    disposed: false,
  };
  pollers.set(sessionId, poller);
  void poll(sessionId, poller);
  return poller;
}

/**
 * Drops a consumer. A poller that still has live jobs keeps running with zero refs, so a
 * job that finishes after the user switched conversations is still observed (that is what
 * drives the completion callback). It disposes itself on the first poll with nothing live.
 */
function release(sessionId: string, poller: Poller, token: symbol): void {
  poller.fast.delete(token);
  poller.refs = Math.max(0, poller.refs - 1);
  if (poller.refs > 0 || poller.liveJobs) return;
  forget(sessionId, poller);
}

export interface LiveBashJobs {
  /** Jobs still running or stopping; finished ones live in the workbench panel. */
  jobs: BashJobSummary[];
  /** When the snapshot was fetched, so callers can interpolate live elapsed time. */
  fetchedAt: number;
}

/**
 * Background shell jobs owned by one session (root session and its subagents).
 *
 * Shares a single poller per session across every consumer, so the panel, the status pill
 * and the completion-callback watcher do not triple-poll. `fast` only changes the cadence
 * (any consumer asking for it wins), never the ownership.
 */
export function useBashJobs(
  sessionId: string | undefined,
  runActive: boolean
): LiveBashJobs | null {
  const tokenRef = useRef<symbol>(Symbol("bash-jobs"));

  useEffect(() => {
    if (!sessionId) return;
    // A fresh session must never inherit the previous conversation's job list.
    const token = tokenRef.current;
    const poller = acquire(sessionId);
    return () => release(sessionId, poller, token);
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    const poller = pollers.get(sessionId);
    if (!poller) return;
    const token = tokenRef.current;
    if (runActive) {
      if (poller.fast.has(token)) return;
      poller.fast.add(token);
    } else {
      if (!poller.fast.delete(token)) return;
    }
    // Re-evaluate the cadence right away: a run starting must not wait out the idle delay.
    schedulePoll(sessionId, poller);
  }, [sessionId, runActive]);

  const snapshot = useBashJobsStore((s) => (sessionId ? s.bySession[sessionId] : undefined));
  if (!snapshot) return null;
  // Read through `selectRunningJobs` so callers never have to re-check statuses.
  return { jobs: selectRunningJobs(snapshot), fetchedAt: snapshot.fetchedAt };
}
