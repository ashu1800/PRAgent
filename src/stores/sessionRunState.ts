import type { TraceRow } from "../lib/runTrace.ts";
import type {
  AgentStreamEvent,
  AssistantContentPart,
  CompactionProgressInfo,
  ComputerUseStatusEvent,
  DisplayEntry,
  QueuedInput,
  ToolResultContentPart,
  ToolResultDetails,
} from "../types/ipc.ts";

export interface LiveToolExec {
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  status: "streamingArgs" | "running" | "done" | "error";
  output: string;
  startedAt?: number;
  durationMs?: number;
  details?: ToolResultDetails;
  resultContent?: ToolResultContentPart[];
}

export interface LiveInlineBash {
  command: string;
  excludeFromContext: boolean;
  output: string;
  startedAt?: number;
}

export interface PendingPlanReview {
  reviewId: string;
  title?: string;
  plan: string;
}

export type PendingToolApproval = Omit<
  Extract<AgentStreamEvent, { type: "toolApprovalRequested" }>,
  "type"
>;

export type PendingUserQuestion = Omit<
  Extract<AgentStreamEvent, { type: "userQuestionRequested" }>,
  "type"
> & { sessionId: string };

export interface StreamingAssistantState {
  entryId: string;
  parts: AssistantContentPart[];
  startedAt: number;
  firstTokenAt?: number;
  thinkingStartedAt: Record<number, number>;
  thinkingDurationMs: Record<number, number>;
  toolArgsBuffers: Record<number, string>;
}

export interface SessionRunState {
  trace: TraceRow[];
  runId: string | null;
  isRunning: boolean;
  runStartedAt: number | null;
  waitingForModel: boolean;
  lastRunStatus: "completed" | "aborted" | "error" | null;
  isCompacting: boolean;
  compactionStartedAt: number | null;
  compactionProgress: CompactionProgressInfo | null;
  retryInfo: { attempt: number; maxAttempts: number; seconds: number } | null;
  lastError: string | null;
  steeringQueue: QueuedInput[];
  followUpQueue: QueuedInput[];
  streaming: StreamingAssistantState | null;
  liveTools: Record<string, LiveToolExec>;
  liveInlineBash: LiveInlineBash | null;
  pendingPlanReview: PendingPlanReview | null;
  pendingToolApproval: PendingToolApproval | null;
  pendingUserQuestion: PendingUserQuestion | null;
  computerUse: ComputerUseStatusEvent | null;
  pendingEntries: DisplayEntry[];
}

export function createEmptyRunState(): SessionRunState {
  return {
    trace: [],
    runId: null,
    isRunning: false,
    runStartedAt: null,
    waitingForModel: false,
    lastRunStatus: null,
    isCompacting: false,
    compactionStartedAt: null,
    compactionProgress: null,
    retryInfo: null,
    lastError: null,
    steeringQueue: [],
    followUpQueue: [],
    streaming: null,
    liveTools: {},
    liveInlineBash: null,
    pendingPlanReview: null,
    pendingToolApproval: null,
    pendingUserQuestion: null,
    computerUse: null,
    pendingEntries: [],
  };
}

export type SessionLiveState = Pick<SessionRunState, "streaming" | "liveTools" | "liveInlineBash" | "waitingForModel">;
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
