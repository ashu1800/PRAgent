import { create } from "zustand";
import type { BashJobSummary } from "@/types/ipc";

export interface BashJobsSnapshot {
  jobs: BashJobSummary[];
  /** When this list was fetched; running jobs' elapsed can be extrapolated from it. */
  fetchedAt: number;
}

interface BashJobsState {
  bySession: Record<string, BashJobsSnapshot>;
  setSnapshot: (sessionId: string, snapshot: BashJobsSnapshot) => void;
  removeSession: (sessionId: string) => void;
}

/**
 * Shared, per-session background shell job registry.
 *
 * Long commands are promoted out of the tool loop: once a `bash` call is moved to the
 * background the tool turn has ended, so `liveTools` no longer reports it. Only
 * `jobs_list` knows it is still running. Keeping this in a store lets the session panel
 * and the composer status pill read the same snapshot instead of each polling the IPC.
 */
export const useBashJobsStore = create<BashJobsState>((set) => ({
  bySession: {},

  setSnapshot(sessionId, snapshot) {
    set((s) => {
      const prev = s.bySession[sessionId];
      if (prev && snapshot.fetchedAt < prev.fetchedAt) return s;
      return { bySession: { ...s.bySession, [sessionId]: snapshot } };
    });
  },

  removeSession(sessionId) {
    set((s) => {
      if (!(sessionId in s.bySession)) return s;
      const next = { ...s.bySession };
      delete next[sessionId];
      return { bySession: next };
    });
  },
}));

/** Running (or stopping) jobs for one session; `[]` before the first snapshot arrives. */
export function selectRunningJobs(
  snapshot: BashJobsSnapshot | undefined
): BashJobSummary[] {
  if (!snapshot) return [];
  return snapshot.jobs.filter(
    (job) => job.status === "running" || job.status === "stopping"
  );
}
