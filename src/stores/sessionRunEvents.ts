import type { CompactionProgressInfo, QueuedInput } from "../types/ipc.ts";
import { createEmptyRunState } from "./sessionRunState.ts";
import type { SessionRunState } from "./sessionRunState.ts";

export function startSessionRun(state: SessionRunState, runId: string, now: number): SessionRunState {
  return {
    ...state,
    runId,
    pendingUserQuestion: null,
    computerUse: null,
    isRunning: true,
    runStartedAt: state.runStartedAt ?? now,
    waitingForModel: true,
    lastRunStatus: null,
    retryInfo: null,
    lastError: null,
  };
}

export function finishSessionRun(
  state: SessionRunState,
  runId: string,
  status: NonNullable<SessionRunState["lastRunStatus"]>,
  error: string | null,
): SessionRunState {
  return {
    ...createEmptyRunState(),
    trace: state.trace,
    runId,
    lastRunStatus: status,
    lastError: error,
  };
}

export function startSessionTurn(state: SessionRunState): SessionRunState {
  return { ...state, waitingForModel: true, retryInfo: null };
}

export function startAssistantMessage(
  state: SessionRunState,
  entryId: string,
  now: number,
): SessionRunState {
  return {
    ...state,
    waitingForModel: true,
    retryInfo: null,
    streaming: {
      entryId,
      parts: [],
      startedAt: now,
      thinkingStartedAt: {},
      thinkingDurationMs: {},
      toolArgsBuffers: {},
    },
  };
}

export function startThinkingSegment(
  state: SessionRunState,
  contentIndex: number,
  now: number,
): SessionRunState {
  if (!state.streaming) return state;
  const parts = [...state.streaming.parts];
  if (!parts[contentIndex]) parts[contentIndex] = { type: "thinking", thinking: "" };
  return {
    ...state,
    waitingForModel: false,
    streaming: {
      ...state.streaming,
      parts,
      thinkingStartedAt: {
        ...state.streaming.thinkingStartedAt,
        [contentIndex]: now,
      },
    },
  };
}

export function replaceSessionQueues(
  state: SessionRunState,
  steeringQueue: QueuedInput[],
  followUpQueue: QueuedInput[],
): SessionRunState {
  return { ...state, steeringQueue, followUpQueue };
}

export function retrySessionRun(
  state: SessionRunState,
  attempt: number,
  maxAttempts: number,
  delayMs: number,
): SessionRunState {
  return {
    ...state,
    waitingForModel: true,
    streaming: null,
    retryInfo: {
      attempt,
      maxAttempts,
      seconds: Math.round(delayMs / 1000),
    },
  };
}

export function setSessionCompacting(
  state: SessionRunState,
  isCompacting: boolean,
  reason: "auto" | "manual" = "auto",
): SessionRunState {
  if (!isCompacting) {
    return {
      ...state,
      isCompacting: false,
      compactionStartedAt: null,
      compactionProgress: null,
    };
  }
  const alreadyCompacting = state.isCompacting && state.compactionStartedAt !== null;
  return {
    ...state,
    isCompacting: true,
    compactionStartedAt: alreadyCompacting ? state.compactionStartedAt : Date.now(),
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

export function updateCompactionProgress(
  state: SessionRunState,
  progress: CompactionProgressInfo,
): SessionRunState {
  return {
    ...state,
    isCompacting: true,
    compactionStartedAt: state.compactionStartedAt ?? Date.now(),
    compactionProgress: progress,
  };
}
