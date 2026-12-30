import { create, createStore, useStore, type StoreApi } from "zustand";
import { api } from "@/lib/tauri";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { useBashJobsStore } from "@/stores/useBashJobsStore";
import { disposeBashJobPoller } from "@/hooks/useBashJobs";
import { normalizeWorkspacePathKey, stripAttachedFilesXml } from "@/lib/agentHelpers";
import { toolModifiedPaths } from "@/lib/liveFileStats";
import { mergePendingEntries } from "@/lib/chatTurns";
import { appendTraceEvent } from "@/lib/runTrace";
import { applyComputerUseStatus } from "@/lib/computerTool";
import { notifySessionAttention } from "@/lib/notifications";
import {
  HERO_DRAFT_KEY,
  loadPersistedDrafts,
  type DraftSnapshot,
} from "@/lib/draftPersistence";
import { installSessionDraftPersistence } from "@/stores/sessionDraftPersistence";
import { createSessionDraftActions } from "@/stores/sessionDraftActions";
import {
  createSessionDeltaBuffer,
} from "@/stores/sessionDeltaBuffer";
import {
  createEmptyRunState,
  projectRunState,
  type SessionLiveState,
  type SessionRunStatus,
  type PendingPlanReview,
  type PendingToolApproval,
  type PendingUserQuestion,
  type SessionRunState,
} from "@/stores/sessionRunState";
export type {
  LiveInlineBash,
  LiveToolExec,
  PendingPlanReview,
  PendingToolApproval,
  PendingUserQuestion,
  SessionRunState,
  StreamingAssistantState,
} from "@/stores/sessionRunState";
import {
  appendQueuedInputToDraft,
  assignDraftToNewSession,
  hasUserPrompt,
  installForkDraft,
  preserveDraftAsHero,
  removeSessionDraft,
  selectDraftForNewSession,
} from "@/stores/sessionDraftLifecycle";
import {
  createToolResultEntry,
  finishToolExecution,
  readyToolCall,
  startToolCall,
  startToolExecution,
} from "@/stores/sessionToolEvents";
import {
  appendLoadedSessionEntry,
  appendPendingSessionEntry,
  applySessionContextStats,
  setLoadedSessionEntryLabel,
} from "@/stores/sessionEntryEvents";
import { renameSessionInState } from "@/stores/sessionRenameEvents";
import { applySessionInteractionEvent, updatePlanMode } from "@/stores/sessionInteractionEvents";
import {
  applySessionWorkspaceEvent,
  sessionWorkspaceAttention,
} from "@/stores/sessionWorkspaceEvents";
import {
  finishSessionRun,
  replaceSessionQueues,
  retrySessionRun,
  setSessionCompacting,
  updateCompactionProgress,
  startAssistantMessage,
  startSessionRun,
  startSessionTurn,
  startThinkingSegment,
} from "@/stores/sessionRunEvents";
import { finishAssistantMessage } from "@/stores/sessionMessageEvents";
import { createSessionTimelineActions } from "@/stores/sessionTimelineActions";
import {
  createSessionModelActions,
  getSessionModelConfigSeq,
} from "@/stores/sessionModelActions";
import { createSessionPlanActions } from "@/stores/sessionPlanActions";
import { createSessionGoalActions } from "@/stores/sessionGoalActions";
import { createSessionReviewActions, type SessionReviewActions } from "@/stores/sessionReviewActions";
import { finishCompaction as finishCompactionState } from "@/stores/sessionCompactionState";
import { useSubagentStore } from "@/stores/useSubagentStore";
import { useTimelineUiStore } from "@/stores/useTimelineUiStore";
import {
  updateTaskAttention,
  type TaskAttention,
  type TaskReminderItem,
  type TaskReminderTarget,
} from "@/lib/taskReminders";
import {
  installCurrentSessionTaskAttention,
  runTaskAttentionItems,
  RUN_TASK_KINDS,
} from "@/stores/sessionTaskAttention";
import type {
  AgentStreamEvent,
  CompactionProgressInfo,
  DisplayEntry,
  GoalState,
  ImageAttachment,
  PermissionMode,
  QueuedInput,
  SessionLoadedState,
  SessionSummary,
  TeamView,
  ThinkingLevel,
  TimelineAnnotationTarget,
  TimelineControlAction,
  TimelinePriority,
  UserQuestionReply,
} from "@/types/ipc";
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

// 结构事件沿用完整的纯函数快照；帧内的增量只通知该会话的实时订阅者。
type RunRecord = SessionRunStatus & { live: StoreApi<SessionLiveState> };

function readRun(record?: RunRecord): SessionRunState {
  if (!record) return createEmptyRunState();
  const { live, ...status } = record;
  return { ...status, ...live.getState() };
}

function storeRun(next: SessionRunState, previous?: RunRecord): RunRecord {
  const { streaming, liveTools, liveInlineBash, waitingForModel, ...status } = next;
  const prev = previous?.live.getState();
  // 只改队列、跟踪记录等状态时复用实时订阅。结构变化时随主状态一起原子切换。
  const live = previous && prev?.streaming === streaming && prev.liveTools === liveTools &&
    prev.liveInlineBash === liveInlineBash && prev.waitingForModel === waitingForModel
    ? previous.live
    : createStore<SessionLiveState>(() => ({ streaming, liveTools, liveInlineBash, waitingForModel }));
  return { ...status, live };
}

const emptyLive = storeRun(createEmptyRunState()).live;

export function useSessionLive<T>(selector: (live: SessionLiveState) => T, enabled = true): T {
  const live = useSessionStore((s) => enabled && s.current ? s.runStates[s.current.sessionId]?.live : undefined);
  return useStore(live ?? emptyLive, selector);
}

interface SessionStoreState {
  sessions: SessionSummary[];
  current: SessionLoadedState | null;
  runStates: Record<string, RunRecord>;
  unreadCounts: Record<string, number>;
  taskAttention: Record<string, TaskAttention>;
  activeRunSessionIds: Record<string, boolean>;
  draftsBySession: Record<string, DraftSnapshot>;
  // 队列编辑只保存在内存中，不加入可发送草稿或持久化队列。
  queueEdits: Record<string, { id: string; original: string; text: string; saving?: boolean } | undefined>;
  draftAutoSaveFailed: boolean;
  composerDraft: string;
  composerImages: ImageAttachment[];
  isRunning: boolean;
  runStartedAt: number | null;
  lastRunStatus: "completed" | "aborted" | "error" | null;
  runningSessionId: string | null;
  isCompacting: boolean;
  compactionStartedAt: number | null;
  compactionProgress: CompactionProgressInfo | null;
  retryInfo: { attempt: number; maxAttempts: number; seconds: number } | null;
  compactionNotice: string | null;
  cacheWarning: { kind: string; message: string } | null;
  lastError: string | null;
  steeringQueue: QueuedInput[];
  followUpQueue: QueuedInput[];
  thinkingDurationsByEntryId: Record<string, Record<number, number>>;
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
  deletingArchived: SessionSummary[];
  deleteArchivedSessions: (sessions: SessionSummary[]) => Promise<{ deleted: number; failures: string[] }>;
  deleteSession: (sessionPath: string, options?: { sessionId: string; refresh: boolean }) => Promise<void>;
  clearCurrentSession: () => Promise<SessionLoadedState | null>;
  renameSession: (name: string) => Promise<void>;
  setModel: (provider: string, modelId: string) => Promise<void>;
  setThinkingLevel: (level: ThinkingLevel) => Promise<void>;
  setPlanMode: (enabled: boolean) => Promise<boolean>;
  setPermissionMode: (mode: PermissionMode) => Promise<void>;
  togglePlanMode: () => Promise<boolean>;
  setPlanReviewFeedback: SessionReviewActions["setPlanReviewFeedback"];
  resolvePlanReview: SessionReviewActions["resolvePlanReview"];
  resolveToolApproval: SessionReviewActions["resolveToolApproval"];
  resolveUserQuestion: (request: PendingUserQuestion, reply: UserQuestionReply) => Promise<void>;
  runGoalAction: (
    action: "set" | "edit" | "pause" | "resume" | "complete" | "clear",
    objective?: string,
    maxGoalRounds?: number
  ) => Promise<GoalState | null>;
  continueGoal: ReturnType<typeof createSessionGoalActions>["continueGoal"];
  switchBranch: (targetEntryId: string, summarizeAbandoned: boolean, requiredEntryId?: string) => Promise<SessionLoadedState | undefined>;
  forkFrom: (entryId: string, draft?: DraftSnapshot, worktreeRevision?: string) => Promise<SessionLoadedState | undefined>;
  setLabel: (targetId: string, label: string | null) => Promise<void>;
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
  compactNow: (customInstructions?: string) => Promise<"compacted" | "busy">;
  clearError: () => void;
  clearCompactionNotice: () => void;
  dismissCacheWarning: () => void;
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
  ) => Promise<{ treeId: string | null | undefined; notified: boolean }>;
  importTimelineFromPath: (
    path: string,
    copy: boolean,
    shouldContinue: boolean
  ) => Promise<{ treeId: string | null | undefined; notified: boolean; reused: boolean }>;
  removeTimelineTree: (treeId: string) => Promise<{ notified: boolean }>;
  setTeamEnabled: (enabled: boolean) => Promise<TeamView | null>;
}

let openSessionSeq = 0;

/**
 * 历史工具结果全文的按需缓存：键为 `sessionId:entryId:contentIndex`。
 * 仅对 Rust 显示裁剪标记过的段发起请求；同一段复用同一 Promise。
 */
const loadedToolTexts = new Map<string, Promise<string>>();
const resolvedToolTexts = new Map<string, string>();

function sessionToolTextKey(
  sessionId: string,
  entryId: string,
  contentIndex: number
): string {
  return `${sessionId}:${entryId}:${contentIndex}`;
}

/** 按需取回历史大工具结果的完整文本，供展开查看、复制与对话搜索共用。 */
export function loadSessionToolText(
  sessionId: string,
  entryId: string,
  contentIndex: number
): Promise<string> {
  const key = sessionToolTextKey(sessionId, entryId, contentIndex);
  let pending = loadedToolTexts.get(key);
  if (!pending) {
    pending = api.sessionGetToolText(sessionId, entryId, contentIndex).then(
      (text) => {
        resolvedToolTexts.set(key, text);
        return text;
      },
      (error) => {
        loadedToolTexts.delete(key);
        throw error;
      }
    );
    loadedToolTexts.set(key, pending);
  }
  return pending;
}

/** 已按需取回的完整工具文本；尚未加载时返回 undefined，调用方回退到末尾预览。 */
export function getLoadedSessionToolText(
  sessionId: string,
  entryId: string,
  contentIndex: number
): string | undefined {
  return resolvedToolTexts.get(sessionToolTextKey(sessionId, entryId, contentIndex));
}

function activateSessionWorkspace(session: SessionLoadedState) {
  const project = session.worktree?.projectCwd ?? session.cwd;
  if (project && useAppStore.getState().lastCwd !== project) {
    useAppStore.getState().pushRecentCwd(project);
  }
  return useWorkspaceStore.getState().setCwd(session.worktreeUnavailable ? "" : session.cwd, project);
}
let sessionListSeq = 0;
let optimisticEntrySeq = 0;
let historySeq = 0;
const historyBySession = new Map<string, { seq: number; needsReload: boolean }>();
const deletedSessionIds = new Map<string, number>();

function markHistoryChanged(sessionId: string, change: "reload" | "append" = "reload") {
  // 内联命令能直接追加到界面，仍需补齐前一轮只写入持久化历史的消息。
  const needsReload = change === "reload" || historyBySession.get(sessionId)?.needsReload === true;
  historyBySession.set(sessionId, { seq: ++historySeq, needsReload });
}

async function reloadCurrentSession(
  sessionId: string,
  get: () => SessionStoreState,
  set: StoreSetter,
) {
  const { current: before, runStates } = get();
  const revision = historyBySession.get(sessionId);
  if (!revision?.needsReload || before?.sessionId !== sessionId || runStates[sessionId]?.isRunning) return;
  const reqSeq = openSessionSeq;
  const modelSeq = getSessionModelConfigSeq();
  const loaded = await api.sessionLoad(before.sessionPath);
  const { current, runStates: latestRuns } = get();
  // 读取期间会话可能已切换，或已有更新的历史写入。
  if (
    deletedSessionIds.has(sessionId) ||
    reqSeq !== openSessionSeq ||
    historyBySession.get(sessionId) !== revision ||
    !revision.needsReload ||
    loaded.sessionId !== sessionId ||
    current?.sessionId !== sessionId ||
    latestRuns[sessionId]?.isRunning
  ) return;

  revision.needsReload = false;
  set({
    current: {
      ...loaded,
      ...(modelSeq !== getSessionModelConfigSeq() && {
        activeProvider: current.activeProvider,
        activeModelId: current.activeModelId,
        thinkingLevel: current.thinkingLevel,
      }),
      ...(current.recoveredInputs !== before.recoveredInputs && { recoveredInputs: current.recoveredInputs }),
    },
    sessionModifiedFiles: extractModifiedFiles(loaded.linearEntries),
  });
}

function updateSessionRun(
  s: SessionStoreState,
  sessionId: string,
  updater: (prev: SessionRunState) => SessionRunState,
  currentUpdater?: (cur: SessionLoadedState) => SessionLoadedState
): Partial<SessionStoreState> {
  const record = s.runStates[sessionId];
  const prev = readRun(record);
  const updated = updater(prev);
  // IPC 可能在 runStarted 之前失败，乐观启动时就清除上一轮的错误分类。
  const nextRs = updated.isRunning && prev.lastErrorKind && !prev.isRunning
    ? { ...updated, lastErrorKind: undefined } : updated;
  const nextRunStates =
    nextRs === prev ? s.runStates : { ...s.runStates, [sessionId]: storeRun(nextRs, record) };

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

function finishCompaction(
  state: SessionStoreState,
  sessionId: string,
  contextStats?: SessionLoadedState["contextStats"],
  error?: string,
) {
  return updateSessionRun(
    state,
    sessionId,
    (rs) => ({
      ...setSessionCompacting(rs, false),
      compactionNotice: error && error.trim() ? error.trim() : null,
    }),
    (current) => applySessionContextStats(current, contextStats),
  );
}

/**
 * Drafts restored from localStorage. Assigned to the store at creation so a prompt
 * typed before the window closed reappears instead of vanishing.
 */
const restored = loadPersistedDrafts();
const restoredDrafts: Record<string, DraftSnapshot> = restored.drafts;
const restoredHeroDraft = restoredDrafts[HERO_DRAFT_KEY];

export const useSessionStore = create<SessionStoreState>((set, get) => ({
  ...createSessionModelActions({
    api,
    getCurrent: () => get().current,
    setCurrentModel: (sessionId, model) =>
      set((state) =>
        state.current?.sessionId === sessionId
          ? { current: { ...state.current, ...model } }
          : {}
      ),
    setLastModelChoice: (provider, modelId, level) =>
      useAppStore.getState().setLastModelChoice(provider, modelId, level),
  }),
  ...createSessionPlanActions({
    api,
    getCurrent: () => get().current,
    getDraftPlanMode: () => get().draftPlanMode,
    setDraftPlanMode: (enabled) => set({ draftPlanMode: enabled }),
    updatePlanMode: (sessionId, enabled) =>
      set((state) =>
        updateSessionRun(
          state,
          sessionId,
          (rs) => updatePlanMode(rs, enabled),
          (current) => ({ ...current, planMode: enabled })
        )
      ),
  }),
  async setPermissionMode(mode) {
    const current = get().current;
    if (!current || current.permissionMode === mode) return;
    const permissionMode = await api.agentSetPermissionMode(current.sessionId, mode);
    set((state) =>
      state.current?.sessionId === current.sessionId
        ? { current: { ...state.current, permissionMode } }
        : state
    );
  },
  ...createSessionGoalActions({
    api,
    getCurrent: () => get().current,
    isSessionRunning: (sessionId) => Boolean(get().runStates[sessionId]?.isRunning),
    sendContinuePrompt: async (sessionId, text) => {
      const state = get();
      const cur = state.current?.sessionId === sessionId ? state.current : undefined;
      await state.sendPrompt(text, [], "normal", undefined, undefined, cur);
    },
    setDraftGoalObjective: (objective) => set({ draftGoalObjective: objective }),
    updateGoalState: (sessionId, goalState) =>
      set((state) =>
        state.current?.sessionId === sessionId
          ? { current: { ...state.current, goalState } }
          : {}
      ),
  }),
  ...createSessionReviewActions({
    api,
    getCurrent: () => get().current,
    getPendingPlanReview: (sessionId) =>
      get().runStates[sessionId]?.pendingPlanReview ?? (get().current?.sessionId === sessionId ? get().pendingPlanReview : null),
    getPendingToolApproval: (sessionId) =>
      get().runStates[sessionId]?.pendingToolApproval ?? get().pendingToolApproval,
    setPendingPlanReview: (sessionId, pendingPlanReview) =>
      set((state) =>
        updateSessionRun(state, sessionId, (rs) => ({ ...rs, pendingPlanReview }))
      ),
    clearPendingToolApproval: (sessionId) =>
      set((state) =>
        updateSessionRun(state, sessionId, (rs) => ({ ...rs, pendingToolApproval: null }))
      ),
    setLastError: (sessionId, message) =>
      set((state) =>
        updateSessionRun(state, sessionId, (rs) => ({ ...rs, lastError: message }))
      ),
  }),
  ...createSessionTimelineActions({
    api,
    getCurrent: () => get().current,
    sendPrompt: (text, target) =>
      get().sendPrompt(text, [], "normal", undefined, undefined, target),
    updateTimelineView: (sessionId, view) =>
      set((state) =>
        state.current?.sessionId === sessionId
          ? { current: { ...state.current, timelineView: view } }
          : state
      ),
    removeTimelineView: (sessionId, treeId, view) =>
      {
        if (get().current?.sessionId !== sessionId) return;
        set((state) =>
          state.current?.sessionId === sessionId
            ? { current: { ...state.current, timelineView: view } }
            : state
        );
        useTimelineUiStore.getState().removeTimelineTree(treeId);
      },
  }),
  ...createSessionDraftActions({
    get,
    update: (updater) => set((state) => updater(state)),
  }),
  sessions: [],
  deletingArchived: [],
  current: null,
  runStates: {},
  unreadCounts: {},
  taskAttention: {},
  activeRunSessionIds: {},
  draftsBySession: restoredDrafts,
  queueEdits: {},
  draftAutoSaveFailed: false,
  composerDraft: restoredHeroDraft?.text ?? "",
  composerImages: restoredHeroDraft?.images ?? [],
  isRunning: false,
  runStartedAt: null,
  lastRunStatus: null,
  runningSessionId: null,
               ...finishCompactionState(),
  retryInfo: null,
  compactionNotice: null,
  cacheWarning: null,
  lastError: null,
  steeringQueue: [],
  followUpQueue: [],
  thinkingDurationsByEntryId: {},
  draftPlanMode: false,
  draftGoalObjective: null,
  pendingPlanReview: null,
  pendingToolApproval: null,
  pendingUserQuestion: null,
  sessionModifiedFiles: [],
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
    const pendingDraft = selectDraftForNewSession(
      previous
        ? {
            sessionId: previous.sessionId,
            hasUserPrompt: hasUserPrompt(previous.linearEntries),
            draft: previousDraft,
          }
        : null,
      heroDraft,
    );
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
      const nextDrafts = assignDraftToNewSession(s.draftsBySession, sid, pendingDraft);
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
        ...projectRunState(sid, s.runStates[sid]),
      };
    });
    useTimelineUiStore.getState().resetTimelineUi();
    void activateSessionWorkspace(loaded);
    await get().loadSessionList();
    return loaded;
  },

  async openSession(sessionPath) {
    const reqSeq = ++openSessionSeq;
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
      let retriedMismatch = false;
      while (true) {
        const startHistorySeq = historySeq;
        loaded = await api.sessionLoad(sessionPath);
        if (reqSeq !== openSessionSeq) return null;
        // Retry a mismatched cache entry once, but never install another conversation.
        if (!isSameConversation(loaded)) {
          if (retriedMismatch) throw new Error("Session load returned a different conversation");
          retriedMismatch = true;
          continue;
        }
        // 删除前发出的请求不能重新打开会话。文件恢复后仍允许用户主动打开。
        const deletedAt = deletedSessionIds.get(loaded.sessionId);
        if (deletedAt !== undefined && reqSeq <= deletedAt) return null;
        // A background operation can save newer history even during a retry.
        const revision = historyBySession.get(loaded.sessionId);
        if (revision && revision.seq > startHistorySeq) continue;
        if (revision) revision.needsReload = false;
        break;
      }
    } catch (err) {
      if (reqSeq === openSessionSeq) {
        useAppStore.getState().clearPendingHistoryPath();
      }
      throw err;
    }
    const sid = loaded.sessionId;
    deletedSessionIds.delete(sid);
    useSubagentStore.getState().restoreSession(sid);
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
      const draftsWithHero = preserveDraftAsHero(
        nextDrafts,
        previous
          ? { sessionId: previous.sessionId, entries: previous.linearEntries }
          : null,
        sid,
        s.composerDraft,
        s.composerImages,
      );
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
        draftsBySession: draftsWithHero,
        unreadCounts: nextUnread,
        composerDraft: draft?.text ?? "",
        composerImages: draft?.images ?? [],
        sessionModifiedFiles: extractModifiedFiles(mergedLoaded.linearEntries),
        ...projectRunState(sid, existingRs),
      };
    });
    useTimelineUiStore.getState().resetTimelineUi();
    void activateSessionWorkspace(loaded);
    void useSubagentStore.getState().refreshSubagentTree(sid);
    return loaded;
  },

  async deleteArchivedSessions(sessions) {
    const deleted = new Set<string>();
    const failures: string[] = [];
    set({ deletingArchived: sessions });
    try {
      // 复用单条删除的运行中保护和草稿等清理逻辑，整批只刷新一次侧栏。
      for (const { sessionId, sessionPath } of sessions) {
        if (!useAppStore.getState().archivedSessionIds.includes(sessionId)) continue;
        try {
          await get().deleteSession(sessionPath, { sessionId, refresh: false });
          deleted.add(sessionId);
        } catch (err) {
          failures.push(err instanceof Error ? err.message : String(err));
        }
      }
      if (deleted.size) {
        await get().loadSessionList();
        useAppStore.getState().removeArchivedSessions(deleted);
      }
      return { deleted: deleted.size, failures };
    } finally {
      set({ deletingArchived: [] });
    }
  },

  async deleteSession(sessionPath, options) {
    // 归档页可直接传入侧栏最近 200 条之外的会话 ID。
    const before = get();
    const sid = options?.sessionId ??
      before.sessions.find((s) => s.sessionPath === sessionPath)?.sessionId ??
      (before.current?.sessionPath === sessionPath ? before.current.sessionId : undefined);
    await api.sessionDelete(sessionPath);
    useAppStore.getState().pruneSessionHistory(sessionPath);
    // Read current only after the await: the user may have opened another
    // session meanwhile, and that view must not be cleared.
    const cur = get().current;
    const isCurrent = sid ? cur?.sessionId === sid : cur?.sessionPath === sessionPath;
    if (sid) {
      deletedSessionIds.set(sid, openSessionSeq);
      useAppStore.getState().clearSessionTabs(sid);
      sessionDeltaBuffer.discard(sid);
      useSubagentStore.getState().removeSession(sid);
      historyBySession.delete(sid);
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
      const nextDrafts = removeSessionDraft(s.draftsBySession, sid);
      const queueEdits = { ...s.queueEdits };
      if (sid) delete queueEdits[sid];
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
      }
      return {
        runStates: nextRuns,
        unreadCounts: nextUnread,
        taskAttention: nextAttention,
        activeRunSessionIds: nextActive,
        draftsBySession: nextDrafts,
        queueEdits,
        ...(nextThinkingDurations !== s.thinkingDurationsByEntryId
          ? { thinkingDurationsByEntryId: nextThinkingDurations }
          : {}),
        ...(isCurrent
          ? {
              current: null,
              composerDraft: hero?.text ?? "",
              composerImages: hero?.images ?? [],
              sessionModifiedFiles: [],
              ...projectRunState(null, undefined),
            }
          : {}),
      };
    });
    if (isCurrent) useTimelineUiStore.getState().resetTimelineUi();
    if (isCurrent && cur?.worktree) {
      void useWorkspaceStore.getState().setCwd(cur.worktree.projectCwd);
    }
    if (options?.refresh !== false) await get().loadSessionList();
  },

  async clearCurrentSession() {
    const before = get();
    const cur = before.current;
    if (!cur) {
      set({
        composerDraft: "",
        composerImages: [],
        draftPlanMode: false,
        draftGoalObjective: null,
      });
      return null;
    }
    const sid = cur.sessionId;
    const cleared = await api.sessionClear(sid);
    // Avoid overwriting another session if the user switched while clearing.
    if (get().current?.sessionId !== sid) {
      void get().loadSessionList();
      return cleared;
    }
    useAppStore.getState().clearSessionTabs(sid);
    sessionDeltaBuffer.discard(sid);
    useSubagentStore.getState().removeSession(sid);
    historySeq += 1;
    historyBySession.delete(sid);
    disposeBashJobPoller(sid);
    useBashJobsStore.getState().removeSession(sid);
    const removedEntryIds = [
      ...cur.linearEntries.map((e) => e.id),
      ...(before.runStates[sid]?.pendingEntries ?? []).map((e) => e.id),
    ];
    set((s) => {
      const nextRuns = { ...s.runStates };
      const nextUnread = { ...s.unreadCounts };
      const nextAttention = { ...s.taskAttention };
      const nextActive = { ...s.activeRunSessionIds };
      const nextDrafts = removeSessionDraft(s.draftsBySession, sid);
      const queueEdits = { ...s.queueEdits };
      if (sid) delete queueEdits[sid];
      let nextThinkingDurations = s.thinkingDurationsByEntryId;
      for (const entryId of removedEntryIds) {
        if (nextThinkingDurations[entryId] !== undefined) {
          if (nextThinkingDurations === s.thinkingDurationsByEntryId) {
            nextThinkingDurations = { ...s.thinkingDurationsByEntryId };
          }
          delete nextThinkingDurations[entryId];
        }
      }
      delete nextRuns[sid];
      delete nextUnread[sid];
      delete nextAttention[sid];
      delete nextActive[sid];
      return {
        current: cleared,
        runStates: nextRuns,
        unreadCounts: nextUnread,
        taskAttention: nextAttention,
        activeRunSessionIds: nextActive,
        draftsBySession: nextDrafts,
        queueEdits,
        ...(nextThinkingDurations !== s.thinkingDurationsByEntryId
          ? { thinkingDurationsByEntryId: nextThinkingDurations }
          : {}),
        composerDraft: "",
        composerImages: [],
        draftPlanMode: false,
        draftGoalObjective: null,
        sessionModifiedFiles: [],
        ...projectRunState(sid, undefined),
      };
    });
    useTimelineUiStore.getState().resetTimelineUi();
    await get().loadSessionList();
    return cleared;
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

  async switchBranch(targetEntryId, summarizeAbandoned, requiredEntryId) {
    const cur = get().current;
    if (!cur) return;
    const reqSeq = ++openSessionSeq;
    const revision = historyBySession.get(cur.sessionId);
    const loaded = await api.sessionSwitchBranch(
      cur.sessionId,
      targetEntryId,
      summarizeAbandoned,
      requiredEntryId,
    );
    if (
      reqSeq !== openSessionSeq ||
      get().current?.sessionId !== cur.sessionId ||
      loaded.sessionId !== cur.sessionId
    ) return;
    // 切换期间启动的重载也可能读到原分支。若期间还有写入，再同步新分支的历史。
    const needsReload = historyBySession.get(cur.sessionId) !== revision;
    historyBySession.set(cur.sessionId, { seq: ++historySeq, needsReload });
    set((s) => ({
      current: loaded,
      sessionModifiedFiles: extractModifiedFiles(loaded.linearEntries),
      ...updateSessionRun(s, cur.sessionId, () => createEmptyRunState()),
    }));
    useTimelineUiStore.getState().resetTimelineUi();
    void activateSessionWorkspace(loaded);
    if (needsReload) void reloadCurrentSession(cur.sessionId, get, set).catch(() => {});
    return loaded;
  },

  async forkFrom(entryId, draft, worktreeRevision) {
    const cur = get().current;
    if (!cur) return;
    const reqSeq = ++openSessionSeq;
    const loaded = await api.sessionFork(cur.sessionId, entryId, draft ? true : undefined, worktreeRevision);
    if (reqSeq === openSessionSeq) {
      set((s) => {
        const forkDraft = installForkDraft(s.draftsBySession, loaded.sessionId, draft);
        return {
          current: loaded,
          sessionModifiedFiles: extractModifiedFiles(loaded.linearEntries),
          composerDraft: forkDraft.draft.text,
          composerImages: forkDraft.draft.images,
          draftsBySession: forkDraft.draftsBySession,
          ...projectRunState(loaded.sessionId, s.runStates[loaded.sessionId]),
        };
      });
      useTimelineUiStore.getState().resetTimelineUi();
      void activateSessionWorkspace(loaded);
    }
    await get().loadSessionList();
    return loaded;
  },

  async setLabel(targetId, label) {
    const cur = get().current;
    if (!cur) return;
    await api.sessionSetLabel(cur.sessionId, targetId, label);
    if (deletedSessionIds.has(cur.sessionId)) return;
    markHistoryChanged(cur.sessionId);
    const current = get().current;
    if (current?.sessionId !== cur.sessionId) return;
    // 运行中先显示书签，空闲后再同步书签记录推进的活动节点和总条目数。
    const updated = setLoadedSessionEntryLabel(current, targetId, label);
    if (updated !== current) set({ current: updated });
    await reloadCurrentSession(cur.sessionId, get, set);
  },

  async sendPrompt(text, images, mode, onToolFileChanged, expandResources, targetSession) {
    const resolved = targetSession ?? get().current;
    if (!resolved || deletedSessionIds.has(resolved.sessionId)) return;

    const originSessionId = resolved.sessionId;
    const originSessionPath = resolved.sessionPath;
    const originCwd = resolved.cwd;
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
                  compactionNotice: null,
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
      // 插话或追问入队失败时，正在输出的另一个请求仍需接收缓冲中的增量。
      if (effectiveMode === "normal") sessionDeltaBuffer.discard(originSessionId);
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
             ...finishCompactionState(),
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
      void reloadCurrentSession(originSessionId, get, set).catch(() => {});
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
          compactionNotice: null,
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
      void reloadCurrentSession(sessionId, get, set).catch(() => {});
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
          compactionNotice: null,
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
      sessionDeltaBuffer.discard(originSessionId);
      if (deletedSessionIds.has(originSessionId)) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      set((s) =>
        updateSessionRun(
          s,
          originSessionId,
          (rs) => ({
            ...rs,
            isRunning: false,
         ...finishCompactionState(),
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
      void reloadCurrentSession(originSessionId, get, set).catch(() => {});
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
            sessionDeltaBuffer.enqueueInlineBashDelta(originSessionId, ev.delta);
          }
        }
      );
      if (deletedSessionIds.has(originSessionId)) return;
      markHistoryChanged(originSessionId, "append");
      flushSessionDeltas(originSessionId);
      set((s) =>
        updateSessionRun(
          s,
          originSessionId,
          (rs) => ({
            ...appendPendingSessionEntry(rs, entry),
            isRunning: false,
            liveInlineBash: null,
          }),
          (c) => ({
            ...appendLoadedSessionEntry(c, entry),
            activeLeafId: entry.id,
          })
        )
      );
      const ws = useWorkspaceStore.getState();
      if (normalizeWorkspacePathKey(cur.cwd) === normalizeWorkspacePathKey(ws.cwd)) {
        ws.refreshTree().catch(() => {});
        ws.refreshGitDiff().catch(() => {});
      }
    } catch (e) {
      sessionDeltaBuffer.discard(originSessionId);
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
    } finally {
      // 内联命令成功或取消后都没有 runFinished 事件。
      void reloadCurrentSession(originSessionId, get, set).catch(() => {});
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
      sessionDeltaBuffer.discard(originSessionId);
      if (deletedSessionIds.has(originSessionId)) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      set((s) => updateSessionRun(s, originSessionId, (rs) => ({
        ...rs,
        isRunning: false,
        isCompacting: false,
        compactionStartedAt: null,
        compactionProgress: null,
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
      void reloadCurrentSession(originSessionId, get, set).catch(() => {});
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
      const restoredDraft = appendQueuedInputToDraft(draft, restoredText, removed.images);
      return {
        ...updateSessionRun(s, sessionId, (rs) => ({
          ...rs,
          steeringQueue: queueType === "steer" ? rs.steeringQueue.filter((x) => x.id !== itemId) : rs.steeringQueue,
          followUpQueue: queueType === "followUp" ? rs.followUpQueue.filter((x) => x.id !== itemId) : rs.followUpQueue,
        }), (cur) => ({ ...cur, recoveredInputs: cur.recoveredInputs?.filter((item) => item.id !== itemId) })),
        draftsBySession: { ...s.draftsBySession, [sessionId]: restoredDraft },
        ...(active
          ? { composerDraft: restoredDraft.text, composerImages: restoredDraft.images }
          : {}),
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
    if (!cur || curRs?.isRunning || curRs?.isCompacting) return "busy";
    const originSessionId = cur.sessionId;
    let compactionError: string | null = null;
    set((s) =>
      updateSessionRun(s, originSessionId, (rs) => ({
        ...rs,
        ...setSessionCompacting(rs, true, "manual"),
        lastError: null,
      }))
    );
    try {
      await api.sessionCompact(originSessionId, customInstructions, (ev) => {
        if (deletedSessionIds.has(originSessionId)) return;
          if (ev.type === "compactionProgress") {
            set((s) => updateSessionRun(s, originSessionId, (rs) => updateCompactionProgress(rs, ev.progress)));
          } else if (ev.type === "compactionEnd") {
            compactionError = ev.error?.trim() || null;
            set((s) => finishCompaction(s, originSessionId, ev.contextStats, ev.error));
          }
      });
      if (compactionError) throw new Error(compactionError);
      if (deletedSessionIds.has(originSessionId)) return "busy";
      markHistoryChanged(originSessionId);
      await reloadCurrentSession(originSessionId, get, set);
      if (deletedSessionIds.has(originSessionId)) return "busy";
      set((s) => updateSessionRun(s, originSessionId, (rs) => setSessionCompacting(rs, false)));
      return "compacted";
    } catch (e) {
      if (deletedSessionIds.has(originSessionId)) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => ({
          ...setSessionCompacting(rs, false),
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
      ...updateSessionRun(s, cur.sessionId, (rs) => ({ ...rs, lastError: null, lastErrorKind: undefined, lastRunStatus: null })),
      taskAttention: updateTaskAttention(s.taskAttention, cur.sessionId, cur.sessionPath, ["failure"], []),
    }));
  },

  clearCompactionNotice() {
    const cur = get().current;
    if (!cur) {
      set({ compactionNotice: null });
      return;
    }
    set((s) => updateSessionRun(s, cur.sessionId, (rs) => ({ ...rs, compactionNotice: null })));
  },

  dismissCacheWarning() {
    const cur = get().current;
    if (!cur) {
      set({ cacheWarning: null });
      return;
    }
    set((s) => updateSessionRun(s, cur.sessionId, (rs) => ({ ...rs, cacheWarning: null })));
  },
}));

installCurrentSessionTaskAttention(
  (listener) => useSessionStore.subscribe(listener),
  (taskAttention) => useSessionStore.setState({ taskAttention }),
);

installSessionDraftPersistence(useSessionStore, restored.updatedAt);

type StoreSetter = (
  partial: Partial<SessionStoreState> | ((s: SessionStoreState) => Partial<SessionStoreState>)
) => void;

const sessionDeltaBuffer = createSessionDeltaBuffer<SessionLiveState>((sessionId, updater) => {
  useSessionStore.getState().runStates[sessionId]?.live.setState(updater);
});
const { flush: flushSessionDeltas } = sessionDeltaBuffer;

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
    sessionDeltaBuffer.enqueueStreamDelta(originSessionId, "text", ev.contentIndex, ev.delta);
    return;
  }
  if (ev.type === "thinkingDelta") {
    sessionDeltaBuffer.enqueueStreamDelta(originSessionId, "thinking", ev.contentIndex, ev.delta);
    return;
  }
  if (ev.type === "toolCallArgsDelta") {
    sessionDeltaBuffer.enqueueStreamDelta(originSessionId, "toolArgs", ev.contentIndex, ev.partialJson);
    return;
  }
  if (ev.type === "toolExecOutputDelta") {
    sessionDeltaBuffer.enqueueToolOutputDelta(originSessionId, ev.toolCallId, ev.chunk);
    return;
  }

  // Synchronously flush buffered deltas before any structural/boundary event to preserve strict ordering.
  flushSessionDeltas(originSessionId);
  if (ev.type === "messageEnd" || ev.type === "retrying" || ev.type === "runFinished") {
    sessionDeltaBuffer.discard(originSessionId);
  }
  const updateAttention = (kinds: TaskReminderTarget["kind"][], items: TaskReminderItem[]) => set((s) => ({
    taskAttention: updateTaskAttention(s.taskAttention, originSessionId, originSessionPath, kinds, items),
  }));

  switch (ev.type) {
    case "runStarted":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => startSessionRun(rs, ev.runId, Date.now()))
      );
      break;

    case "turnStarted":
      set((s) =>
        updateSessionRun(s, originSessionId, startSessionTurn)
      );
      break;

    case "messageStart":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => startAssistantMessage(rs, ev.entryId, Date.now()))
      );
      break;

    case "thinkingStart":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => startThinkingSegment(rs, ev.contentIndex, Date.now()))
      );
      break;

    case "toolCallStart":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => startToolCall(
          rs,
          ev.contentIndex,
          ev.toolCallId,
          ev.toolName,
          Date.now(),
        ))
      );
      break;

    case "toolCallReady":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => readyToolCall(rs, ev.toolCallId, ev.arguments))
      );
      break;

    case "toolExecStart":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => startToolExecution(
          rs,
          ev.toolCallId,
          ev.toolName,
          Date.now(),
        ))
      );
      break;

    case "toolExecEnd": {
      const fileChangingTool =
        ev.toolName === "bash" ||
        toolModifiedPaths(ev.toolName, ev.isError, ev.result.details).length > 0;
      if (fileChangingTool) {
        const activeWs = useWorkspaceStore.getState().cwd;
        if (normalizeWorkspacePathKey(originCwd) === normalizeWorkspacePathKey(activeWs)) {
          onToolFileChanged?.();
        }
      }
      const syntheticToolResultEntry = createToolResultEntry(ev);
      set((s) =>
        updateSessionRun(
          s,
          originSessionId,
          (rs) => finishToolExecution(rs, ev, syntheticToolResultEntry),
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
        const finished = finishAssistantMessage(
          readRun(s.runStates[originSessionId]),
          s.current?.sessionId === originSessionId ? s.current : undefined,
          s.thinkingDurationsByEntryId,
          ev,
          Date.now(),
          new Date().toISOString(),
        );
        return {
          ...updateSessionRun(
            s,
            originSessionId,
            () => finished.runState,
            (current) => finished.current ?? current,
          ),
          ...(finished.thinkingDurationsByEntryId !== s.thinkingDurationsByEntryId && {
            thinkingDurationsByEntryId: finished.thinkingDurationsByEntryId,
          }),
        };
      });
      break;

    case "queueUpdated":
      set((s) =>
        updateSessionRun(
          s,
          originSessionId,
          (rs) => replaceSessionQueues(rs, ev.steering, ev.followUp),
          (cur) => ({ ...cur, recoveredInputs: ev.recovered }),
        )
      );
      break;

    case "retrying":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => retrySessionRun(
          rs,
          ev.attempt,
          ev.maxAttempts,
          ev.delayMs,
        ))
      );
      break;

    case "compactionStart":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => ({
          ...setSessionCompacting(rs, true, ev.reason),
          compactionNotice: null,
        }))
      );
      break;

    case "compactionProgress":
      set((s) => updateSessionRun(s, originSessionId, (rs) => updateCompactionProgress(rs, ev.progress)));
      break;

    case "compactionEnd":
      set((s) => finishCompaction(s, originSessionId, ev.contextStats, ev.error));
      break;

    case "cacheWarning":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => ({
          ...rs,
          cacheWarning: { kind: ev.kind, message: ev.message },
        }))
      );
      break;

    case "planModeChanged":
      set((s) =>
        updateSessionRun(
          s,
          originSessionId,
          (rs) => updatePlanMode(rs, ev.planMode),
          (c) => ({ ...c, planMode: ev.planMode })
        )
      );
      break;

    case "planReviewRequested":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => applySessionInteractionEvent(rs, ev, originSessionId))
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
        updateSessionRun(s, originSessionId, (rs) => applySessionInteractionEvent(rs, ev, originSessionId))
      );
      break;

    case "toolApprovalRequested":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => applySessionInteractionEvent(rs, ev, originSessionId))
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
        updateSessionRun(s, originSessionId, (rs) => applySessionInteractionEvent(rs, ev, originSessionId))
      );
      break;

    case "computerUseStatus":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => applyComputerUseStatus(rs, ev))
      );
      void api.computerUseOverlayUpdate({ sessionId: originSessionId, ...ev }).catch(() => {});
      break;

    case "userQuestionRequested":
    case "userQuestionResolved":
      set((s) =>
        updateSessionRun(s, originSessionId, (rs) => applySessionInteractionEvent(rs, ev, originSessionId))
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

    case "todoListUpdated":
      set((s) =>
        s.current?.sessionId === originSessionId
          ? { current: { ...s.current, todoList: ev.todos } }
          : {}
      );
      break;

    case "goalUpdated":
    case "timelineUpdated":
    case "teamUpdated": {
      const current = get().current;
      if (current?.sessionId !== originSessionId) {
        const { kind, items } = sessionWorkspaceAttention(ev);
        updateAttention([kind], items);
        break;
      }
      const updated = applySessionWorkspaceEvent(current, ev);
      set({ current: updated.current });
      break;
    }

    case "subagentUpdated":
      useSubagentStore.getState().updateSubagentTree(originSessionId, {
        rootSessionId: ev.rootSessionId,
        running: ev.running,
        limit: ev.limit,
        subagents: ev.subagents,
      });
      break;

    case "subagentInboxAppended":
    case "userMessageAppended":
      set((s) =>
        updateSessionRun(
          s,
          originSessionId,
          (rs) => appendPendingSessionEntry(rs, ev.entry),
          (current) => appendLoadedSessionEntry(current, ev.entry),
        )
      );
      break;

    case "sessionRenamed":
      set((s) => renameSessionInState(s, ev.sessionId, ev.name));
      break;

    case "runFinished": {
      markHistoryChanged(originSessionId);
      const errMsg = ev.status === "error" ? ev.error || "Agent run failed" : null;
      const isBg = get().current?.sessionId !== originSessionId;
      set((s) => {
        const updated = updateSessionRun(s, originSessionId, (rs) =>
          finishSessionRun(rs, ev.runId, ev.status, errMsg, ev.errorKind)
        );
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
      void reloadCurrentSession(originSessionId, get, set).catch(() => {});
      {
        const ws = useWorkspaceStore.getState();
        if (normalizeWorkspacePathKey(originCwd) === normalizeWorkspacePathKey(ws.cwd)) {
          ws.refreshTree().catch(() => {});
          ws.refreshGitDiff().catch(() => {});
        }
      }
      get().loadSessionList().catch(() => {});
      useSubagentStore.getState().refreshSubagentTree(originSessionId).catch(() => {});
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
      updateAttention([...RUN_TASK_KINDS], runTaskAttentionItems(run));
      break;
    }
  }
}

function extractModifiedFiles(entries: DisplayEntry[]): string[] {
  const files = new Set<string>();
  for (const e of entries) {
    if (e.kind !== "message" || e.message.role !== "toolResult") continue;
    for (const path of toolModifiedPaths(e.message.toolName, e.message.isError, e.message.details)) {
      files.add(path);
    }
  }
  return Array.from(files);
}
