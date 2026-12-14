import { create } from "zustand";
import { api } from "@/lib/tauri";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useBashJobsStore } from "@/stores/useBashJobsStore";
import { disposeBashJobPoller } from "@/hooks/useBashJobs";
import { extractPartialToolArgs, normalizeWorkspacePathKey, stripAttachedFilesXml } from "@/lib/agentHelpers";
import { mergePendingEntries } from "@/lib/chatTurns";
import { applyContextUsage } from "@/lib/contextStats";
import { appendTraceEvent, type TraceRow } from "@/lib/runTrace";
import { notifySessionAttention } from "@/lib/notifications";
import {
  HERO_DRAFT_KEY,
  flushDraftSave,
  loadPersistedDrafts,
  scheduleDraftSave,
  type DraftSnapshot,
} from "@/lib/draftPersistence";
import { goalBlocker, teamBlockers, timelineBlockers, updateTaskAttention, type TaskAttention, type TaskReminderItem, type TaskReminderTarget } from "@/lib/taskReminders";
import type {
  AgentStreamEvent,
  AssistantContentPart,
  DisplayEntry,
  GoalState,
  ImageAttachment,
  QueuedInput,
  SessionLoadedState,
  SessionSummary,
  SessionPurgeState,
  SubagentTreeSnapshot,
  TeamView,
  ThinkingLevel,
  TimelineAnnotationTarget,
  TimelineControlAction,
  TimelinePriority,
  TokenUsage,
  ToolResultContentPart,
  ToolResultDetails,
  UserQuestionReply,
} from "@/types/ipc";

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

export interface PendingToolApproval {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  projectMcpUrl?: string;
}

export type PendingUserQuestion = Omit<Extract<AgentStreamEvent, { type: "userQuestionRequested" }>, "type"> & {
  sessionId: string;
};

type MessageEndEvent = Extract<AgentStreamEvent, { type: "messageEnd" }>;

function buildAssistantEntry(
  ev: MessageEndEvent,
  content: AssistantContentPart[],
  usage: TokenUsage | undefined
): DisplayEntry {
  return {
    kind: "message",
    id: ev.entryId,
    timestamp: new Date().toISOString(),
    message: {
      role: "assistant",
      content,
      api: ev.api,
      provider: ev.provider,
      model: ev.modelId,
      usage,
      stopReason: ev.stopReason,
      timestamp: Date.now(),
    },
  };
}

const MAX_LIVE_OUTPUT_CHARS = 2_000_000;

function appendCapped(existing: string, chunk: string): string {
  if (chunk.length >= MAX_LIVE_OUTPUT_CHARS) {
    return chunk.slice(-MAX_LIVE_OUTPUT_CHARS);
  }
  const next = existing + chunk;
  return next.length > MAX_LIVE_OUTPUT_CHARS
    ? next.slice(next.length - MAX_LIVE_OUTPUT_CHARS)
    : next;
}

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
  pendingEntries: DisplayEntry[];
}

interface DraftState {
  text: string;
  images: ImageAttachment[];
}

function hasUserPrompt(entries: DisplayEntry[] | undefined): boolean {
  return Boolean(
    entries?.some(
      (entry) => entry.kind === "message" && entry.message.role === "user"
    )
  );
}

function createEmptyRunState(): SessionRunState {
  return {
    trace: [],
    runId: null,
    isRunning: false,
    runStartedAt: null,
    waitingForModel: false,
    lastRunStatus: null,
    isCompacting: false,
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
    pendingEntries: [],
  };
}

function projectRunState(sessionId: string | null | undefined, rs?: SessionRunState) {
  const active = rs ?? createEmptyRunState();
  return {
    isRunning: active.isRunning,
    runStartedAt: active.runStartedAt,
    waitingForModel: active.waitingForModel,
    lastRunStatus: active.lastRunStatus,
    runningSessionId: active.isRunning && sessionId ? sessionId : null,
    isCompacting: active.isCompacting,
    retryInfo: active.retryInfo,
    lastError: active.lastError,
    steeringQueue: active.steeringQueue,
    followUpQueue: active.followUpQueue,
    streaming: active.streaming,
    liveTools: active.liveTools,
    liveInlineBash: active.liveInlineBash,
    pendingPlanReview: active.pendingPlanReview,
    pendingToolApproval: active.pendingToolApproval,
    pendingUserQuestion: active.pendingUserQuestion,
  };
}

/**
 * The sidebar hides sessions whose last `sessionList` snapshot has no user message yet
 * (an untouched new session). Sending the first prompt does not refresh that snapshot, so
 * once another session becomes current the still-running session would disappear from its
 * workspace until some later `sessionList` round-trip (e.g. creating another session).
 * Patching the row in place keeps the sidebar truthful without re-reading every session file.
 */
function markSessionStartedInList(
  s: SessionStoreState,
  sessionId: string,
  promptText: string
): Partial<SessionStoreState> {
  const index = s.sessions.findIndex((item) => item.sessionId === sessionId);
  if (index < 0) return {};
  const prev = s.sessions[index];
  const firstPrompt = !prev.hasUserMessage;
  const previewText = firstPrompt
    ? promptText.replace(/\s+/g, " ").trim().slice(0, 120)
    : prev.previewText;
  const next = [...s.sessions];
  next[index] = {
    ...prev,
    hasUserMessage: true,
    updatedAt: new Date().toISOString(),
    previewText: previewText || prev.previewText,
  };
  return { sessions: next };
}

export interface TimelineUiState {
  treeId: string | null;
  tab: "tasks" | "reports";
  detail:
    | { kind: "task"; tree: string; task: string }
    | { kind: "report"; report: string }
    | null;
  collapsed: Record<string, string[]>;
  historyOpen: boolean;
}

const DEFAULT_TIMELINE_UI: TimelineUiState = {
  treeId: null,
  tab: "tasks",
  detail: null,
  collapsed: {},
  historyOpen: false,
};

interface SessionStoreState {
  sessions: SessionSummary[];
  current: SessionLoadedState | null;
  runStates: Record<string, SessionRunState>;
  unreadCounts: Record<string, number>;
  taskAttention: Record<string, TaskAttention>;
  activeRunSessionIds: Record<string, boolean>;
  draftsBySession: Record<string, DraftState>;
  draftAutoSaveFailed: boolean;
  composerDraft: string;
  composerImages: ImageAttachment[];
  isRunning: boolean;
  runStartedAt: number | null;
  waitingForModel: boolean;
  lastRunStatus: "completed" | "aborted" | "error" | null;
  runningSessionId: string | null;
  isCompacting: boolean;
  retryInfo: { attempt: number; maxAttempts: number; seconds: number } | null;
  lastError: string | null;
  steeringQueue: QueuedInput[];
  followUpQueue: QueuedInput[];
  streaming: StreamingAssistantState | null;
  thinkingDurationsByEntryId: Record<string, Record<number, number>>;
  liveTools: Record<string, LiveToolExec>;
  liveInlineBash: LiveInlineBash | null;
  draftPlanMode: boolean;
  draftGoalObjective: string | null;
  pendingPlanReview: PendingPlanReview | null;
  pendingToolApproval: PendingToolApproval | null;
  pendingUserQuestion: PendingUserQuestion | null;
  sessionModifiedFiles: string[];

  setComposerDraft: (text: string) => void;
  setComposerImages: (images: ImageAttachment[]) => void;
  consumeComposerDraft: (sessionId: string | undefined, draft: DraftSnapshot) => (() => void) | undefined;
  loadSessionList: () => Promise<void>;
  createNewSession: (
    cwd: string,
    provider?: string,
    modelId?: string,
    thinkingLevel?: ThinkingLevel,
    worktreeRevision?: string,
  ) => Promise<SessionLoadedState | null>;
  openSession: (sessionPath: string) => Promise<SessionLoadedState | null>;
  deleteSession: (sessionPath: string) => Promise<void>;
  renameSession: (name: string) => Promise<void>;
  setModel: (provider: string, modelId: string) => Promise<void>;
  setThinkingLevel: (level: ThinkingLevel) => Promise<void>;
  setPlanMode: (enabled: boolean) => Promise<boolean>;
  togglePlanMode: () => Promise<boolean>;
  resolvePlanReview: (approved: boolean, feedback?: string) => Promise<void>;
  resolveToolApproval: (approved: boolean, allowForSession?: boolean, feedback?: string) => Promise<void>;
  resolveUserQuestion: (request: PendingUserQuestion, reply: UserQuestionReply) => Promise<void>;
  runGoalAction: (
    action: "set" | "edit" | "pause" | "resume" | "complete" | "clear",
    objective?: string,
    maxGoalRounds?: number
  ) => Promise<GoalState | null>;
  switchBranch: (targetEntryId: string, summarizeAbandoned: boolean, requiredEntryId?: string) => Promise<SessionLoadedState | undefined>;
  forkFrom: (entryId: string, draft?: DraftState, worktreeRevision?: string) => Promise<void>;
  setLabel: (targetId: string, label: string | null) => Promise<void>;
  /** Mirrors a per-session purge change made through the purge panel or `/purge`. */
  setSessionPurge: (sessionId: string, purge: SessionPurgeState) => void;
  sendPrompt: (
    text: string,
    images: ImageAttachment[],
    mode: "normal" | "steer" | "followUp",
    onToolFileChanged?: () => void,
    expandResources?: boolean,
    targetSession?: { sessionId: string; sessionPath: string; cwd: string },
  ) => Promise<void>;
  retryPrompt: (entryId: string, onToolFileChanged?: () => void) => Promise<void>;
  /**
   * Delivers a hidden system notice (e.g. a detached background job finishing) to a session.
   * Runs now if the session is idle, otherwise queues it as a follow-up for the active run.
   */
  deliverBackgroundNotice: (
    sessionId: string,
    sessionPath: string,
    cwd: string,
    text: string,
    options?: { newTurn?: boolean }
  ) => Promise<void>;
  runInlineBash: (command: string, excludeFromContext: boolean) => Promise<void>;
  abortRun: () => Promise<void>;
  sendRecovered: (itemId: string, interrupt?: boolean) => Promise<boolean>;
  discardRecovered: (queueType: "steer" | "followUp", itemId: string) => Promise<boolean>;
  restoreQueued: (queueType: "steer" | "followUp", itemId: string) => Promise<boolean>;
  updateQueued: (queueType: "steer" | "followUp", itemId: string, text: string) => Promise<boolean>;
  compactNow: (customInstructions?: string) => Promise<void>;
  clearError: () => void;
  subagentTrees: Record<string, SubagentTreeSnapshot>;
  subagentInspectorTarget: { rootSessionId: string; childId: string } | null;
  openSubagentInspector: (rootSessionId: string, childId: string) => void;
  closeSubagentInspector: () => void;
  refreshSubagentTree: (sessionId: string) => Promise<SubagentTreeSnapshot | null>;
  interruptSubagent: (rootSessionId: string, childId: string) => Promise<boolean>;
  sendSubagentMessage: (rootSessionId: string, childId: string, message: string) => Promise<string>;
  timelineUi: TimelineUiState;
  setTimelineUi: (patch: Partial<TimelineUiState>) => void;
  openTimelineTask: (treeId: string, taskId?: string) => void;
  controlTimelineTask: (
    action: TimelineControlAction,
    treeId: string,
    taskId?: string
  ) => Promise<void>;
  setTimelinePriority: (
    treeId: string,
    taskId: string,
    priority: TimelinePriority | null
  ) => Promise<void>;
  annotateTimeline: (
    id: string,
    target: TimelineAnnotationTarget,
    text: string
  ) => Promise<{ notified: boolean }>;
  importTimelineTree: (
    callId: string,
    content: string,
    copy: boolean,
    shouldContinue: boolean
  ) => Promise<{ treeId?: string | null; notified: boolean }>;
  importTimelineFromPath: (
    path: string,
    copy: boolean,
    shouldContinue: boolean
  ) => Promise<{ treeId?: string | null; notified: boolean; reused: boolean }>;
  removeTimelineTree: (treeId: string) => Promise<{ notified: boolean }>;
  setTeamEnabled: (enabled: boolean) => Promise<TeamView | null>;
}

let openSessionSeq = 0;

function activateSessionWorkspace(session: SessionLoadedState) {
  const project = session.worktree?.projectCwd ?? session.cwd;
  if (project && useAppStore.getState().lastCwd !== project) {
    useAppStore.getState().pushRecentCwd(project);
  }
  return useWorkspaceStore.getState().setCwd(session.worktreeUnavailable ? "" : session.cwd, project);
}
let sessionListSeq = 0;
let modelConfigSeq = 0;
let optimisticEntrySeq = 0;
let globalRunFinishSeq = 0;
const runFinishSeqBySession = new Map<string, number>();
const deletedSessionIds = new Set<string>();

function updateSessionRun(
  s: SessionStoreState,
  sessionId: string,
  updater: (prev: SessionRunState) => SessionRunState,
  currentUpdater?: (cur: SessionLoadedState) => SessionLoadedState
): Partial<SessionStoreState> {
  const prev = s.runStates[sessionId] ?? createEmptyRunState();
  const nextRs = updater(prev);
  const nextRunStates =
    nextRs === prev ? s.runStates : { ...s.runStates, [sessionId]: nextRs };

  const wasActive = Boolean(s.activeRunSessionIds[sessionId]);
  const isActive = Boolean(nextRs.isRunning);
  let nextActiveIds = s.activeRunSessionIds;
  if (wasActive !== isActive) {
    nextActiveIds = { ...s.activeRunSessionIds };
    if (isActive) {
      nextActiveIds[sessionId] = true;
    } else {
      delete nextActiveIds[sessionId];
    }
  }

  const nextCur =
    currentUpdater && s.current && s.current.sessionId === sessionId
      ? currentUpdater(s.current)
      : s.current;

  const isViewing = nextCur?.sessionId === sessionId;
  return {
    ...(nextRunStates !== s.runStates ? { runStates: nextRunStates } : {}),
    ...(nextActiveIds !== s.activeRunSessionIds ? { activeRunSessionIds: nextActiveIds } : {}),
    ...(currentUpdater && nextCur !== s.current ? { current: nextCur } : {}),
    ...(isViewing && nextRs !== prev ? projectRunState(sessionId, nextRs) : {}),
  };
}

/**
 * Drafts restored from localStorage. Assigned to the store at creation so a prompt
 * typed before the window closed reappears instead of vanishing.
 */
const restored = loadPersistedDrafts();
const restoredDrafts: Record<string, DraftSnapshot> = restored.drafts;
const restoredHeroDraft = restoredDrafts[HERO_DRAFT_KEY];

export const useSessionStore = create<SessionStoreState>((set, get) => ({
  sessions: [],
  current: null,
  runStates: {},
  unreadCounts: {},
  taskAttention: {},
  activeRunSessionIds: {},
  draftsBySession: restoredDrafts,
  draftAutoSaveFailed: false,
  composerDraft: restoredHeroDraft?.text ?? "",
  composerImages: restoredHeroDraft?.images ?? [],
  isRunning: false,
  runStartedAt: null,
  waitingForModel: false,
  lastRunStatus: null,
  runningSessionId: null,
  isCompacting: false,
  retryInfo: null,
  lastError: null,
  steeringQueue: [],
  followUpQueue: [],
  streaming: null,
  thinkingDurationsByEntryId: {},
  liveTools: {},
  liveInlineBash: null,
  draftPlanMode: false,
  draftGoalObjective: null,
  pendingPlanReview: null,
  pendingToolApproval: null,
  pendingUserQuestion: null,
  sessionModifiedFiles: [],
  subagentTrees: {},
  subagentInspectorTarget: null,
  timelineUi: { ...DEFAULT_TIMELINE_UI },

  setTimelineUi(patch) {
    set((s) => ({ timelineUi: { ...s.timelineUi, ...patch } }));
  },

  openTimelineTask(treeId, taskId) {
    set((s) => ({
      timelineUi: {
        ...s.timelineUi,
        treeId,
        tab: "tasks",
        detail: taskId ? { kind: "task", tree: treeId, task: taskId } : null,
      },
    }));
    const app = useAppStore.getState();
    app.setActiveWorkbenchTab("tasks");
    app.setWorkbenchOpen(true);
  },

  async controlTimelineTask(action, treeId, taskId) {
    const cur = get().current;
    if (!cur) throw new Error("No active session");
    const sid = cur.sessionId;
    const targetSession = { sessionId: sid, sessionPath: cur.sessionPath, cwd: cur.cwd };
    const res = await api.timelineControlTask(sid, action, treeId, taskId);
    set((s) =>
      s.current?.sessionId === sid
        ? { current: { ...s.current, timelineView: res.view } }
        : s
    );
    if (res.promptToSend) {
      try {
        await get().sendPrompt(res.promptToSend, [], "normal", undefined, undefined, targetSession);
        if (res.annotationId) {
          const updated = await api.timelineMarkDelivery(sid, res.annotationId, "accepted");
          set((s) =>
            s.current?.sessionId === sid
              ? { current: { ...s.current, timelineView: updated } }
              : s
          );
        }
      } catch (err) {
        if (res.annotationId) {
          await api
            .timelineMarkDelivery(sid, res.annotationId, "unknown")
            .then((updated) =>
              set((s) =>
                s.current?.sessionId === sid
                  ? { current: { ...s.current, timelineView: updated } }
                  : s
              )
            )
            .catch(() => {});
        }
        throw err;
      }
    }
  },

  async setTimelinePriority(treeId, taskId, priority) {
    const cur = get().current;
    if (!cur) throw new Error("No active session");
    const sid = cur.sessionId;
    const view = await api.timelineSetPriority(sid, treeId, taskId, priority);
    set((s) =>
      s.current?.sessionId === sid ? { current: { ...s.current, timelineView: view } } : s
    );
  },

  async annotateTimeline(id, target, text) {
    const cur = get().current;
    if (!cur) throw new Error("No active session");
    const sid = cur.sessionId;
    const targetSession = { sessionId: sid, sessionPath: cur.sessionPath, cwd: cur.cwd };
    const res = await api.timelineAnnotate(sid, id, target, text);
    set((s) =>
      s.current?.sessionId === sid
        ? { current: { ...s.current, timelineView: res.view } }
        : s
    );
    let notified = res.notified;
    if (res.promptToSend) {
      try {
        await get().sendPrompt(res.promptToSend, [], "normal", undefined, undefined, targetSession);
        notified = true;
      } catch {
        notified = false;
      }
    }
    return { notified };
  },

  async importTimelineTree(callId, content, copy, shouldContinue) {
    const cur = get().current;
    if (!cur) throw new Error("No active session");
    const sid = cur.sessionId;
    const targetSession = { sessionId: sid, sessionPath: cur.sessionPath, cwd: cur.cwd };
    const res = await api.timelineImportTree(sid, callId, content, copy, shouldContinue);
    set((s) =>
      s.current?.sessionId === sid
        ? { current: { ...s.current, timelineView: res.view } }
        : s
    );
    let notified = res.notified;
    if (res.promptToSend) {
      try {
        await get().sendPrompt(res.promptToSend, [], "normal", undefined, undefined, targetSession);
        notified = true;
      } catch {
        notified = false;
      }
    }
    return { treeId: res.treeId, notified };
  },

  async importTimelineFromPath(path, copy, shouldContinue) {
    const cur = get().current;
    if (!cur) throw new Error("No active session");
    const sid = cur.sessionId;
    const targetSession = { sessionId: sid, sessionPath: cur.sessionPath, cwd: cur.cwd };
    const res = await api.timelineImportFromPath(sid, path, copy, shouldContinue);
    set((s) =>
      s.current?.sessionId === sid
        ? { current: { ...s.current, timelineView: res.view } }
        : s
    );
    let notified = res.notified;
    if (res.promptToSend) {
      try {
        await get().sendPrompt(res.promptToSend, [], "normal", undefined, undefined, targetSession);
        notified = true;
      } catch {
        notified = false;
      }
    }
    return { treeId: res.treeId, notified, reused: res.reused };
  },

  async removeTimelineTree(treeId) {
    const cur = get().current;
    if (!cur) throw new Error("No active session");
    const sid = cur.sessionId;
    const targetSession = { sessionId: sid, sessionPath: cur.sessionPath, cwd: cur.cwd };
    const res = await api.timelineRemoveTree(sid, treeId);
    set((s) =>
      s.current?.sessionId === sid
        ? {
            current: { ...s.current, timelineView: res.view },
            timelineUi: {
              ...s.timelineUi,
              treeId: s.timelineUi.treeId === treeId ? null : s.timelineUi.treeId,
              detail:
                s.timelineUi.detail?.kind === "task" && s.timelineUi.detail.tree === treeId
                  ? null
                  : s.timelineUi.detail,
            },
          }
        : s
    );
    let notified = res.notified;
    if (res.promptToSend) {
      try {
        await get().sendPrompt(res.promptToSend, [], "normal", undefined, undefined, targetSession);
        notified = true;
      } catch {
        notified = false;
      }
    }
    return { notified };
  },

  openSubagentInspector(rootSessionId, childId) {
    set({ subagentInspectorTarget: { rootSessionId, childId } });
  },

  closeSubagentInspector() {
    set({ subagentInspectorTarget: null });
  },

  async refreshSubagentTree(sessionId) {
    const epoch = bumpSubagentTreeEpoch(sessionId);
    try {
      const snap = await api.subagentListTree(sessionId);
      // A newer refresh or `subagentUpdated` event landed meanwhile: this snapshot is stale.
      if (deletedSessionIds.has(sessionId) || subagentTreeEpoch.get(sessionId) !== epoch) {
        return snap;
      }
      const rootEpoch = subagentTreeEpoch.get(snap.rootSessionId) ?? 0;
      const canWriteRoot =
        snap.rootSessionId === sessionId ||
        (!deletedSessionIds.has(snap.rootSessionId) && rootEpoch <= epoch);
      if (canWriteRoot && snap.rootSessionId !== sessionId) {
        subagentTreeEpoch.set(snap.rootSessionId, epoch);
      }
      set((s) => ({
        subagentTrees: {
          ...s.subagentTrees,
          [sessionId]: snap,
          ...(canWriteRoot ? { [snap.rootSessionId]: snap } : {}),
        },
      }));
      return snap;
    } catch {
      return null;
    }
  },

  async interruptSubagent(rootSessionId, childId) {
    const interrupted = await api.subagentInterrupt(rootSessionId, childId);
    void get().refreshSubagentTree(rootSessionId);
    return interrupted;
  },

  async sendSubagentMessage(rootSessionId, childId, message) {
    const id = await api.subagentSendMessage(rootSessionId, childId, message);
    void get().refreshSubagentTree(rootSessionId);
    return id;
  },

  async setTeamEnabled(enabled) {
    const cur = get().current;
    if (!cur) return null;
    const view = await api.teamSetEnabled(cur.sessionId, enabled);
    set((s) =>
      updateSessionRun(
        s,
        cur.sessionId,
        (rs) => rs,
        (c) => ({ ...c, teamView: view })
      )
    );
    return view;
  },

  setComposerDraft(text) {
    const key = get().current?.sessionId ?? HERO_DRAFT_KEY;
    set((s) => ({
      composerDraft: text,
      draftsBySession: {
        ...s.draftsBySession,
        [key]: { text, images: s.draftsBySession[key]?.images ?? s.composerImages },
      },
    }));
  },

  setComposerImages(images) {
    const key = get().current?.sessionId ?? HERO_DRAFT_KEY;
    set((s) => ({
      composerImages: images,
      draftsBySession: {
        ...s.draftsBySession,
        [key]: { text: s.draftsBySession[key]?.text ?? s.composerDraft, images },
      },
    }));
  },

  // Each edit replaces the draft object, even when the user types and then deletes text.
  // Only roll back if this submission still owns the empty draft.
  consumeComposerDraft(sessionId, draft) {
    const state = get();
    if (
      state.current?.sessionId !== sessionId ||
      state.composerDraft !== draft.text ||
      state.composerImages !== draft.images
    ) return;

    const key = sessionId ?? HERO_DRAFT_KEY;
    const empty: DraftSnapshot = { text: "", images: [] };
    set({
      composerDraft: empty.text,
      composerImages: empty.images,
      draftsBySession: { ...state.draftsBySession, [key]: empty },
    });
    return () => {
      const latest = get();
      if (latest.draftsBySession[key] !== empty) return;
      set({
        draftsBySession: { ...latest.draftsBySession, [key]: draft },
        ...(latest.current?.sessionId === sessionId
          ? { composerDraft: draft.text, composerImages: draft.images }
          : {}),
      });
    };
  },

  // Deliberately unfiltered: the sidebar groups sessions across every workspace, so the
  // backend's per-cwd filter must not be used here.
  async loadSessionList() {
    const seq = ++sessionListSeq;
    try {
      const sessions = await api.sessionList(undefined, 200);
      if (seq === sessionListSeq) set({ sessions });
    } catch {
      // Non-fatal
    }
  },

  async createNewSession(cwd, provider, modelId, thinkingLevel, worktreeRevision) {
    const workspace = useWorkspaceStore.getState();
    const project = cwd === workspace.cwd ? workspace.projectCwd : cwd;
    const reqSeq = ++openSessionSeq;
    const initialPlan = get().draftPlanMode || undefined;
    const initialGoal = get().draftGoalObjective || undefined;
    const heroDraft = get().draftsBySession[HERO_DRAFT_KEY];
    const previous = get().current;
    const appState = useAppStore.getState();
    const targetProvider =
      provider ?? (previous?.activeProvider || appState.lastProvider || undefined);
    const targetModelId =
      modelId ?? (previous?.activeModelId || appState.lastModelId || undefined);
    const targetThinking =
      thinkingLevel ?? previous?.thinkingLevel ?? appState.lastThinkingLevel ?? undefined;
    const previousDraft = previous
      ? get().draftsBySession[previous.sessionId] ?? {
          text: get().composerDraft,
          images: get().composerImages,
        }
      : undefined;
    const pendingDraft =
      previous &&
      !hasUserPrompt(previous.linearEntries) &&
      (previousDraft?.text || previousDraft?.images.length)
        ? previousDraft
        : heroDraft;
    const loaded = await api.sessionCreate(
      project,
      targetProvider,
      targetModelId,
      initialPlan,
      initialGoal,
      undefined,
      targetThinking,
      worktreeRevision,
    );
    if (reqSeq !== openSessionSeq) {
      if (worktreeRevision) void get().loadSessionList();
      return null;
    }
    useAppStore.getState().setLastModelChoice(loaded.activeProvider, loaded.activeModelId, loaded.thinkingLevel);
    const sid = loaded.sessionId;
    set((s) => {
      const nextDrafts = { ...s.draftsBySession };
      const carriedText = pendingDraft?.text ?? "";
      const carriedImgs = pendingDraft?.images ?? [];
      delete nextDrafts[HERO_DRAFT_KEY];
      if (carriedText || carriedImgs.length > 0) {
        nextDrafts[sid] = { text: carriedText, images: carriedImgs };
      }
      const nextUnread = s.unreadCounts[sid] ? { ...s.unreadCounts } : s.unreadCounts;
      if (nextUnread !== s.unreadCounts) delete nextUnread[sid];
      return {
        current: loaded,
        draftsBySession: nextDrafts,
        unreadCounts: nextUnread,
        composerDraft: nextDrafts[sid]?.text ?? "",
        composerImages: nextDrafts[sid]?.images ?? [],
        draftPlanMode: false,
        draftGoalObjective: null,
        sessionModifiedFiles: extractModifiedFiles(loaded.linearEntries),
        timelineUi: { ...DEFAULT_TIMELINE_UI },
        ...projectRunState(sid, s.runStates[sid]),
      };
    });
    void activateSessionWorkspace(loaded);
    await get().loadSessionList();
    return loaded;
  },

  async openSession(sessionPath) {
    const reqSeq = ++openSessionSeq;
    const startFinishSeq = globalRunFinishSeq;
    const requestedPathKey = normalizeWorkspacePathKey(sessionPath);
    // Backend paths may come back canonicalized (Windows verbatim prefix), so compare the
    // unique session file name and, when listed, the session id instead of raw strings.
    const requestedFileName = requestedPathKey.split(/[\\/]/).pop() ?? "";
    const expectedSessionId = get().sessions.find(
      (item) => normalizeWorkspacePathKey(item.sessionPath) === requestedPathKey
    )?.sessionId;
    const isSameConversation = (state: SessionLoadedState): boolean => {
      if (expectedSessionId) return state.sessionId === expectedSessionId;
      return (normalizeWorkspacePathKey(state.sessionPath ?? "").split(/[\\/]/).pop() ?? "") === requestedFileName;
    };
    let loaded: SessionLoadedState;
    try {
      loaded = await api.sessionLoad(sessionPath);
      if (
        reqSeq === openSessionSeq &&
        (runFinishSeqBySession.get(loaded.sessionId) ?? 0) > startFinishSeq
      ) {
        // The background run completed while `sessionLoad` was in flight: re-read from disk so
        // the final turn is never lost between `runFinished` and `openSession`.
        loaded = await api.sessionLoad(sessionPath);
      }
      // Never let a mismatched payload (stale runtime cache / another workspace's session)
      // be installed under this row: re-read from disk once, then refuse the switch.
      if (!isSameConversation(loaded)) {
        loaded = await api.sessionLoad(sessionPath);
      }
      if (!isSameConversation(loaded)) {
        throw new Error("Session load returned a different conversation");
      }
    } catch (err) {
      if (reqSeq === openSessionSeq) {
        useAppStore.getState().clearPendingHistoryPath();
      }
      throw err;
    }
    if (reqSeq !== openSessionSeq) {
      return null;
    }
    const sid = loaded.sessionId;
    deletedSessionIds.delete(sid);
    useAppStore
      .getState()
      .setLastModelChoice(loaded.activeProvider, loaded.activeModelId, loaded.thinkingLevel);
    set((s) => {
      const existingRs = s.runStates[sid];
      const mergedEntries = existingRs?.isRunning
        ? mergePendingEntries(loaded.linearEntries, existingRs.pendingEntries)
        : loaded.linearEntries;
      const mergedLoaded: SessionLoadedState =
        mergedEntries === loaded.linearEntries
          ? loaded
          : { ...loaded, linearEntries: mergedEntries };
      const nextDrafts = { ...s.draftsBySession };
      const previous = s.current;
      if (
        previous &&
        previous.sessionId !== sid &&
        !hasUserPrompt(previous.linearEntries)
      ) {
        const previousDraft = nextDrafts[previous.sessionId] ?? {
          text: s.composerDraft,
          images: s.composerImages,
        };
        if (previousDraft.text || previousDraft.images.length) {
          nextDrafts[HERO_DRAFT_KEY] = previousDraft;
        }
      }
      const draft = nextDrafts[sid];
      const nextUnread = s.unreadCounts[sid] ? { ...s.unreadCounts } : s.unreadCounts;
      if (nextUnread !== s.unreadCounts) delete nextUnread[sid];
      const nextSessions = loaded.name
        ? s.sessions.map((item) =>
            item.sessionId === sid && item.name !== loaded.name
              ? { ...item, name: loaded.name }
              : item
          )
        : s.sessions;
      return {
        current: mergedLoaded,
        sessions: nextSessions,
        draftsBySession: nextDrafts,
        unreadCounts: nextUnread,
        composerDraft: draft?.text ?? "",
        composerImages: draft?.images ?? [],
        sessionModifiedFiles: extractModifiedFiles(mergedLoaded.linearEntries),
        timelineUi: { ...DEFAULT_TIMELINE_UI },
        ...projectRunState(sid, existingRs),
      };
    });
    void activateSessionWorkspace(loaded);
    void get().refreshSubagentTree(sid);
    return loaded;
  },

  async deleteSession(sessionPath) {
    // Resolve the id before the await; the session list is reloaded afterwards.
    const before = get();
    const sid =
      before.sessions.find((s) => s.sessionPath === sessionPath)?.sessionId ??
      (before.current?.sessionPath === sessionPath ? before.current.sessionId : undefined);
    await api.sessionDelete(sessionPath);
    useAppStore.getState().pruneSessionHistory(sessionPath);
    // Read current only after the await: the user may have opened another
    // session meanwhile, and that view must not be cleared.
    const cur = get().current;
    const isCurrent = cur?.sessionPath === sessionPath;
    if (sid) {
      deletedSessionIds.add(sid);
      pendingDeltaBuckets.delete(sid);
      subagentTreeEpoch.delete(sid);
      runFinishSeqBySession.delete(sid);
      disposeBashJobPoller(sid);
      useBashJobsStore.getState().removeSession(sid);
    }
    const hero = get().draftsBySession[HERO_DRAFT_KEY];
    // Thinking durations are keyed by entry id with no session dimension; drop the ones that
    // belong to the session being deleted so the map does not grow for the app's lifetime.
    const removedEntryIds = [
      ...(isCurrent ? (cur?.linearEntries ?? []).map((e) => e.id) : []),
      ...(sid ? (before.runStates[sid]?.pendingEntries ?? []).map((e) => e.id) : []),
    ];
    set((s) => {
      // Clean per-session state whether or not it was the open session.
      const nextRuns = { ...s.runStates };
      const nextUnread = { ...s.unreadCounts };
      const nextAttention = { ...s.taskAttention };
      const nextActive = { ...s.activeRunSessionIds };
      const nextDrafts = { ...s.draftsBySession };
      const nextTrees = { ...s.subagentTrees };
      let nextThinkingDurations = s.thinkingDurationsByEntryId;
      for (const entryId of removedEntryIds) {
        if (nextThinkingDurations[entryId] !== undefined) {
          if (nextThinkingDurations === s.thinkingDurationsByEntryId) {
            nextThinkingDurations = { ...s.thinkingDurationsByEntryId };
          }
          delete nextThinkingDurations[entryId];
        }
      }
      if (sid) {
        delete nextRuns[sid];
        delete nextUnread[sid];
        delete nextAttention[sid];
        delete nextActive[sid];
        delete nextDrafts[sid];
        for (const [treeKey, treeSnap] of Object.entries(nextTrees)) {
          if (treeKey === sid || treeSnap.rootSessionId === sid) {
            delete nextTrees[treeKey];
          }
        }
      }
      return {
        runStates: nextRuns,
        unreadCounts: nextUnread,
        taskAttention: nextAttention,
        activeRunSessionIds: nextActive,
        draftsBySession: nextDrafts,
        subagentTrees: nextTrees,
        ...(nextThinkingDurations !== s.thinkingDurationsByEntryId
          ? { thinkingDurationsByEntryId: nextThinkingDurations }
          : {}),
        ...(isCurrent
          ? {
              current: null,
              composerDraft: hero?.text ?? "",
              composerImages: hero?.images ?? [],
              sessionModifiedFiles: [],
              timelineUi: { ...DEFAULT_TIMELINE_UI },
              subagentInspectorTarget:
                sid && s.subagentInspectorTarget?.rootSessionId === sid
                  ? null
                  : s.subagentInspectorTarget,
              ...projectRunState(null, undefined),
            }
          : {}),
      };
    });
    if (isCurrent && cur?.worktree) {
      void useWorkspaceStore.getState().setCwd(cur.worktree.projectCwd);
    }
    await get().loadSessionList();
  },

  async renameSession(name) {
    const cur = get().current;
    if (!cur) return;
    await api.sessionRename(cur.sessionId, name);
    set((s) =>
      s.current && s.current.sessionId === cur.sessionId
        ? { current: { ...s.current, name } }
        : {}
    );
    await get().loadSessionList();
  },

  async setModel(provider, modelId) {
    const cur = get().current;
    if (!cur) return;
    const seq = ++modelConfigSeq;
    const thinkingLevel = await api.agentSetModel(cur.sessionId, provider, modelId);
    if (seq !== modelConfigSeq || get().current?.sessionId !== cur.sessionId) return;
    useAppStore.getState().setLastModelChoice(provider, modelId, thinkingLevel);
    set((s) =>
      s.current && s.current.sessionId === cur.sessionId
        ? {
            current: {
              ...s.current,
              activeProvider: provider,
              activeModelId: modelId,
              thinkingLevel,
            },
          }
        : {}
    );
  },

  async setThinkingLevel(level) {
    const cur = get().current;
    if (!cur) return;
    const seq = ++modelConfigSeq;
    await api.agentSetThinking(cur.sessionId, level);
    if (seq !== modelConfigSeq || get().current?.sessionId !== cur.sessionId) return;
    useAppStore.getState().setLastModelChoice(cur.activeProvider, cur.activeModelId, level);
    set((s) =>
      s.current && s.current.sessionId === cur.sessionId
        ? { current: { ...s.current, thinkingLevel: level } }
        : {}
    );
  },

  async setPlanMode(enabled) {
    const cur = get().current;
    if (!cur) {
      set({ draftPlanMode: enabled });
      return enabled;
    }
    const next = await api.agentSetPlanMode(cur.sessionId, enabled);
    set((s) =>
      updateSessionRun(
        s,
        cur.sessionId,
        (rs) => (next ? rs : { ...rs, pendingPlanReview: null }),
        (c) => ({ ...c, planMode: next })
      )
    );
    return next;
  },

  async togglePlanMode() {
    const cur = get().current;
    const currentFlag = cur ? cur.planMode : get().draftPlanMode;
    return get().setPlanMode(!currentFlag);
  },

  async resolvePlanReview(approved, feedback) {
    const cur = get().current;
    if (!cur) return;
    const rev = get().runStates[cur.sessionId]?.pendingPlanReview ?? get().pendingPlanReview;
    if (!rev) return;
    try {
      await api.agentResolvePlanReview(cur.sessionId, rev.reviewId, approved, feedback);
      set((s) => updateSessionRun(s, cur.sessionId, (rs) => ({ ...rs, pendingPlanReview: null })));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      set((s) => updateSessionRun(s, cur.sessionId, (rs) => ({ ...rs, lastError: msg })));
      throw e;
    }
  },

  async resolveToolApproval(approved, allowForSession = false, feedback) {
    const cur = get().current;
    if (!cur) return;
    const req = get().runStates[cur.sessionId]?.pendingToolApproval ?? get().pendingToolApproval;
    if (!req) return;
    try {
      await api.agentResolveToolApproval(
        cur.sessionId,
        req.approvalId,
        approved,
        allowForSession,
        feedback
      );
      set((s) =>
        updateSessionRun(s, cur.sessionId, (rs) => ({ ...rs, pendingToolApproval: null }))
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      set((s) => updateSessionRun(s, cur.sessionId, (rs) => ({ ...rs, lastError: msg })));
      throw e;
    }
  },

  async resolveUserQuestion(request, reply) {
    await api.agentResolveUserQuestion(request.sessionId, request.runId, request.requestId, reply);
  },

  async runGoalAction(action, objective, maxGoalRounds) {
    const cur = get().current;
    if (!cur) {
      if (action === "set" && objective?.trim()) {
        set({ draftGoalObjective: objective.trim() });
      } else if (action === "clear") {
        set({ draftGoalObjective: null });
      }
      return null;
    }
    const nextGoal = await api.agentGoalCommand(
      cur.sessionId,
      action,
      objective,
      maxGoalRounds
    );
    set((s) =>
      s.current && s.current.sessionId === cur.sessionId
        ? { current: { ...s.current, goalState: nextGoal } }
        : {}
    );
    return nextGoal;
  },

  async switchBranch(targetEntryId, summarizeAbandoned, requiredEntryId) {
    const cur = get().current;
    if (!cur) return;
    const reqSeq = ++openSessionSeq;
    const loaded = await api.sessionSwitchBranch(
      cur.sessionId,
      targetEntryId,
      summarizeAbandoned,
      requiredEntryId,
    );
    // Summarizing can take seconds; drop the result if the user moved on.
    if (reqSeq !== openSessionSeq) return;
    set((s) => ({
      current: loaded,
      sessionModifiedFiles: extractModifiedFiles(loaded.linearEntries),
      ...updateSessionRun(s, cur.sessionId, () => createEmptyRunState()),
    }));
    void activateSessionWorkspace(loaded);
    return loaded;
  },

  async forkFrom(entryId, draft, worktreeRevision) {
    const cur = get().current;
    if (!cur) return;
    const reqSeq = ++openSessionSeq;
    const loaded = await api.sessionFork(cur.sessionId, entryId, draft ? true : undefined, worktreeRevision);
    if (reqSeq === openSessionSeq) {
      set((s) => ({
        current: loaded,
        sessionModifiedFiles: extractModifiedFiles(loaded.linearEntries),
        composerDraft: draft?.text ?? "",
        composerImages: draft?.images ?? [],
        draftsBySession: draft ? { ...s.draftsBySession, [loaded.sessionId]: draft } : s.draftsBySession,
        timelineUi: { ...DEFAULT_TIMELINE_UI },
        ...projectRunState(loaded.sessionId, s.runStates[loaded.sessionId]),
      }));
      void activateSessionWorkspace(loaded);
    }
    await get().loadSessionList();
  },

  setSessionPurge(sessionId, purge) {
    set((s) =>
      s.current && s.current.sessionId === sessionId
        ? { current: { ...s.current, purge } }
        : {}
    );
  },

  async setLabel(targetId, label) {
    const cur = get().current;
    if (!cur) return;
    const reqSeq = openSessionSeq;
    await api.sessionSetLabel(cur.sessionId, targetId, label);
    if (reqSeq !== openSessionSeq || get().current?.sessionId !== cur.sessionId) return;
    const reloaded = await api.sessionLoad(cur.sessionPath);
    // A concurrent switchBranch/fork bumped the sequence and installed a newer view; keep that.
    if (reqSeq !== openSessionSeq) return;
    set((s) =>
      s.current && s.current.sessionId === cur.sessionId ? { current: reloaded } : {}
    );
  },

  async sendPrompt(text, images, mode, onToolFileChanged, expandResources, targetSession) {
    const resolved = targetSession ?? get().current;
    if (!resolved) return;

    const originSessionId = resolved.sessionId;
    const originSessionPath = resolved.sessionPath;
    const originCwd = resolved.cwd;
    deletedSessionIds.delete(originSessionId);
    const isOriginActive = Boolean(get().runStates[originSessionId]?.isRunning);
    const effectiveMode = isOriginActive ? (mode === "normal" ? "steer" : mode) : "normal";

    const optimisticEntry: DisplayEntry | null =
      effectiveMode === "normal"
        ? {
            kind: "message",
            id: `pending-${Date.now()}-${++optimisticEntrySeq}`,
            timestamp: new Date().toISOString(),
            message: {
              role: "user",
              content: [
                { type: "text", text },
                ...images.map((im) => ({
                  type: "image" as const,
                  data: im.data,
                  mimeType: im.mimeType,
                })),
              ],
              timestamp: Date.now(),
            },
          }
        : null;

    if (effectiveMode === "normal" && optimisticEntry) {
      set((s) => ({
        ...updateSessionRun(
          s,
          originSessionId,
          (rs) =>
            rs.isRunning
              ? {
                  ...rs,
                  pendingEntries: [...rs.pendingEntries, optimisticEntry],
                }
              : {
                  ...rs,
                  isRunning: true,
                  runStartedAt: Date.now(),
                  waitingForModel: true,
                  lastRunStatus: null,
                  lastError: null,
                  retryInfo: null,
                  liveTools: {},
                  pendingEntries: [...rs.pendingEntries, optimisticEntry],
                },
          (c) => ({
            ...c,
            linearEntries: [...c.linearEntries, optimisticEntry],
          })
        ),
        ...markSessionStartedInList(s, originSessionId, text),
      }));
    }

    // A session missing from the cached list (e.g. created in another window) cannot be
    // patched in place; fall back to a real refresh so it appears under its workspace.
    if (!get().sessions.some((item) => item.sessionId === originSessionId)) {
      void get().loadSessionList().catch(() => {});
    }

    try {
      const promptRes = await api.agentPrompt(originSessionId, text, images, effectiveMode, (ev) => {
        handleStreamEvent(
          ev,
          originSessionId,
          originSessionPath,
          originCwd,
          get,
          set,
          onToolFileChanged
        );
      }, expandResources);
      if (effectiveMode === "normal" && promptRes?.queued && optimisticEntry) {
        set((s) =>
          updateSessionRun(
            s,
            originSessionId,
            (rs) => ({
              ...rs,
              waitingForModel: false,
              pendingEntries: rs.pendingEntries.filter((x) => x.id !== optimisticEntry.id),
            }),
            (c) => ({
              ...c,
              linearEntries: c.linearEntries.filter((x) => x.id !== optimisticEntry.id),
            })
          )
        );
      }
    } catch (e) {
      pendingDeltaBuckets.delete(originSessionId);
      if (deletedSessionIds.has(originSessionId)) {
        throw e;
      }
      const msg = e instanceof Error ? e.message : String(e);
      if (effectiveMode === "normal") {
        set((s) =>
          updateSessionRun(
            s,
            originSessionId,
            (rs) => ({
              ...rs,
              isRunning: false,
              isCompacting: false,
              runStartedAt: null,
              waitingForModel: false,
              lastRunStatus: "error",
              streaming: null,
              liveTools: {},
              pendingPlanReview: null,
              pendingToolApproval: null,
              pendingUserQuestion: null,
              lastError: msg,
              pendingEntries: rs.pendingEntries.filter((x) => x.id !== optimisticEntry?.id),
            }),
            (c) => ({
              ...c,
              linearEntries: c.linearEntries.filter((x) => x.id !== optimisticEntry?.id),
            })
          )
        );
      } else {
        set((s) => updateSessionRun(s, originSessionId, (rs) => ({ ...rs, lastError: msg })));
      }
      throw e;
    }
  },

  async deliverBackgroundNotice(sessionId, sessionPath, cwd, text, options) {
    if (deletedSessionIds.has(sessionId)) return;
    // `newTurn` forces a normal prompt instead of a queued follow-up. Background-job notices
    // pass it once the backend has confirmed no live run wants them: the local flag can be
    // stale, and a follow-up would leave the raw notice sitting in the composer as an
    // editable "queued prompt".
    const active =
      !options?.newTurn && Boolean(get().runStates[sessionId]?.isRunning);
    // A running session gets the notice as a follow-up so the model sees it right after
    // the current turn; an idle session starts a fresh turn from the notice.
    const mode: "normal" | "followUp" = active ? "followUp" : "normal";
    const turnToken = active
      ? null
      : Math.max(Date.now(), (get().runStates[sessionId]?.runStartedAt ?? 0) + 1);
    if (!active && turnToken !== null) {
      set((s) =>
        updateSessionRun(s, sessionId, (rs) => ({
          ...rs,
          isRunning: true,
          runStartedAt: turnToken,
          waitingForModel: true,
          lastRunStatus: null,
          lastError: null,
          retryInfo: null,
        }))
      );
    }
    try {
      const promptRes = await api.agentPrompt(sessionId, text, [], mode, (ev) => {
        handleStreamEvent(ev, sessionId, sessionPath, cwd, get, set, () => {
          // The job may have written files; refresh the tree/diff when it belongs to the
          // workspace currently on screen.
          const ws = useWorkspaceStore.getState();
          if (normalizeWorkspacePathKey(cwd) !== normalizeWorkspacePathKey(ws.cwd)) return;
          ws.refreshTree().catch(() => {});
          ws.refreshGitDiff().catch(() => {});
        });
      });
      if (!active && promptRes?.queued && !deletedSessionIds.has(sessionId)) {
        const curRs = get().runStates[sessionId];
        if (curRs?.runStartedAt === turnToken) {
          set((s) =>
            updateSessionRun(s, sessionId, (rs) => ({
              ...rs,
              waitingForModel: false,
            }))
          );
        }
      }
    } catch (error) {
      if (!active && !deletedSessionIds.has(sessionId)) {
        const curRs = get().runStates[sessionId];
        if (curRs?.runStartedAt === turnToken) {
          set((s) =>
            updateSessionRun(s, sessionId, (rs) => ({
              ...rs,
              isRunning: false,
              waitingForModel: false,
              runStartedAt: null,
              lastRunStatus: "error",
              lastError: error instanceof Error ? error.message : String(error),
            }))
          );
        }
      }
      throw error;
    }
  },

  /**
   * Retries the failed run that followed `entryId` by reusing the persisted user
   * message. Unlike `sendPrompt`, it never appends a second copy of the prompt.
   */
  async retryPrompt(entryId, onToolFileChanged) {
    const cur = get().current;
    if (!cur) return;
    if (get().runStates[cur.sessionId]?.isRunning) return;

    const originSessionId = cur.sessionId;
    const originSessionPath = cur.sessionPath;
    const originCwd = cur.cwd;

    set((s) =>
      updateSessionRun(
        s,
        originSessionId,
        (rs) => ({
          ...rs,
          isRunning: true,
          runStartedAt: Date.now(),
          waitingForModel: true,
          lastRunStatus: null,
          lastError: null,
          retryInfo: null,
          liveTools: {},
        })
      )
    );

    try {
      await api.agentRetry(originSessionId, entryId, (ev) => {
        handleStreamEvent(
          ev,
          originSessionId,
          originSessionPath,
          originCwd,
          get,
          set,
          onToolFileChanged
        );
      });
    } catch (e) {
      pendingDeltaBuckets.delete(originSessionId);
      if (deletedSessionIds.has(originSessionId)) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      set((s) =>
        updateSessionRun(
          s,
          originSessionId,
          (rs) => ({
            ...rs,
            isRunning: false,
            isCompacting: false,
            runStartedAt: null,
            waitingForModel: false,
            lastRunStatus: "error",
            streaming: null,
            liveTools: {},
            pendingPlanReview: null,
            pendingToolApproval: null,
            pendingUserQuestion: null,
            lastError: msg,
          })
        )
      );
      throw e;
    }
  },

  async runInlineBash(command, excludeFromContext) {
    const cur = get().current;
    if (!cur) return;
    if (get().runStates[cur.sessionId]?.isRunning) return;

    const originSessionId = cur.sessionId;
    set((s) =>
      updateSessionRun(s, originSessionId, (rs) => ({
        ...rs,
        isRunning: true,
        lastError: null,
        liveInlineBash: { command, excludeFromContext, output: "", startedAt: Date.now() },
      }))
    );

    try {
      const entry = await api.agentRunInlineBash(
        originSessionId,
        command,
        excludeFromContext,
        (ev) => {
          if (ev.type === "inlineBashDelta") {
            enqueueInlineBashDelta(originSessionId, set, ev.delta);
          }
        }
      );
      flushSessionDeltas(originSessionId);
      set((s) =>
        updateSessionRun(
          s,
          originSessionId,
          (rs) => ({
            ...rs,
            isRunning: false,
            liveInlineBash: null,
            pendingEntries: [...rs.pendingEntries, entry],
          }),
          (c) => ({
            ...c,
            activeLeafId: entry.id,
            linearEntries: [...c.linearEntries, entry],
          })
        )
      );
      const ws = useWorkspaceStore.getState();
      if (normalizeWorkspacePathKey(cur.cwd) === normalizeWorkspacePathKey(ws.cwd)) {
        ws.refreshTree().catch(() => {});
        ws.refreshGitDiff().catch(() => {});
      }
    } catch (e) {
      pendingDeltaBuckets.delete(originSessionId);
      if (deletedSessionIds.has(originSessionId)) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => ({
          ...rs,
          isRunning: false,
          liveInlineBash: null,
          lastError: msg,
        }))
      );
      throw e;
    }
  },

  async abortRun() {
    const cur = get().current;
    if (!cur) return;
    await api.agentAbort(cur.sessionId);
  },

  async sendRecovered(itemId, interrupt = false) {
    const cur = get().current;
    if (!cur || cur.worktreeUnavailable) return false;
    const originSessionId = cur.sessionId;
    const run = get().runStates[originSessionId];
    if (interrupt) {
      if (!run?.isRunning || !run.runId) return false;
      const runId = run.runId;
      await api.agentAbort(originSessionId, { runId, itemId });
      // 必须等旧运行自己的完成事件，不能让它清空新运行的界面状态。
      const stopped = await new Promise<boolean>((resolve) => {
        const finish = (ready: boolean) => {
          window.clearTimeout(timer);
          unsubscribe();
          resolve(ready);
        };
        const check = () => {
          const currentRun = get().runStates[originSessionId];
          if (currentRun?.runId !== runId) finish(false);
          else if (!currentRun.isRunning) finish(currentRun.lastRunStatus !== null);
        };
        const unsubscribe = useSessionStore.subscribe(check);
        const timer = window.setTimeout(() => finish(false), 30_000);
        check();
      });
      if (!stopped || deletedSessionIds.has(originSessionId) || get().runStates[originSessionId]?.isRunning) {
        throw new Error("The interrupted run did not settle before sending the queued message");
      }
    } else if (run?.isRunning || !cur.recoveredInputs?.some((item) => item.id === itemId)) {
      return false;
    }
    set((s) => updateSessionRun(s, originSessionId, (rs) => ({
      ...rs,
      isRunning: true,
      runStartedAt: Date.now(),
      waitingForModel: true,
      lastError: null,
      lastRunStatus: null,
    })));
    try {
      await api.agentSendRecovered(originSessionId, itemId, (event) => {
        handleStreamEvent(event, originSessionId, cur.sessionPath, cur.cwd, get, set);
      });
      set((s) => updateSessionRun(s, originSessionId, (rs) => rs, (current) => ({
        ...current,
        recoveredInputs: current.recoveredInputs?.filter((item) => item.id !== itemId),
      })));
      return true;
    } catch (error) {
      pendingDeltaBuckets.delete(originSessionId);
      if (deletedSessionIds.has(originSessionId)) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      set((s) => updateSessionRun(s, originSessionId, (rs) => ({
        ...rs,
        isRunning: false,
        isCompacting: false,
        waitingForModel: false,
        runStartedAt: null,
        lastRunStatus: "error",
        streaming: null,
        liveTools: {},
        pendingPlanReview: null,
        pendingToolApproval: null,
        pendingUserQuestion: null,
        lastError: msg,
      })));
      throw error;
    }
  },

  async discardRecovered(queueType, itemId) {
    const sessionId = get().current?.sessionId;
    if (!sessionId) return false;
    const removed = await api.agentRemoveQueued(sessionId, queueType, itemId);
    if (!removed) return false;
    set((s) => updateSessionRun(s, sessionId, (rs) => rs, (cur) => ({
      ...cur,
      recoveredInputs: cur.recoveredInputs?.filter((item) => item.id !== itemId),
    })));
    return true;
  },

  async restoreQueued(queueType, itemId) {
    const sessionId = get().current?.sessionId;
    if (!sessionId) return false;
    const removed = await api.agentRemoveQueued(sessionId, queueType, itemId);
    if (!removed) return false;

    const restoredText = stripAttachedFilesXml(removed.text);
    set((s) => {
      const active = s.current?.sessionId === sessionId;
      const draft = active
        ? { text: s.composerDraft, images: s.composerImages }
        : s.draftsBySession[sessionId] ?? { text: "", images: [] };
      const text = restoredText ? (draft.text ? `${draft.text}\n${restoredText}` : restoredText) : draft.text;
      const images = [...draft.images, ...removed.images];
      return {
        ...updateSessionRun(s, sessionId, (rs) => ({
          ...rs,
          steeringQueue: queueType === "steer" ? rs.steeringQueue.filter((x) => x.id !== itemId) : rs.steeringQueue,
          followUpQueue: queueType === "followUp" ? rs.followUpQueue.filter((x) => x.id !== itemId) : rs.followUpQueue,
        }), (cur) => ({ ...cur, recoveredInputs: cur.recoveredInputs?.filter((item) => item.id !== itemId) })),
        draftsBySession: { ...s.draftsBySession, [sessionId]: { text, images } },
        ...(active ? { composerDraft: text, composerImages: images } : {}),
      };
    });
    return true;
  },

  async updateQueued(queueType, itemId, text) {
    const sessionId = get().current?.sessionId;
    if (!sessionId) return false;
    const updated = await api.agentUpdateQueued(sessionId, queueType, itemId, text);
    if (!updated) return false;
    set((s) => updateSessionRun(s, sessionId, (rs) => rs, (cur) => ({
      ...cur,
      recoveredInputs: cur.recoveredInputs?.map((item) => item.id === itemId ? updated : item),
    })));
    return true;
  },

  async compactNow(customInstructions) {
    const cur = get().current;
    const curRs = cur ? get().runStates[cur.sessionId] : undefined;
    if (!cur || curRs?.isRunning || curRs?.isCompacting) return;
    const originSessionId = cur.sessionId;
    const originSessionPath = cur.sessionPath;
    set((s) =>
      updateSessionRun(s, originSessionId, (rs) => ({
        ...rs,
        isCompacting: true,
        lastError: null,
      }))
    );
    try {
      await api.sessionCompact(originSessionId, customInstructions, (ev) => {
        if (ev.type === "compactionEnd" && !deletedSessionIds.has(originSessionId)) {
          set((s) =>
            updateSessionRun(s, originSessionId, (rs) => ({ ...rs, isCompacting: false }))
          );
        }
      });
      if (deletedSessionIds.has(originSessionId)) {
        return;
      }
      if (get().current?.sessionId !== originSessionId) {
        set((s) => updateSessionRun(s, originSessionId, (rs) => ({ ...rs, isCompacting: false })));
        return;
      }
      const reloadSeq = openSessionSeq;
      const reloaded = await api.sessionLoad(originSessionPath);
      if (deletedSessionIds.has(originSessionId)) return;
      const stillActive = reloadSeq === openSessionSeq && get().current?.sessionId === originSessionId;
      set((s) => ({
        ...(stillActive
          ? {
              current: reloaded,
              sessionModifiedFiles: extractModifiedFiles(reloaded.linearEntries),
            }
          : {}),
        ...updateSessionRun(s, originSessionId, (rs) => ({ ...rs, isCompacting: false })),
      }));
    } catch (e) {
      if (deletedSessionIds.has(originSessionId)) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => ({
          ...rs,
          isCompacting: false,
          lastError: msg,
        }))
      );
      throw e;
    }
  },

  clearError() {
    const cur = get().current;
    if (!cur) {
      set({ lastError: null });
      return;
    }
    set((s) => ({
      ...updateSessionRun(s, cur.sessionId, (rs) => ({ ...rs, lastError: null })),
      taskAttention: updateTaskAttention(s.taskAttention, cur.sessionId, cur.sessionPath, ["failure"], []),
    }));
  },
}));

const CURRENT_TASK_KINDS: TaskReminderTarget["kind"][] = ["timeline", "team", "goal"];
const RUN_ATTENTION_KINDS: TaskReminderTarget["kind"][] = ["approval", "plan", "question", "failure"];

useSessionStore.subscribe((state, previous) => {
  const current = state.current;
  if (!current || (current.sessionId === previous.current?.sessionId
    && current.timelineView === previous.current.timelineView
    && current.teamView === previous.current.teamView
    && current.goalState === previous.current.goalState)) return;
  const next = updateTaskAttention(state.taskAttention, current.sessionId, current.sessionPath, CURRENT_TASK_KINDS, [
    ...timelineBlockers(current.timelineView), ...teamBlockers(current.teamView), ...goalBlocker(current.goalState),
  ]);
  if (next !== state.taskAttention) useSessionStore.setState({ taskAttention: next });
});

// --- Draft persistence -------------------------------------------------------
// `draftsBySession` is the single source of truth for unsent text; mirror it to
// localStorage so closing the window (or a crash) no longer discards a long prompt.
// Restored drafts keep their persisted edit time so the maxDrafts cut in the
// persistence layer orders them the same way after a restart.
const draftUpdatedAt: Record<string, number> = {};
for (const key of Object.keys(restoredDrafts)) {
  draftUpdatedAt[key] = restored.updatedAt[key] ?? Date.now();
}

useSessionStore.subscribe((state, previous) => {
  if (state.draftsBySession === previous.draftsBySession) return;
  const now = Date.now();
  for (const key of Object.keys(state.draftsBySession)) {
    const next = state.draftsBySession[key];
    const prev = previous.draftsBySession[key];
    if (!prev || prev.text !== next.text || prev.images !== next.images) {
      draftUpdatedAt[key] = now;
    }
  }
  for (const key of Object.keys(previous.draftsBySession)) {
    if (!(key in state.draftsBySession)) delete draftUpdatedAt[key];
  }
  scheduleDraftSave(state.draftsBySession, draftUpdatedAt, (success) => {
    if (useSessionStore.getState().draftAutoSaveFailed !== !success) {
      useSessionStore.setState({ draftAutoSaveFailed: !success });
    }
  });
});

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", flushDraftSave);
  window.addEventListener("pagehide", flushDraftSave);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushDraftSave();
  });
}

type StoreSetter = (
  partial: Partial<SessionStoreState> | ((s: SessionStoreState) => Partial<SessionStoreState>)
) => void;

interface PendingDeltaBucket {
  set: StoreSetter;
  text: Map<number, string>;
  thinking: Map<number, string>;
  toolArgs: Map<number, string>;
  toolOutput: Map<string, string>;
  inlineBashOutput: string;
  firstTokenAt: number;
}

const pendingDeltaBuckets = new Map<string, PendingDeltaBucket>();
let pendingDeltaRaf: number | null = null;

function finalizeOpenThinking(
  streaming: StreamingAssistantState,
  now: number
): Record<number, number> {
  let nextDurations = streaming.thinkingDurationMs;
  for (const [rawIdx, started] of Object.entries(streaming.thinkingStartedAt)) {
    const idx = Number(rawIdx);
    if (nextDurations[idx] === undefined) {
      if (nextDurations === streaming.thinkingDurationMs) {
        nextDurations = { ...streaming.thinkingDurationMs };
      }
      nextDurations[idx] = Math.max(0, now - started);
    }
  }
  return nextDurations;
}

function flushSessionDeltas(sessionId?: string) {
  const keys = sessionId ? [sessionId] : Array.from(pendingDeltaBuckets.keys());
  for (const sid of keys) {
    const bucket = pendingDeltaBuckets.get(sid);
    if (!bucket) continue;
    pendingDeltaBuckets.delete(sid);
    if (
      bucket.text.size === 0 &&
      bucket.thinking.size === 0 &&
      bucket.toolArgs.size === 0 &&
      bucket.toolOutput.size === 0 &&
      bucket.inlineBashOutput.length === 0
    ) {
      continue;
    }
    bucket.set((s) =>
      updateSessionRun(s, sid, (rs) => {
        let nextStreaming = rs.streaming;
        let nextLiveTools = rs.liveTools;
        const hasStreamDeltas =
          bucket.text.size > 0 || bucket.thinking.size > 0 || bucket.toolArgs.size > 0;
        if (hasStreamDeltas && rs.streaming) {
          const now = Date.now();
          const parts = [...rs.streaming.parts];
          let nextThinkingStartedAt = rs.streaming.thinkingStartedAt;
          let hasNonEmptyTextDelta = false;
          for (const [idx, delta] of bucket.text) {
            if (delta.length > 0) hasNonEmptyTextDelta = true;
            const existing = parts[idx];
            if (existing && existing.type === "text") {
              parts[idx] = { type: "text", text: existing.text + delta };
            } else {
              parts[idx] = { type: "text", text: delta };
            }
          }
          for (const [idx, delta] of bucket.thinking) {
            if (nextThinkingStartedAt[idx] === undefined) {
              if (nextThinkingStartedAt === rs.streaming.thinkingStartedAt) {
                nextThinkingStartedAt = { ...rs.streaming.thinkingStartedAt };
              }
              nextThinkingStartedAt[idx] = bucket.firstTokenAt || now;
            }
            const existing = parts[idx];
            if (existing && existing.type === "thinking") {
              parts[idx] = { ...existing, thinking: existing.thinking + delta };
            } else {
              parts[idx] = { type: "thinking", thinking: delta };
            }
          }
          let toolArgsBuffers = rs.streaming.toolArgsBuffers;
          if (bucket.toolArgs.size > 0) {
            toolArgsBuffers = { ...toolArgsBuffers };
            for (const [idx, chunk] of bucket.toolArgs) {
              const nextBuf = (toolArgsBuffers[idx] || "") + chunk;
              toolArgsBuffers[idx] = nextBuf;
              const part = parts[idx];
              if (part && part.type === "toolCall") {
                const partial = extractPartialToolArgs(nextBuf);
                const partialKeys = Object.keys(partial);
                if (partialKeys.length > 0) {
                  let changed = false;
                  for (const k of partialKeys) {
                    if (part.arguments[k] !== partial[k]) {
                      changed = true;
                      break;
                    }
                  }
                  if (changed) {
                    const mergedArgs = { ...part.arguments, ...partial };
                    parts[idx] = { ...part, arguments: mergedArgs };
                    const existingTool = nextLiveTools[part.id];
                    if (existingTool) {
                      if (nextLiveTools === rs.liveTools) {
                        nextLiveTools = { ...rs.liveTools };
                      }
                      nextLiveTools[part.id] = {
                        ...existingTool,
                        arguments: mergedArgs,
                      };
                    }
                  }
                }
              }
            }
          }
          const baseStreaming: StreamingAssistantState = {
            ...rs.streaming,
            parts,
            thinkingStartedAt: nextThinkingStartedAt,
            firstTokenAt: rs.streaming.firstTokenAt ?? bucket.firstTokenAt,
            toolArgsBuffers,
          };
          const thinkingDurationMs = hasNonEmptyTextDelta
            ? finalizeOpenThinking(baseStreaming, now)
            : baseStreaming.thinkingDurationMs;
          nextStreaming = {
            ...baseStreaming,
            thinkingDurationMs,
          };
        }

        if (bucket.toolOutput.size > 0) {
          for (const [toolCallId, chunk] of bucket.toolOutput) {
            const existing = nextLiveTools[toolCallId];
            if (!existing) continue;
            if (nextLiveTools === rs.liveTools) {
              nextLiveTools = { ...rs.liveTools };
            }
            nextLiveTools[toolCallId] = {
              ...existing,
              output: appendCapped(existing.output, chunk),
            };
          }
        }

        let nextInlineBash = rs.liveInlineBash;
        if (bucket.inlineBashOutput.length > 0 && rs.liveInlineBash) {
          nextInlineBash = {
            ...rs.liveInlineBash,
            output: appendCapped(rs.liveInlineBash.output, bucket.inlineBashOutput),
          };
        }

        if (
          nextStreaming === rs.streaming &&
          nextLiveTools === rs.liveTools &&
          nextInlineBash === rs.liveInlineBash
        ) {
          return rs;
        }

        return {
          ...rs,
          waitingForModel: hasStreamDeltas ? false : rs.waitingForModel,
          streaming: nextStreaming,
          liveTools: nextLiveTools,
          liveInlineBash: nextInlineBash,
        };
      })
    );
  }
}

function getOrCreateDeltaBucket(sessionId: string, set: StoreSetter): PendingDeltaBucket {
  let bucket = pendingDeltaBuckets.get(sessionId);
  if (!bucket) {
    bucket = {
      set,
      text: new Map(),
      thinking: new Map(),
      toolArgs: new Map(),
      toolOutput: new Map(),
      inlineBashOutput: "",
      firstTokenAt: Date.now(),
    };
    pendingDeltaBuckets.set(sessionId, bucket);
  } else {
    bucket.set = set;
  }
  return bucket;
}

function scheduleDeltaFlush(sessionId: string) {
  if (typeof requestAnimationFrame !== "function") {
    flushSessionDeltas(sessionId);
    return;
  }
  if (pendingDeltaRaf === null) {
    pendingDeltaRaf = requestAnimationFrame(() => {
      pendingDeltaRaf = null;
      flushSessionDeltas();
    });
  }
}

function enqueueStreamDelta(
  sessionId: string,
  set: StoreSetter,
  kind: "text" | "thinking" | "toolArgs",
  contentIndex: number,
  chunk: string
) {
  const bucket = getOrCreateDeltaBucket(sessionId, set);
  const targetMap = bucket[kind];
  targetMap.set(contentIndex, (targetMap.get(contentIndex) || "") + chunk);
  scheduleDeltaFlush(sessionId);
}

function enqueueToolOutputDelta(
  sessionId: string,
  set: StoreSetter,
  toolCallId: string,
  chunk: string
) {
  const bucket = getOrCreateDeltaBucket(sessionId, set);
  bucket.toolOutput.set(toolCallId, (bucket.toolOutput.get(toolCallId) || "") + chunk);
  scheduleDeltaFlush(sessionId);
}

function enqueueInlineBashDelta(sessionId: string, set: StoreSetter, chunk: string) {
  const bucket = getOrCreateDeltaBucket(sessionId, set);
  bucket.inlineBashOutput += chunk;
  scheduleDeltaFlush(sessionId);
}

function resolveSessionLabel(get: () => SessionStoreState, sessionId: string): string {
  const st = get();
  if (st.current?.sessionId === sessionId) {
    return (
      st.current.name ||
      st.sessions.find((s) => s.sessionId === sessionId)?.previewText ||
      "PRAgent"
    );
  }
  const summary = st.sessions.find((s) => s.sessionId === sessionId);
  return summary?.name || summary?.previewText || "PRAgent";
}

function handleStreamEvent(
  ev: AgentStreamEvent,
  originSessionId: string,
  originSessionPath: string,
  originCwd: string,
  get: () => SessionStoreState,
  set: StoreSetter,
  onToolFileChanged?: () => void
) {
  if (deletedSessionIds.has(originSessionId)) return;
  const traceState = get().runStates[originSessionId];
  if (traceState) {
    const elapsed = Math.max(0, Date.now() - (traceState.runStartedAt ?? Date.now()));
    const trace = appendTraceEvent(traceState.trace, ev, elapsed);
    if (trace !== traceState.trace) {
      set((s) => updateSessionRun(s, originSessionId, (rs) => ({ ...rs, trace })));
    }
  }
  if (ev.type === "textDelta") {
    enqueueStreamDelta(originSessionId, set, "text", ev.contentIndex, ev.delta);
    return;
  }
  if (ev.type === "thinkingDelta") {
    enqueueStreamDelta(originSessionId, set, "thinking", ev.contentIndex, ev.delta);
    return;
  }
  if (ev.type === "toolCallArgsDelta") {
    enqueueStreamDelta(originSessionId, set, "toolArgs", ev.contentIndex, ev.partialJson);
    return;
  }
  if (ev.type === "toolExecOutputDelta") {
    enqueueToolOutputDelta(originSessionId, set, ev.toolCallId, ev.chunk);
    return;
  }

  // Synchronously flush buffered deltas before any structural/boundary event to preserve strict ordering.
  flushSessionDeltas(originSessionId);

  const updateAttention = (kinds: TaskReminderTarget["kind"][], items: TaskReminderItem[]) => set((s) => ({
    taskAttention: updateTaskAttention(s.taskAttention, originSessionId, originSessionPath, kinds, items),
  }));

  switch (ev.type) {
    case "runStarted":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => ({
          ...rs,
          runId: ev.runId,
          pendingUserQuestion: null,
          isRunning: true,
          runStartedAt: rs.runStartedAt ?? Date.now(),
          waitingForModel: true,
          lastRunStatus: null,
          retryInfo: null,
          lastError: null,
        }))
      );
      break;

    case "turnStarted":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => ({
          ...rs,
          waitingForModel: true,
          retryInfo: null,
        }))
      );
      break;

    case "messageStart":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => ({
          ...rs,
          waitingForModel: true,
          retryInfo: null,
          streaming: {
            entryId: ev.entryId,
            parts: [],
            startedAt: Date.now(),
            thinkingStartedAt: {},
            thinkingDurationMs: {},
            toolArgsBuffers: {},
          },
        }))
      );
      break;

    case "thinkingStart":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => {
          if (!rs.streaming) return rs;
          const parts = [...rs.streaming.parts];
          if (!parts[ev.contentIndex]) {
            parts[ev.contentIndex] = { type: "thinking", thinking: "" };
          }
          return {
            ...rs,
            waitingForModel: false,
            streaming: {
              ...rs.streaming,
              parts,
              thinkingStartedAt: {
                ...rs.streaming.thinkingStartedAt,
                [ev.contentIndex]: Date.now(),
              },
            },
          };
        })
      );
      break;

    case "toolCallStart":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => {
          if (!rs.streaming) return rs;
          const parts = [...rs.streaming.parts];
          parts[ev.contentIndex] = {
            type: "toolCall",
            id: ev.toolCallId,
            name: ev.toolName,
            arguments: {},
          };
          const now = Date.now();
          return {
            ...rs,
            waitingForModel: false,
            streaming: {
              ...rs.streaming,
              parts,
              thinkingDurationMs: finalizeOpenThinking(rs.streaming, now),
              firstTokenAt: rs.streaming.firstTokenAt ?? now,
              toolArgsBuffers: { ...rs.streaming.toolArgsBuffers, [ev.contentIndex]: "" },
            },
            liveTools: {
              ...rs.liveTools,
              [ev.toolCallId]: {
                toolCallId: ev.toolCallId,
                toolName: ev.toolName,
                arguments: {},
                status: "streamingArgs",
                output: "",
                startedAt: now,
              },
            },
          };
        })
      );
      break;

    case "toolCallReady":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => {
          const nextTools = { ...rs.liveTools };
          const existing = nextTools[ev.toolCallId];
          if (existing) {
            nextTools[ev.toolCallId] = { ...existing, arguments: ev.arguments };
          }
          if (!rs.streaming) return { ...rs, liveTools: nextTools };
          const parts = rs.streaming.parts.map((p) =>
            p && p.type === "toolCall" && p.id === ev.toolCallId
              ? { ...p, arguments: ev.arguments }
              : p
          );
          return { ...rs, liveTools: nextTools, streaming: { ...rs.streaming, parts } };
        })
      );
      break;

    case "toolExecStart":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => {
          const existing = rs.liveTools[ev.toolCallId] || {
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            arguments: {},
            output: "",
          };
          return {
            ...rs,
            waitingForModel: false,
            liveTools: {
              ...rs.liveTools,
              [ev.toolCallId]: {
                ...existing,
                status: "running",
                startedAt: existing.startedAt ?? Date.now(),
              },
            },
          };
        })
      );
      break;

    case "toolExecEnd": {
      const fileChangingTool =
        ev.toolName === "bash" ||
        (!ev.isError &&
          (ev.toolName === "write" || ev.toolName === "edit") &&
          Boolean(ev.result.details?.path));
      if (fileChangingTool) {
        const activeWs = useWorkspaceStore.getState().cwd;
        if (normalizeWorkspacePathKey(originCwd) === normalizeWorkspacePathKey(activeWs)) {
          onToolFileChanged?.();
        }
      }
      const syntheticToolResultEntry: DisplayEntry = {
        kind: "message",
        id: `live-tr-${ev.toolCallId}`,
        timestamp: new Date().toISOString(),
        message: {
          role: "toolResult",
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          content: ev.result.content,
          isError: ev.isError,
          details: { ...(ev.result.details || {}), durationMs: ev.durationMs },
          timestamp: Date.now(),
        },
      };
      set((s) =>
        updateSessionRun(
          s,
          originSessionId,
          (rs) => {
            const existing = rs.liveTools[ev.toolCallId] || {
              toolCallId: ev.toolCallId,
              toolName: ev.toolName,
              arguments: {},
              output: "",
            };
            const updatedTool: LiveToolExec = {
              ...existing,
              status: ev.isError ? "error" : "done",
              durationMs: ev.durationMs,
              details: { ...(ev.result.details || {}), durationMs: ev.durationMs },
              resultContent: ev.result.content,
            };
            const nextTools = { ...rs.liveTools, [ev.toolCallId]: updatedTool };
            const anyActiveTool = Object.values(nextTools).some(
              (lt) => lt.status === "running" || lt.status === "streamingArgs"
            );
            return {
              ...rs,
              waitingForModel: !anyActiveTool && !rs.streaming,
              liveTools: nextTools,
              pendingEntries: [...rs.pendingEntries, syntheticToolResultEntry],
            };
          },
          (c) => ({
            ...c,
            linearEntries: [...c.linearEntries, syntheticToolResultEntry],
          })
        )
      );
      break;
    }

    case "messageEnd":
      set((s) => {
        const rsStream = s.runStates[originSessionId]?.streaming;
        const finalizedThinking = rsStream
          ? finalizeOpenThinking(rsStream, Date.now())
          : undefined;
        const hasThinkingDurations =
          finalizedThinking && Object.keys(finalizedThinking).length > 0;
        const basePatch = updateSessionRun(
          s,
          originSessionId,
          (rs) => {
            if (!rs.streaming) return rs;
            const cleanParts = rs.streaming.parts.filter(Boolean);
            const u = ev.usage;
            const fallbackDurMs = Math.max(0, Date.now() - rs.streaming.startedAt);
            const fallbackTtftMs =
              rs.streaming.firstTokenAt !== undefined
                ? Math.max(0, rs.streaming.firstTokenAt - rs.streaming.startedAt)
                : undefined;
            const normalizedUsage = u
              ? {
                  ...u,
                  durationMs: u.durationMs ?? fallbackDurMs,
                  ttftMs: u.ttftMs ?? fallbackTtftMs,
                }
              : undefined;
            const assistantEntry = buildAssistantEntry(ev, cleanParts, normalizedUsage);
            const anyActiveTool = Object.values(rs.liveTools).some(
              (lt) => lt.status === "running" || lt.status === "streamingArgs"
            );
            return {
              ...rs,
              streaming: null,
              waitingForModel: !anyActiveTool && ev.stopReason === "toolUse",
              pendingEntries: [...rs.pendingEntries, assistantEntry],
            };
          },
          (c) => {
            const rs = s.runStates[originSessionId];
            if (!rs?.streaming) return c;
            const cleanParts = rs.streaming.parts.filter(Boolean);
            const u = ev.usage;
            const fallbackDurMs = Math.max(0, Date.now() - rs.streaming.startedAt);
            const fallbackTtftMs =
              rs.streaming.firstTokenAt !== undefined
                ? Math.max(0, rs.streaming.firstTokenAt - rs.streaming.startedAt)
                : undefined;
            const normalizedUsage = u
              ? {
                  ...u,
                  durationMs: u.durationMs ?? fallbackDurMs,
                  ttftMs: u.ttftMs ?? fallbackTtftMs,
                }
              : undefined;
            const assistantEntry = buildAssistantEntry(ev, cleanParts, normalizedUsage);
            return {
              ...c,
              linearEntries: [...c.linearEntries, assistantEntry],
              contextStats: applyContextUsage(c.contextStats, normalizedUsage),
            };
          }
        );
        return hasThinkingDurations
          ? {
              ...basePatch,
              thinkingDurationsByEntryId: {
                ...s.thinkingDurationsByEntryId,
                [ev.entryId]: finalizedThinking,
              },
            }
          : basePatch;
      });
      break;

    case "queueUpdated":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => ({
          ...rs,
          steeringQueue: ev.steering,
          followUpQueue: ev.followUp,
        }), (cur) => ({ ...cur, recoveredInputs: ev.recovered }))
      );
      break;

    case "retrying":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => ({
          ...rs,
          waitingForModel: true,
          streaming: null,
          retryInfo: {
            attempt: ev.attempt,
            maxAttempts: ev.maxAttempts,
            seconds: Math.round(ev.delayMs / 1000),
          },
        }))
      );
      break;

    case "compactionStart":
      set((s) => updateSessionRun(s, originSessionId, (rs) => ({ ...rs, isCompacting: true })));
      break;

    case "compactionEnd":
      set((s) => updateSessionRun(s, originSessionId, (rs) => ({ ...rs, isCompacting: false })));
      break;

    case "planModeChanged":
      set((s) =>
        updateSessionRun(
          s,
          originSessionId,
          (rs) => (ev.planMode ? rs : { ...rs, pendingPlanReview: null }),
          (c) => ({ ...c, planMode: ev.planMode })
        )
      );
      break;

    case "planReviewRequested":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => ({
          ...rs,
          pendingPlanReview: {
            reviewId: ev.reviewId,
            title: ev.title,
            plan: ev.plan,
          },
        }))
      );
      void notifySessionAttention({
        kind: "plan",
        sessionId: originSessionId,
        sessionPath: originSessionPath,
        sessionLabel: resolveSessionLabel(get, originSessionId),
        isBackgroundSession: get().current?.sessionId !== originSessionId,
        detailText: ev.title,
      });
      break;

    case "planReviewResolved":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) =>
          rs.pendingPlanReview?.reviewId === ev.reviewId
            ? { ...rs, pendingPlanReview: null }
            : rs
        )
      );
      break;

    case "toolApprovalRequested":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => ({
          ...rs,
          pendingToolApproval: {
            approvalId: ev.approvalId,
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            arguments: ev.arguments,
            projectMcpUrl: ev.projectMcpUrl,
          },
        }))
      );
      void notifySessionAttention({
        kind: "approval",
        sessionId: originSessionId,
        sessionPath: originSessionPath,
        sessionLabel: resolveSessionLabel(get, originSessionId),
        isBackgroundSession: get().current?.sessionId !== originSessionId,
        detailText: ev.toolName,
      });
      break;

    case "toolApprovalResolved":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) =>
          rs.pendingToolApproval?.approvalId === ev.approvalId
            ? { ...rs, pendingToolApproval: null }
            : rs
        )
      );
      break;

    case "userQuestionRequested":
    case "userQuestionResolved":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => {
          if (ev.runId !== rs.runId) return rs;
          if (ev.type === "userQuestionRequested") {
            return {
              ...rs,
              pendingUserQuestion: {
                sessionId: originSessionId,
                requestId: ev.requestId,
                runId: ev.runId,
                question: ev.question,
              },
            };
          }
          return rs.pendingUserQuestion?.requestId === ev.requestId
            ? { ...rs, pendingUserQuestion: null }
            : rs;
        })
      );
      if (
        ev.type === "userQuestionRequested" &&
        get().runStates[originSessionId]?.pendingUserQuestion?.requestId === ev.requestId
      ) {
        void notifySessionAttention({
          kind: "question",
          sessionId: originSessionId,
          sessionPath: originSessionPath,
          sessionLabel: resolveSessionLabel(get, originSessionId),
          isBackgroundSession: get().current?.sessionId !== originSessionId,
          detailText: ev.question.question,
        });
      }
      break;

    case "goalUpdated":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => rs, (c) => ({
          ...c,
          goalState: ev.goal ?? null,
        }))
      );
      if (get().current?.sessionId !== originSessionId) updateAttention(["goal"], goalBlocker(ev.goal));
      break;

    case "timelineUpdated": {
      const prevTreesCount = get().current?.sessionId === originSessionId
        ? (get().current?.timelineView?.trees.length ?? 0)
        : 0;
      const nextTreesCount = ev.timeline.trees.length;
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => rs, (c) => ({
          ...c,
          timelineView: ev.timeline,
        }))
      );
      if (get().current?.sessionId !== originSessionId) updateAttention(["timeline"], timelineBlockers(ev.timeline));
      if (
        prevTreesCount === 0 &&
        nextTreesCount > 0 &&
        get().current?.sessionId === originSessionId &&
        typeof window !== "undefined" &&
        window.innerWidth > 768 &&
        // Task trees appear on their own during a run; only open the workbench when the
        // user explicitly opted in. The default must never steal focus from the chat.
        (useConfigStore.getState().bundle?.effectiveSettings.timeline?.autoOpenSidebar ?? false)
      ) {
        const app = useAppStore.getState();
        app.setActiveWorkbenchTab("tasks");
        app.setWorkbenchOpen(true);
      }
      break;
    }

    case "teamUpdated": {
      const prevCount = get().current?.sessionId === originSessionId
        ? (get().current?.teamView?.tasks.length ?? 0)
        : 0;
      const nextCount = ev.team.tasks.length;
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => rs, (c) => ({
          ...c,
          teamView: ev.team,
        }))
      );
      if (get().current?.sessionId !== originSessionId) updateAttention(["team"], teamBlockers(ev.team));
      if (
        prevCount === 0 &&
        nextCount > 0 &&
        get().current?.sessionId === originSessionId &&
        typeof window !== "undefined" &&
        window.innerWidth > 768 &&
        // Same opt-in rule as task trees: an Agent Team board appearing mid-run must not
        // yank the workbench open over the conversation.
        (useConfigStore.getState().bundle?.effectiveSettings.timeline?.autoOpenSidebar ?? false)
      ) {
        const app = useAppStore.getState();
        app.setActiveWorkbenchTab("tasks");
        app.setWorkbenchOpen(true);
      }
      break;
    }

    case "subagentUpdated":
      bumpSubagentTreeEpoch(originSessionId);
      bumpSubagentTreeEpoch(ev.rootSessionId);
      set((s) => ({
        subagentTrees: {
          ...s.subagentTrees,
          [originSessionId]: {
            rootSessionId: ev.rootSessionId,
            running: ev.running,
            limit: ev.limit,
            subagents: ev.subagents,
          },
          [ev.rootSessionId]: {
            rootSessionId: ev.rootSessionId,
            running: ev.running,
            limit: ev.limit,
            subagents: ev.subagents,
          },
        },
      }));
      break;

    case "subagentInboxAppended":
    case "userMessageAppended":
      set((s) =>
        updateSessionRun(
          s,
          originSessionId,
          (rs) => ({
            ...rs,
            pendingEntries: rs.pendingEntries.some((e) => e.id === ev.entry.id)
              ? rs.pendingEntries
              : [...rs.pendingEntries, ev.entry],
          }),
          (c) => {
            if (c.linearEntries.some((e) => e.id === ev.entry.id)) {
              return c;
            }
            return {
              ...c,
              linearEntries: [...c.linearEntries, ev.entry],
              recoveredInputs: c.recoveredInputs?.filter((item) => item.id !== ev.entry.id),
            };
          }
        )
      );
      break;

    case "sessionRenamed":
      set((s) => ({
        current:
          s.current && s.current.sessionId === ev.sessionId
            ? { ...s.current, name: ev.name }
            : s.current,
        sessions: s.sessions.map((item) =>
          item.sessionId === ev.sessionId ? { ...item, name: ev.name } : item
        ),
      }));
      break;

    case "runFinished": {
      runFinishSeqBySession.set(originSessionId, ++globalRunFinishSeq);
      const errMsg = ev.status === "error" ? ev.error || "Agent run failed" : null;
      const isBg = get().current?.sessionId !== originSessionId;
      set((s) => {
        const updated = updateSessionRun(s, originSessionId, (rs) => ({
          ...createEmptyRunState(),
          trace: rs.trace,
          runId: ev.runId,
          lastRunStatus: ev.status,
          lastError: errMsg,
        }));
        if (s.current?.sessionId !== originSessionId) {
          return {
            ...updated,
            unreadCounts: {
              ...s.unreadCounts,
              [originSessionId]: (s.unreadCounts[originSessionId] ?? 0) + 1,
            },
          };
        }
        return updated;
      });
      if (ev.status === "completed" || ev.status === "error") {
        void notifySessionAttention({
          kind: ev.status === "error" ? "error" : "completed",
          sessionId: originSessionId,
          sessionPath: originSessionPath,
          sessionLabel: resolveSessionLabel(get, originSessionId),
          isBackgroundSession: isBg,
          detailText: ev.status === "error" ? (errMsg ?? undefined) : undefined,
        });
      }
      if (get().current?.sessionId === originSessionId) {
        const reqSeq = openSessionSeq;
        const modelSeq = modelConfigSeq;
        const queueBeforeReload = get().current?.recoveredInputs;
        api
          .sessionLoad(originSessionPath)
          .then((loaded) => {
            if (deletedSessionIds.has(originSessionId) || reqSeq !== openSessionSeq) return;
            const cur = get().current;
            if (cur?.sessionId === originSessionId && !get().runStates[originSessionId]?.isRunning) {
              const patched =
                modelSeq !== modelConfigSeq
                  ? {
                      ...loaded,
                      activeProvider: cur.activeProvider,
                      activeModelId: cur.activeModelId,
                      thinkingLevel: cur.thinkingLevel,
                    }
                  : loaded;
              set({
                current: cur.recoveredInputs === queueBeforeReload
                  ? patched
                  : { ...patched, recoveredInputs: cur.recoveredInputs },
                sessionModifiedFiles: extractModifiedFiles(patched.linearEntries),
              });
            }
          })
          .catch(() => {});
      }
      {
        const ws = useWorkspaceStore.getState();
        if (normalizeWorkspacePathKey(originCwd) === normalizeWorkspacePathKey(ws.cwd)) {
          ws.refreshTree().catch(() => {});
          ws.refreshGitDiff().catch(() => {});
        }
      }
      get().loadSessionList().catch(() => {});
      get().refreshSubagentTree(originSessionId).catch(() => {});
      break;
    }
  }

  switch (ev.type) {
    case "runStarted":
    case "runFinished":
    case "planModeChanged":
    case "planReviewRequested":
    case "planReviewResolved":
    case "toolApprovalRequested":
    case "toolApprovalResolved":
    case "userQuestionRequested":
    case "userQuestionResolved": {
      const run = get().runStates[originSessionId];
      if (!run) break;
      const items: TaskReminderItem[] = [];
      if (run.pendingToolApproval) items.push({ target: { kind: "approval", id: run.pendingToolApproval.approvalId } });
      if (run.pendingPlanReview) items.push({ target: { kind: "plan", id: run.pendingPlanReview.reviewId } });
      if (run.pendingUserQuestion) items.push({ target: { kind: "question", id: run.pendingUserQuestion.requestId } });
      if (run.lastError && run.lastRunStatus === "error" && run.runId) items.push({ target: { kind: "failure", id: run.runId } });
      updateAttention(RUN_ATTENTION_KINDS, items);
      break;
    }
  }
}

// Per-session write version for `subagentTrees`; lets an in-flight refresh detect that a
// newer snapshot (later refresh or push event) was written while it was waiting.
let subagentTreeClock = 0;
const subagentTreeEpoch = new Map<string, number>();
function bumpSubagentTreeEpoch(sessionId: string): number {
  const next = ++subagentTreeClock;
  subagentTreeEpoch.set(sessionId, next);
  return next;
}

function extractModifiedFiles(entries: DisplayEntry[]): string[] {
  const files = new Set<string>();
  for (const e of entries) {
    if (e.kind === "message" && e.message.role === "toolResult") {
      if (!e.message.isError && (e.message.toolName === "write" || e.message.toolName === "edit")) {
        const p = e.message.details?.path;
        if (p) files.add(p);
      }
    }
  }
  return Array.from(files);
}
