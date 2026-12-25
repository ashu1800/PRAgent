import type { TraceRow } from "../lib/runTrace.ts";
import type {
  CompactionProgressInfo,
  ComputerUseStatusEvent,
  DisplayEntry,
  QueuedInput,
} from "../types/ipc.ts";
import {
  createEmptyApprovalState,
  type ApprovalState,
} from "./sessionApprovalState.ts";
import {
  createEmptyStreamingState,
  type StreamingState,
} from "./sessionStreamingState.ts";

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

export interface SessionRunState extends ApprovalState, StreamingState {
  trace: TraceRow[];
  runId: string | null;
  isRunning: boolean;
  runStartedAt: number | null;
  lastRunStatus: "completed" | "aborted" | "error" | null;
  isCompacting: boolean;
  compactionStartedAt: number | null;
  compactionProgress: CompactionProgressInfo | null;
  retryInfo: { attempt: number; maxAttempts: number; seconds: number } | null;
  lastError: string | null;
  steeringQueue: QueuedInput[];
  followUpQueue: QueuedInput[];
  computerUse: ComputerUseStatusEvent | null;
  pendingEntries: DisplayEntry[];
}

export function createEmptyRunState(): SessionRunState {
  const approval = createEmptyApprovalState();
  const streaming = createEmptyStreamingState();
  return {
    trace: [],
    runId: null,
    isRunning: false,
    runStartedAt: null,
    lastRunStatus: null,
    isCompacting: false,
    compactionStartedAt: null,
    compactionProgress: null,
    retryInfo: null,
    lastError: null,
    steeringQueue: [],
    followUpQueue: [],
    ...streaming,
    ...approval,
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
    lastError: active.lastError,
    steeringQueue: active.steeringQueue,
    followUpQueue: active.followUpQueue,
    pendingPlanReview: active.pendingPlanReview,
    pendingToolApproval: active.pendingToolApproval,
    pendingUserQuestion: active.pendingUserQuestion,
  };
}
