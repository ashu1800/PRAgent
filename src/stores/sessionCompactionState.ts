import type { CompactionProgressInfo } from "../types/ipc.ts";

export interface CompactionState {
  isCompacting: boolean;
  compactionStartedAt: number | null;
  compactionProgress: CompactionProgressInfo | null;
}

export function createEmptyCompactionState(): CompactionState {
  return {
    isCompacting: false,
    compactionStartedAt: null,
    compactionProgress: null,
  };
}

export function startCompaction(
  state: CompactionState,
  reason: "auto" | "manual" = "auto",
  now = Date.now(),
): CompactionState {
  const alreadyCompacting = state.isCompacting && state.compactionStartedAt !== null;
  return {
    isCompacting: true,
    compactionStartedAt: alreadyCompacting ? state.compactionStartedAt : now,
    compactionProgress:
      alreadyCompacting && state.compactionProgress
        ? state.compactionProgress
        : {
            phase: "preparing",
            reason,
            round: 1,
            completedChunks: 0,
            totalChunks: 0,
            receivedChars: 0,
            requestCount: 0,
            splitCount: 0,
          },
  };
}

export function finishCompaction(): CompactionState {
  return createEmptyCompactionState();
}

export function updateCompactionProgress(
  state: CompactionState,
  progress: CompactionProgressInfo,
  now = Date.now(),
): CompactionState {
  if (!state.isCompacting) return state;
  return {
    isCompacting: true,
    compactionStartedAt: state.compactionStartedAt ?? now,
    compactionProgress: progress,
  };
}
