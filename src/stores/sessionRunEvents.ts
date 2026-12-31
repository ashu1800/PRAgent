import type { CompactionProgressInfo, QueuedInput } from "../types/ipc.ts";
import { createEmptyRunState } from "./sessionRunState.ts";
import type { SessionRunState } from "./sessionRunState.ts";
import {
  finishCompaction,
  startCompaction,
  updateCompactionProgress as updateCompactionState,
} from "./sessionCompactionState.ts";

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
    lastErrorKind: undefined,
  };
}

export function finishSessionRun(
  state: SessionRunState,
  runId: string,
  status: NonNullable<SessionRunState["lastRunStatus"]>,
  error: string | null,
  errorKind?: SessionRunState["lastErrorKind"],
): SessionRunState {
  return {
    ...createEmptyRunState(),
    trace: state.trace,
    cacheWarning: state.cacheWarning,
    runId,
    lastRunStatus: status,
    lastError: error,
    lastErrorKind: status === "error" ? errorKind : undefined,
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
  return {
    ...state,
    ...(isCompacting ? startCompaction(state, reason) : finishCompaction()),
  };
}

export function updateCompactionProgress(
  state: SessionRunState,
  progress: CompactionProgressInfo,
): SessionRunState {
  return {
    ...state,
    ...updateCompactionState(state, progress),
  };
}
