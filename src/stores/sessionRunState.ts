import type { TraceRow } from "../lib/runTrace.ts";
import type {
  ComputerUseStatusEvent,
  DisplayEntry,
  QueuedInput,
  RunErrorKind,
} from "../types/ipc.ts";
import {
  createEmptyApprovalState,
  type ApprovalState,
} from "./sessionApprovalState.ts";
import {
  createEmptyStreamingState,
  type StreamingState,
} from "./sessionStreamingState.ts";
import {
  createEmptyCompactionState,
  type CompactionState,
} from "./sessionCompactionState.ts";

export type {
  ApprovalState,
  PendingPlanReview,
  PendingToolApproval,
  PendingUserQuestion,
} from "./sessionApprovalState.ts";
export type {
  LiveInlineBash,
  LiveToolExec,
  StreamingAssistantState,
  StreamingState,
} from "./sessionStreamingState.ts";
export type { CompactionState } from "./sessionCompactionState.ts";

export interface SessionRunState extends ApprovalState, StreamingState, CompactionState {
  trace: TraceRow[];
  runId: string | null;
  isRunning: boolean;
  runStartedAt: number | null;
  lastRunStatus: "completed" | "aborted" | "error" | null;
  retryInfo: { attempt: number; maxAttempts: number; seconds: number } | null;
  compactionNotice: string | null;
  cacheWarning: { kind: string; message: string } | null;
  lastError: string | null;
  lastErrorKind?: RunErrorKind;
  steeringQueue: QueuedInput[];
  followUpQueue: QueuedInput[];
  computerUse: ComputerUseStatusEvent | null;
  pendingEntries: DisplayEntry[];
}

export function createEmptyRunState(): SessionRunState {
  const approval = createEmptyApprovalState();
  const streaming = createEmptyStreamingState();
  const compaction = createEmptyCompactionState();
  return {
    trace: [],
    runId: null,
    isRunning: false,
    runStartedAt: null,
    lastRunStatus: null,
    retryInfo: null,
    compactionNotice: null,
    cacheWarning: null,
    lastError: null,
    steeringQueue: [],
    followUpQueue: [],
    ...streaming,
    ...approval,
    ...compaction,
    computerUse: null,
    pendingEntries: [],
  };
}

export type SessionLiveState = StreamingState;
export type SessionRunStatus = Omit<SessionRunState, keyof SessionLiveState>;

export function projectRunState(sessionId: string | null | undefined, state?: SessionRunStatus) {
  const active = state ?? createEmptyRunState();
  return {
    isRunning: active.isRunning,
    runStartedAt: active.runStartedAt,
    lastRunStatus: active.lastRunStatus,
    runningSessionId: active.isRunning && sessionId ? sessionId : null,
    isCompacting: active.isCompacting,
    compactionStartedAt: active.compactionStartedAt,
    compactionProgress: active.compactionProgress,
    retryInfo: active.retryInfo,
    compactionNotice: active.compactionNotice,
    cacheWarning: active.cacheWarning,
    lastError: active.lastError,
    steeringQueue: active.steeringQueue,
    followUpQueue: active.followUpQueue,
    pendingPlanReview: active.pendingPlanReview,
    pendingToolApproval: active.pendingToolApproval,
    pendingUserQuestion: active.pendingUserQuestion,
  };
}
