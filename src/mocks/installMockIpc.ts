// Browser-only IPC mock. Loaded from main.tsx when VITE_MOCK_IPC=1; never bundled otherwise.
// Every command in src/lib/tauri.ts resolves here; unknown commands warn and resolve null so the
// UI stays up instead of white-screening.
import { invoke } from "@tauri-apps/api/core";
import { emit as emitTauriEvent } from "@tauri-apps/api/event";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { isBackgroundJobNotice, normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import { queuedEntry } from "@/lib/chatTurns";
import { isBuiltinPluginId, setBuiltinPluginEnabled, type PluginRuntimeStatus, type PluginUpgradeInfo } from "@/lib/plugins";
import type { NavigationRequest, NavigationResult, PullRequestLookup, RunReport, SessionSearchFilters, TaskArtifactEdit, TaskArtifactLink, TaskArtifacts, TaskEvidence, TaskEvidenceTarget } from "@/types/ipc";
import { appendTraceEvent, type TraceRow } from "@/lib/runTrace";
import type {
  AgentStreamEvent,
  BashJobSnapshot,
  BashJobSummary,
  ComputerUseFallbackReason,
  ComputerUseAuthorization,
  ComputerUseStatusEvent,
  ComputerUseStatusMode,
  ComputerUseStatusPhase,
  DiffHunk,
  DisplayEntry,
  GitFileDiff,
  GitWorkspaceDiff,
  ImageAttachment,
  McpNotification,
  McpServerConfig,
  McpState,
  McpToolExposure,
  ModelFingerprint,
  QueuedInput,
  PurgeOverview,
  SearchEngineHealth,
  PurgeSettingsPatch,
  ContextStats,
  SessionLoadedState,
  SessionPurgeState,
  TerminalEvent,
  TodoItem,
  ToolResultContentPart,
  TrayRunStatus,
  UiPreferences,
  UserQuestion,
  UserQuestionReply,
  UserQuestionResult,
} from "@/types/ipc";
import {
  FILE_TREE,
  GIT_DIFF,
  LANDSCAPE_PNG,
  PORTRAIT_PNG,
  MOCK_CWD,
  MOCK_MODEL,
  MOCK_PROVIDER,
  buildConfig,
  buildSession,
  buildSessionList,
  readMockParams,
} from "./fixtures";

type ChannelRef = { id: number };

/** Test hooks: every invoked command in order, and how many agent runs are still streaming. */
interface MockProbe {
  scenario: string;
  theme: string;
  calls: string[];
  approvalDecisions?: Array<{ approved: boolean; feedback?: string; observationId?: string; allowForSession?: boolean }>;
  computerObservationStops?: Array<{ sessionId: string; runId: string; taskId: string }>;
  stopObservationDelayMs?: number;
  emitAgentEvent?: (sessionId: string, event: AgentStreamEvent) => boolean;
  pluginConfigChanges?: unknown[];
  copiedImage?: string;
  activeRuns: number;
  beforeReply?: Promise<void>;
  afterCompaction?: Promise<void>;
  turnRenders?: Record<string, number>;
  notifications?: Array<{ title: string; body?: string; extra?: Record<string, unknown> }>;
  updateVersion?: string;
  updateDownloadedVersion?: string;
  updateInstalledVersion?: string;
  downloadFailureVersion?: string;
  failAuthSaveOnce?: boolean;
  beforeFingerprintResult?: Promise<void>;
  fingerprintOutcome?: ModelFingerprint["grade"] | "error" | "retryExhausted" | "rateLimited";
  fingerprintVersion?: string;
  referenceOutcome?: "updated" | "failed";
  externalGitDiff?: GitWorkspaceDiff;
  openedInIde?: { path: string; ideId: string };
  openedFile?: { action: "browser" | "default" | "reveal"; path: string };
}

declare global {
  interface Window {
    __TAURI_INTERNALS__: { runCallback: (id: number, data: unknown) => void };
    __PRAGENT_MOCK__?: MockProbe;
  }
}

// 只有审批卡回归用例会显式模拟服务端的 toolApprovalRequested 事件。
const MOCK_TOOL_APPROVAL = new URLSearchParams(window.location.search).has("toolApproval");
// `?speed=slow` stretches streaming ~10x so tests can scroll mid-run.
const SPEED = new URLSearchParams(window.location.search).get("speed") === "slow" ? 10 : 1;
// `?waitStall=<ms>` holds the model silent for that long before the first token, so the
// "no response yet" hint and its clear-on-first-output behaviour can be exercised.
const WAIT_STALL_MS = (() => {
  const raw = Number(new URLSearchParams(window.location.search).get("waitStall"));
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
})();

/** Send ordered messages through a Tauri Channel the way the Rust side does. */
function channelSender(ch: ChannelRef) {
  let index = 0;
  return {
    send(message: unknown) {
      window.__TAURI_INTERNALS__.runCallback(ch.id, { index: index++, message });
    },
    end() {
      window.__TAURI_INTERNALS__.runCallback(ch.id, { index: index++, end: true });
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms * SPEED));
const MOCK_STAGED_ROOT = "E:/demo/pragent-attachments";
function mockStagedKey(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
type MockApprovalDecision = { approved: boolean; allowForSession: boolean; feedback?: string };
type MockApprovalOutcome = MockApprovalDecision | "aborted";
const pendingApprovals = new Map<string, {
  sessionId: string;
  observationId?: string;
  resolve: (outcome: MockApprovalOutcome) => void;
}>();
const abortedMockSessions = new Set<string>();
const pendingQuestions = new Map<string, {
  runId: string;
  requestId: string;
  respond: (reply: UserQuestionReply | "aborted") => void;
}>();
let runSeq = 0;
let approvalSeq = 0;
interface MockComputerState {
  taskId: string;
  seq: number;
  mode: ComputerUseStatusMode;
  phase: ComputerUseStatusPhase;
  observing: boolean;
  provider: string;
  modelId: string;
  windowLabel?: string;
  reason?: ComputerUseFallbackReason;
  observationStopped?: boolean;
}
interface MockRun {
  runId: string;
  items: QueuedInput[];
  emit: (event: AgentStreamEvent) => void;
  computer?: MockComputerState;
  emitComputer?: (patch?: Partial<Omit<MockComputerState, "taskId" | "seq">>) => void;
  onComputerSteer?: () => void;
}
const mockRuns = new Map<string, MockRun>();

const mockRecovered = new Map<string, QueuedInput[]>();
let mockActiveSession: SessionLoadedState | null = null;

/**
 * Prompt purge mirrors the backend: the switch lives on the session object, so enabling
 * it in one conversation never affects another. The prompt itself is always the built-in
 * full persona, hence a fixed character count.
 */
const MOCK_PURGE_PERSONA_CHARS = 20969;

function buildMockPurgeOverview(
  session?: { sessionId: string; purge?: SessionPurgeState } | null
): PurgeOverview {
  return {
    sessionId: session?.sessionId ?? null,
    // Copy: callers compare identity (zustand selectors), and the live session object is
    // mutated in place, so handing out its reference would hide the change.
    purge: session ? { ...(session.purge ?? { enabled: false, mode: "strict" }) } : null,
    personaChars: MOCK_PURGE_PERSONA_CHARS,
  };
}

function emitMockQueue(sessionId: string, run: NonNullable<ReturnType<typeof mockRuns.get>>) {
  run.emit({
    type: "queueUpdated",
    steering: run.items.filter((item) => item.mode === "steer"),
    followUp: run.items.filter((item) => item.mode === "followUp"),
    recovered: mockRecovered.get(sessionId),
  });
}

function mockDeniedResult(toolName: string, feedback?: string) {
  const note = feedback?.trim();
  return {
    text: note
      ? `User denied \`${toolName}\` execution. Feedback: ${note}`
      : `User denied \`${toolName}\` execution.`,
    details: toolName.startsWith("computer_") ? { status: "denied" } : undefined,
  };
}

async function streamReply(
  sessionId: string,
  text: string,
  ch: ChannelRef,
  save: (entries: DisplayEntry[]) => void,
  initial?: DisplayEntry,
  /**
   * Whether `initial` should also be announced to the transcript.
   *
   * A normal prompt (or a retry) already has its user bubble from the optimistic entry or
   * from the existing history, so re-announcing it renders the same message twice. Recovered
   * inputs are the exception: nothing represents them until this event arrives.
   */
  announceInitial = true,
  onAutoCompaction?: () => AgentStreamEvent,
) {
  const out = channelSender(ch);
  const runId = `run-${++runSeq}`;
  abortedMockSessions.delete(sessionId);
  const startedAt = performance.now();
  // When the run starts from an already persisted user message (retry/recovered),
  // that message is the only user entry; synthetic per-run twins must not survive.
  const persist = (entries: DisplayEntry[]) => {
    if (!initial) {
      save(entries);
      return;
    }
    save([
      initial,
      ...entries.filter((entry) =>
        !(entry.kind === "message" && entry.message.role === "user" && entry.id === `${entryId}-user`)),
    ]);
  };
  let rows: TraceRow[] = [];
  const emit = (ev: AgentStreamEvent) => {
    rows = appendTraceEvent(rows, ev, Math.round(performance.now() - startedAt));
    if (ev.type === "runFinished") {
      mockRunReports.set(sessionId, { schemaVersion: 1, appVersion: "0.4.10", runId, protocol: "anthropic-messages", errorKind: ev.errorKind ?? null, droppedRows: 0, rows });
    }
    out.send(ev);
  };
  const run: MockRun = { runId, items: [] as QueuedInput[], emit };
  mockRuns.set(sessionId, run);
  const requestApproval = async (
    id: string,
    name: string,
    args: Record<string, unknown>,
    extra: {
      windowLabel?: string;
      observationId?: string;
      computerAuthorization?: ComputerUseAuthorization;
    } = {},
  ): Promise<MockApprovalOutcome> => {
    const approvalId = `approval-${++approvalSeq}`;
    emit({
      type: "toolApprovalRequested", approvalId, toolCallId: id, toolName: name, arguments: args,
      windowLabel: extra.windowLabel, observationId: extra.observationId,
      ...(extra.computerAuthorization ? { computerAuthorization: extra.computerAuthorization } : {}),
    });
    const decision = await new Promise<MockApprovalOutcome>((resolve) => {
      pendingApprovals.set(approvalId, { sessionId, observationId: extra.observationId, resolve });
    });
    emit({ type: "toolApprovalResolved", approvalId, approved: decision !== "aborted" && decision.approved });
    return decision;
  };
  const entryId = `live-${runSeq}`;
  const toolCallId = `live-call-${runSeq}`;
  const wantsBash = /审批|approve|bash/i.test(text);
  const holdAfterSteer = text === "测试插队保持过程展开";
  // 与 runner 的消费顺序一致。一次接手全部插话，否则只取队首的一条追问。
  const replyToQueue = async () => {
    let turnIndex = 0;
    while (run.items.length && !abortedMockSessions.has(sessionId)) {
      const steering = run.items.filter((item) => item.mode === "steer");
      const batch = steering.length ? steering : run.items.splice(0, 1);
      if (steering.length) run.items = run.items.filter((item) => item.mode !== "steer");
      const prompts = batch.map(queuedEntry);
      save(prompts);
      for (const entry of prompts) emit({ type: "userMessageAppended", entry });
      emitMockQueue(sessionId, run);

      const id = `${entryId}-reply-${++turnIndex}`;
      emit({ type: "turnStarted", turnIndex });
      emit({ type: "messageStart", entryId: id, role: "assistant" });
      await sleep(holdAfterSteer ? 1_000 : 120);
      const answer = `已收到「${batch[batch.length - 1].text.slice(0, 40)}」。`;
      emit({ type: "textDelta", contentIndex: 0, delta: answer });
      emit({ type: "messageEnd", entryId: id, stopReason: "stop", api: "anthropic-messages", provider: MOCK_PROVIDER, modelId: MOCK_MODEL });
      save([{ kind: "message", id, timestamp: new Date().toISOString(), message: {
        role: "assistant", timestamp: Date.now(), content: [{ type: "text", text: answer }],
        stopReason: "stop", api: "anthropic-messages", provider: MOCK_PROVIDER, model: MOCK_MODEL,
      } }]);
    }
    if (run.items.length) {
      mockRecovered.set(sessionId, [...(mockRecovered.get(sessionId) ?? []), ...run.items.splice(0)]);
      emitMockQueue(sessionId, run);
    }
  };
  const probe = window.__PRAGENT_MOCK__!;
  probe.activeRuns++;

  await sleep(30);
  emit({ type: "runStarted", sessionId, runId });
  if (initial && announceInitial) emit({ type: "userMessageAppended", entry: initial });
  emit({ type: "turnStarted", turnIndex: 0 });
  if (onAutoCompaction) {
    emit({ type: "compactionStart", reason: "auto" });
    emit(onAutoCompaction());
    await probe.afterCompaction;
  }
  emit({ type: "messageStart", entryId, role: "assistant" });
  if (probe.beforeReply) await probe.beforeReply;
  // Raw milliseconds (not `sleep`): the stall models provider latency, not UI pacing.
  if (WAIT_STALL_MS > 0) await new Promise<void>((resolve) => setTimeout(resolve, WAIT_STALL_MS));
  if (text === "测试运行失败") {
    persist([]);
    mockRuns.delete(sessionId);
    emit({ type: "runFinished", sessionId, runId, status: "error", error: "测试运行失败详情", errorKind: "provider" });
    out.end();
    probe.activeRuns--;
    return;
  }
  if (isBackgroundJobNotice(text)) {
    // 内部通知里的 bash 作业 ID 不是新的命令请求，直接保存最终回复，避免回显通知正文。
    const reply = "已收到后台进程的结束通知。这是浏览器 mock 的流式回复。";
    const timestamp = Date.now();
    emit({ type: "textDelta", contentIndex: 0, delta: reply });
    emit({ type: "messageEnd", entryId, stopReason: "stop", api: "anthropic-messages", provider: MOCK_PROVIDER, modelId: MOCK_MODEL });
    persist([{ kind: "message", id: entryId, timestamp: new Date(timestamp).toISOString(), message: {
      role: "assistant", timestamp, content: [{ type: "text", text: reply }],
      stopReason: "stop", api: "anthropic-messages", provider: MOCK_PROVIDER, model: MOCK_MODEL,
    } }]);
    await replyToQueue();
    mockRuns.delete(sessionId);
    emit({ type: "runFinished", sessionId, runId, status: "completed" });
    out.end();
    probe.activeRuns--;
    return;
  }
  if (text === "测试多步MCP合并") {
    const step1Calls = [
      { id: `${toolCallId}-1`, name: "mcp__ssh__execute_command", args: { command: "ls -la /app" }, out: "docker-compose.yml" },
      { id: `${toolCallId}-2`, name: "mcp__ssh__start_background_command", args: { command: "docker ps" }, out: "job_123" },
      { id: `${toolCallId}-3`, name: "mcp__ssh__get_background_command", args: { job_id: "job_123" }, out: "healthy" },
    ];
    const timestamp1 = Date.now();
    const iso1 = new Date(timestamp1).toISOString();
    emit({ type: "messageStart", entryId, role: "assistant" });
    step1Calls.forEach((c, idx) => {
      emit({ type: "toolCallStart", contentIndex: idx, toolCallId: c.id, toolName: c.name });
      emit({ type: "toolCallReady", toolCallId: c.id, toolName: c.name, arguments: c.args });
    });
    emit({ type: "messageEnd", entryId, stopReason: "toolUse", api: "anthropic-messages", provider: MOCK_PROVIDER, modelId: MOCK_MODEL });
    for (const c of step1Calls) {
      emit({ type: "toolExecStart", toolCallId: c.id, toolName: c.name });
      emit({ type: "toolExecEnd", toolCallId: c.id, toolName: c.name, isError: false, durationMs: 420, result: { content: [{ type: "text", text: c.out }] } });
    }
    await sleep(80);
    const liveCallId = `${toolCallId}-4`;
    const liveCmd = "ps -eo pid,etime,cmd | grep docker";
    const entry2Id = `${entryId}-step2`;
    emit({ type: "messageStart", entryId: entry2Id, role: "assistant" });
    emit({ type: "thinkingDelta", contentIndex: 0, delta: "正在核对容器进程与端口占用情况：\n\n1. 先通过 SSH 查看 docker 运行中的容器；\n2. 确认进程启动参数与健康状态，再给出最终汇总。" });
    await sleep(320);
    emit({ type: "toolCallStart", contentIndex: 1, toolCallId: liveCallId, toolName: "mcp__ssh__execute_command" });
    emit({ type: "toolCallReady", toolCallId: liveCallId, toolName: "mcp__ssh__execute_command", arguments: { command: liveCmd } });
    emit({ type: "toolExecStart", toolCallId: liveCallId, toolName: "mcp__ssh__execute_command" });
    await sleep(650);
    emit({ type: "toolExecEnd", toolCallId: liveCallId, toolName: "mcp__ssh__execute_command", isError: false, durationMs: 650, result: { content: [{ type: "text", text: "101 02:10 dockerd" }] } });
    emit({ type: "textDelta", contentIndex: 2, delta: "服务进程正常运行中。" });
    emit({ type: "messageEnd", entryId: entry2Id, stopReason: "stop", api: "anthropic-messages", provider: MOCK_PROVIDER, modelId: MOCK_MODEL });

    const timestamp2 = Date.now();
    const iso2 = new Date(timestamp2).toISOString();
    persist([
      { kind: "message", id: `${entryId}-user`, timestamp: iso1,
        message: { role: "user", timestamp: timestamp1, content: [{ type: "text", text }] } },
      { kind: "message", id: entryId, timestamp: iso1, message: {
        role: "assistant",
        content: step1Calls.map((c) => ({ type: "toolCall" as const, id: c.id, name: c.name, arguments: c.args as Record<string, unknown> })),
        timestamp: timestamp1, stopReason: "toolUse", api: "anthropic-messages", provider: MOCK_PROVIDER, model: MOCK_MODEL,
      } },
      ...step1Calls.map((c, idx) => ({
        kind: "message" as const,
        id: `${entryId}-res-${idx}`,
        timestamp: iso1,
        message: { role: "toolResult" as const, toolCallId: c.id, toolName: c.name, content: [{ type: "text" as const, text: c.out }], isError: false, timestamp: timestamp1 },
      })),
      { kind: "message", id: entry2Id, timestamp: iso2, message: {
        role: "assistant",
        content: [
          { type: "toolCall" as const, id: liveCallId, name: "mcp__ssh__execute_command", arguments: { command: liveCmd } },
          { type: "text" as const, text: "服务进程正常运行中。" },
        ],
        timestamp: timestamp2, stopReason: "stop", api: "anthropic-messages", provider: MOCK_PROVIDER, model: MOCK_MODEL,
      } },
      { kind: "message", id: `${entry2Id}-res`, timestamp: iso2,
        message: { role: "toolResult", toolCallId: liveCallId, toolName: "mcp__ssh__execute_command", content: [{ type: "text", text: "101 02:10 dockerd" }], isError: false, timestamp: timestamp2 } },
    ]);
    mockRuns.delete(sessionId);
    emit({ type: "runFinished", sessionId, runId, status: "completed" });
    out.end();
    probe.activeRuns--;
    return;
  }
  if (text === "测试文件右键菜单") {
    const reply = "打开 [HTML 报告](docs/report.html) 或 [样式表](docs/theme.css)，行内文件 `docs/note.md` 和 `docs/轻量报告.HTM` 也可用，源码 [Composer.tsx](src/components/chat/Composer.tsx) 仅在文件页预览。";
    const timestamp = Date.now();
    const isoTime = new Date(timestamp).toISOString();
    emit({ type: "messageStart", entryId, role: "assistant" });
    emit({ type: "textDelta", contentIndex: 0, delta: reply });
    emit({ type: "messageEnd", entryId, stopReason: "stop", api: "anthropic-messages", provider: MOCK_PROVIDER, modelId: MOCK_MODEL });
    persist([
      { kind: "message", id: `${entryId}-user`, timestamp: isoTime,
        message: { role: "user", timestamp, content: [{ type: "text", text }] } },
      { kind: "message", id: entryId, timestamp: isoTime,
        message: { role: "assistant", content: [{ type: "text", text: reply }], timestamp, stopReason: "stop", api: "anthropic-messages", provider: MOCK_PROVIDER, model: MOCK_MODEL } },
    ]);
    mockRuns.delete(sessionId);
    emit({ type: "runFinished", sessionId, runId, status: "completed" });
    out.end();
    probe.activeRuns--;
    return;
  }
  if (text === "测试文档预览") {
    const reply = "`go vet` 无告警，全部包测试通过，文档（README + `docs/workflow.md` 7.9 节 + docs/guide.md）已更新，另见 CHANGELOG.md。";
    const timestamp = Date.now();
    const isoTime = new Date(timestamp).toISOString();
    emit({ type: "messageStart", entryId, role: "assistant" });
    emit({ type: "textDelta", contentIndex: 0, delta: reply });
    emit({ type: "messageEnd", entryId, stopReason: "stop", api: "anthropic-messages", provider: MOCK_PROVIDER, modelId: MOCK_MODEL });
    persist([
      { kind: "message", id: `${entryId}-user`, timestamp: isoTime,
        message: { role: "user", timestamp, content: [{ type: "text", text }] } },
      { kind: "message", id: entryId, timestamp: isoTime,
        message: { role: "assistant", content: [{ type: "text", text: reply }], timestamp, stopReason: "stop", api: "anthropic-messages", provider: MOCK_PROVIDER, model: MOCK_MODEL } },
    ]);
    mockRuns.delete(sessionId);
    emit({ type: "runFinished", sessionId, runId, status: "completed" });
    out.end();
    probe.activeRuns--;
    return;
  }
  if (text === "测试命令标题" || text === "测试智能上下文") {
    const cmdArgs = { description: "查找代理工具/池", command: "rg -n proxy src/" };
    emit({ type: "toolCallStart", contentIndex: 0, toolCallId, toolName: "bash" });
    emit({ type: "toolCallReady", toolCallId, toolName: "bash", arguments: cmdArgs });
    emit({ type: "messageEnd", entryId, stopReason: "toolUse", api: "anthropic-messages", provider: MOCK_PROVIDER, modelId: MOCK_MODEL });
    emit({ type: "toolExecStart", toolCallId, toolName: "bash" });
    await sleep(350);
    const sample = "src/proxy.ts:1:proxyPool";
    const outText = text === "测试智能上下文" ? `${sample}\n${"test log\n".repeat(2400)}` : sample;
    const details = {
      exitCode: 0,
      smartContext: text === "测试智能上下文"
        ? { id: "r_mock_log", originalBytes: outText.length, previewBytes: 4096, indexedBytes: outText.length }
        : undefined,
    };
    const timestamp = Date.now();
    const isoTime = new Date(timestamp).toISOString();
    persist([
      { kind: "message", id: `${entryId}-user`, timestamp: isoTime,
        message: { role: "user", timestamp, content: [{ type: "text", text }] } },
      { kind: "message", id: entryId, timestamp: isoTime, message: {
        role: "assistant", content: [{ type: "toolCall", id: toolCallId, name: "bash", arguments: cmdArgs }],
        timestamp, stopReason: "toolUse", api: "anthropic-messages", provider: MOCK_PROVIDER, model: MOCK_MODEL,
      } },
      { kind: "message", id: `${entryId}-result`, timestamp: isoTime,
        message: { role: "toolResult", toolCallId, toolName: "bash", content: [{ type: "text", text: outText }], details, isError: false, timestamp } },
      { kind: "message", id: `${entryId}-final`, timestamp: isoTime, message: {
        role: "assistant", content: [{ type: "text", text: "已找到代理相关定义。" }],
        timestamp, stopReason: "stop", api: "anthropic-messages", provider: MOCK_PROVIDER, model: MOCK_MODEL,
      } },
    ]);
    emit({ type: "toolExecEnd", toolCallId, toolName: "bash", isError: false, durationMs: 350, result: { content: [{ type: "text", text: outText }], details } });
    mockRuns.delete(sessionId);
    emit({ type: "runFinished", sessionId, runId, status: "completed" });
    out.end();
    probe.activeRuns--;
    return;
  }
  if (text === "测试待办清单" || text === "清空待办清单" || text === "完成待办清单") {
    const timestamp = Date.now();
    const isoTime = new Date(timestamp).toISOString();
    const allDone = text === "完成待办清单";
    const todos: TodoItem[] = text === "清空待办清单" ? [] : [
      { id: "inspect", content: "梳理现有对话与停靠条布局", status: "completed" },
      { id: "edit", content: "实现内置 todoList 停靠条与工具卡片", status: allDone ? "completed" : "in_progress" },
      { id: "verify", content: "补充测试并运行验证", status: allDone ? "completed" : "pending" },
    ];
    const args = { todos };
    const details = { todoList: { todos } };
    const content = [{ type: "text" as const, text: JSON.stringify({ todos }) }];
    const toolName = "todo_write";
    if (mockActiveSession?.sessionId === sessionId) {
      mockActiveSession.todoList = todos;
    }
    emit({ type: "toolCallStart", contentIndex: 0, toolCallId, toolName });
    emit({ type: "toolCallReady", toolCallId, toolName, arguments: args });
    emit({ type: "messageEnd", entryId, stopReason: "toolUse", api: "anthropic-messages", provider: MOCK_PROVIDER, modelId: MOCK_MODEL });
    emit({ type: "toolExecStart", toolCallId, toolName });
    await sleep(120);
    emit({ type: "todoListUpdated", todos });
    emit({ type: "toolExecEnd", toolCallId, toolName, isError: false, durationMs: 120, result: { content, details } });
    persist([
      { kind: "message", id: `${entryId}-user`, timestamp: isoTime,
        message: { role: "user", timestamp, content: [{ type: "text", text }] } },
      { kind: "message", id: entryId, timestamp: isoTime, message: {
        role: "assistant", content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: args }],
        timestamp, stopReason: "toolUse", api: "anthropic-messages", provider: MOCK_PROVIDER, model: MOCK_MODEL,
      } },
      { kind: "message", id: `${entryId}-result`, timestamp: isoTime,
        message: { role: "toolResult", toolCallId, toolName, content, details, isError: false, timestamp } },
    ]);
    mockRuns.delete(sessionId);
    emit({ type: "runFinished", sessionId, runId, status: "completed" });
    out.end();
    probe.activeRuns--;
    return;
  }
  if (text.startsWith("测试问答")) {
    if (text.includes("延迟")) await sleep(300);
    const question: UserQuestion = {
      question: "这次变更优先兼容还是精简？",
      options: text.includes("纯文字") ? [] : [
        { id: "compat", label: "保持兼容" },
        { id: "simplify", label: "优先精简", description: "允许调整旧入口。" },
      ],
      ...(text.includes("多选") ? { multiSelect: true } : {}),
    };
    const toolName = "ask_user";
    const timestamp = Date.now();
    const isoTime = new Date(timestamp).toISOString();
    const requestId = `question-${runId}`;
    const argumentsObj = { ...question };
    emit({ type: "toolCallStart", contentIndex: 0, toolCallId, toolName });
    emit({ type: "toolCallReady", toolCallId, toolName, arguments: argumentsObj });
    emit({ type: "messageEnd", entryId, stopReason: "toolUse", api: "anthropic-messages", provider: MOCK_PROVIDER, modelId: MOCK_MODEL });
    emit({ type: "toolExecStart", toolCallId, toolName });
    const response = new Promise<UserQuestionReply | "aborted">((respond) => {
      pendingQuestions.set(sessionId, { runId, requestId, respond });
    });
    emit({ type: "userQuestionRequested", runId, requestId, question });
    const reply = await response;
    emit({ type: "userQuestionResolved", runId, requestId });
    const aborted = reply === "aborted";
    const userQuestion: UserQuestionResult | undefined = aborted ? undefined : reply.type === "cancel"
      ? { status: "cancelled" }
      : (() => {
          const optionIds = reply.optionIds ?? (reply.optionId ? [reply.optionId] : []);
          const optionLabels = optionIds.flatMap((id) => {
            const option = question.options.find((item) => item.id === id);
            return option ? [option.label] : [];
          });
          return {
            status: "answered" as const,
            optionId: optionIds[0] ?? null,
            optionLabel: optionLabels[0] ?? null,
            optionIds,
            optionLabels,
            text: reply.text ?? null,
          };
        })();
    const details = userQuestion ? { userQuestion } : undefined;
    const content = [{ type: "text" as const, text: aborted ? "Operation aborted" : JSON.stringify(userQuestion) }];
    persist([
      { kind: "message", id: `${entryId}-user`, timestamp: isoTime,
        message: { role: "user", timestamp, content: [{ type: "text", text }] } },
      { kind: "message", id: entryId, timestamp: isoTime, message: {
        role: "assistant", content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: argumentsObj }],
        timestamp, stopReason: "toolUse", api: "anthropic-messages", provider: MOCK_PROVIDER, model: MOCK_MODEL,
      } },
      { kind: "message", id: `${entryId}-result`, timestamp: isoTime,
        message: { role: "toolResult", toolCallId, toolName, content, details, isError: aborted, timestamp } },
    ]);
    emit({ type: "toolExecEnd", toolCallId, toolName, isError: aborted, durationMs: 200, result: { content, details } });
    await replyToQueue();
    mockRuns.delete(sessionId);
    emit({ type: "runFinished", sessionId, runId, status: aborted ? "aborted" : "completed" });
    out.end();
    probe.activeRuns--;
    return;
  }
  const computerCommand = /^\/computer(?:\s|$)/u.exec(text);
  const desktopTask = computerCommand ? text.slice(computerCommand[0].length).trim() : text;
  if (desktopTask.startsWith("测试桌面")) {
    type Step = {
      name: "computer_windows" | "computer_observe" | "computer_inspect" | "computer_click" | "computer_scroll" | "computer_type" | "computer_drag" | "computer_key";
      args: Record<string, unknown>;
      content: ToolResultContentPart[];
      details?: Record<string, unknown>;
      observationId?: string;
    };
    const windowToken = "mock-window";
    const windowLabel = "测试窗口 — fixture.exe (PID 123)";
    const observationId = `observation-${runSeq}-1`;
    const secondObservationId = `observation-${runSeq}-2`;
    const windowsStep: Step = {
      name: "computer_windows",
      args: {},
      content: [{ type: "text", text: JSON.stringify({
        windows: [
          { window: windowToken, title: "测试窗口", process: "fixture.exe", pid: 123, bounds: { x: 100, y: 80, width: 640, height: 480 } },
          { window: "mock-notes", title: "记事本 — notes.txt", process: "notepad.exe", pid: 456, bounds: { x: 700, y: 120, width: 480, height: 360 } },
        ],
        truncated: false,
        omittedWindows: 0,
        note: "window is an opaque token bound to this window and process instance; re-list if the window closes or reopens. Computer coordinates refer to pixels of the latest computer_observe screenshot. Shell/tooltip windows, hidden/minimized windows and Windows Terminal are excluded.",
      }) }],
    };
    const observeStep = (id: string, width: number, height: number, data: string, desktopChange?: "changed" | "unchanged"): Step => ({
      name: "computer_observe",
      args: { window: windowToken },
      content: [
        { type: "text", text: JSON.stringify({
          window: windowToken, width, height,
          bounds: { x: 100, y: 80, width: 640, height: 480 },
          coordinateSpace: "screenshot",
          note: "computer_click, computer_drag and computer_scroll coordinates are pixels in this screenshot, top-left (0, 0). Re-observe after the window moves, resizes or changes.",
        }) },
        { type: "image", data, mimeType: "image/png" },
      ],
      details: { observationId: id, windowLabel, ...(desktopChange && { desktopChange }) },
    });
    const clickStep = (x: number, y: number, id?: string): Step => ({
      name: "computer_click",
      args: { window: windowToken, x, y },
      content: [{ type: "text", text: JSON.stringify({ window: windowToken, x, y, via: "PostMessage" }) }],
      details: { windowLabel },
      observationId: id,
    });
    const scrollStep = (x: number, y: number, delta: number, id: string): Step => ({
      name: "computer_scroll",
      args: { window: windowToken, x, y, delta },
      content: [{ type: "text", text: JSON.stringify({ window: windowToken, x, y, delta, via: "PostMessage" }) }],
      details: { windowLabel },
      observationId: id,
    });
    const dragStep = (x: number, y: number, toX: number, toY: number, id?: string): Step => ({
      name: "computer_drag",
      args: { window: windowToken, x, y, toX, toY },
      content: [{ type: "text", text: JSON.stringify({ window: windowToken, x, y, toX, toY, via: "PostMessage" }) }],
      details: { windowLabel },
      observationId: id,
    });
    const keyStep = (key: string): Step => ({
      name: "computer_key",
      args: { window: windowToken, key },
      content: [{ type: "text", text: JSON.stringify({ window: windowToken, key: key.toLowerCase() }) }],
      details: { windowLabel },
    });
    const inspect = (data: Record<string, unknown>): Step => ({
      name: "computer_inspect",
      args: { window: windowToken },
      content: [{ type: "text", text: JSON.stringify({ window: windowToken, ...data }) }],
      details: { windowLabel },
    });
    const correctionTask = desktopTask === "测试桌面纠正";
    let steps: Step[];
    if (desktopTask === "测试桌面输入审批" || desktopTask === "测试桌面输入复核") {
      const actionId = "action-1";
      steps = [{
        name: "computer_type",
        args: { window: windowToken, text: "保存到草稿" },
        content: [{ type: "text", text: JSON.stringify({ window: windowToken, typedChars: 5 }) }],
        details: { windowLabel, actionId, actionState: "sent" },
      }];
      if (desktopTask === "测试桌面输入复核") {
        steps.push({
          ...inspect({ controls: [{ role: "field", name: "正文", value: "保存到草稿", editable: true }] }),
          details: { windowLabel, desktopReview: { actionId, status: "verified", source: "uia", needsFrame: false } },
        });
      }
    } else if (desktopTask === "测试桌面控件表") {
      const submit = { role: "button", name: "提交草稿", enabled: false };
      const password = { role: "field", name: "密码框名称", secure: true };
      steps = [
        windowsStep,
        inspect({
          nodes: [submit, password],
          controls: [
            { ...submit, index: 0, path: [0], secure: false },
            { ...password, index: 1, path: [1], enabled: true },
          ],
          truncated: true,
        }),
        inspect({ nodes: [{ role: "field", name: "旧记录输入框" }] }),
      ];
    } else if (desktopTask === "测试桌面截图加载失败") {
      steps = [windowsStep, observeStep(observationId, 80, 48, "AQID"), clickStep(16, 12, observationId)];
    } else if (desktopTask === "测试桌面截图尺寸不符") {
      steps = [windowsStep, observeStep(observationId, 160, 96, LANDSCAPE_PNG), clickStep(16, 12, observationId)];
    } else if (desktopTask === "测试桌面截图无图") {
      steps = [windowsStep, clickStep(16, 12)];
    } else if (desktopTask === "测试桌面截图标识错误") {
      steps = [windowsStep, observeStep(observationId, 80, 48, LANDSCAPE_PNG), clickStep(16, 12, "observation-stale")];
    } else if (desktopTask === "测试桌面切换审批") {
      steps = [
        windowsStep,
        observeStep(observationId, 80, 48, LANDSCAPE_PNG),
        clickStep(16, 12, observationId),
        observeStep(secondObservationId, 48, 64, PORTRAIT_PNG),
        clickStep(20, 10, secondObservationId),
      ];
    } else if (desktopTask === "测试桌面拖放审批") {
      steps = [windowsStep, observeStep(observationId, 80, 48, LANDSCAPE_PNG), dragStep(16, 12, 79, 2, observationId)];
    } else if (desktopTask === "测试桌面拖放同点") {
      steps = [windowsStep, observeStep(observationId, 80, 48, LANDSCAPE_PNG), dragStep(16, 12, 16, 12, observationId)];
    } else if (desktopTask === "测试桌面拖放越界") {
      steps = [windowsStep, observeStep(observationId, 80, 48, LANDSCAPE_PNG), dragStep(16, 12, 80, 12, observationId)];
    } else if (desktopTask === "测试桌面拖放过期") {
      steps = [windowsStep, observeStep(observationId, 80, 48, LANDSCAPE_PNG), dragStep(16, 12, 60, 36, "observation-stale")];
    } else if (desktopTask === "测试桌面拖放无图") {
      steps = [windowsStep, dragStep(16, 12, 60, 36)];
    } else if (desktopTask === "测试桌面按键审批") {
      steps = [windowsStep, keyStep("ctrl+a"), keyStep("ctrl+z")];
    } else if (desktopTask === "测试桌面按键无效") {
      steps = [windowsStep, keyStep("ctrl+x")];
    } else if (desktopTask === "测试桌面变化提示") {
      steps = [
        windowsStep,
        observeStep(observationId, 80, 48, LANDSCAPE_PNG, "unchanged"),
        observeStep(secondObservationId, 80, 48, LANDSCAPE_PNG, "changed"),
      ];
    } else {
      steps = [
        windowsStep,
        observeStep(observationId, 80, 48, LANDSCAPE_PNG),
        clickStep(16, 12, observationId),
        scrollStep(60, 36, -3, observationId),
      ];
    }

    let clock = Date.now();
    const stamp = () => {
      const timestamp = clock;
      clock += 100;
      return { timestamp, iso: new Date(timestamp).toISOString() };
    };
    const recorded: DisplayEntry[] = [];
    const started = stamp();
    const desktopParams = new URLSearchParams(window.location.search);
    const fastMode = desktopParams.has("computerUseFast");
    const continuousAuthorization = fastMode && desktopParams.has("computerUseAuthorization");
    const screenshotAuthorization = !fastMode && desktopParams.has("computerUseScreenshotAuthorization");
    const needsComputerAuthorization = continuousAuthorization || screenshotAuthorization;
    let computerAuthorizationDecided = false;
    let computerAuthorizationGranted = false;
    const reasonNames: ComputerUseFallbackReason[] = [
      "standardOnly", "dedicatedModel", "notListed", "disabled", "noImage", "readOnly",
      "unsupportedApi", "unverified", "unsupported", "unauthorized", "unavailable", "notEnabled",
    ];
    const requestedReason = desktopParams.get("computerUseReason");
    const fallbackReason = reasonNames.find((reason) => reason === requestedReason);
    const computer: MockComputerState = {
      taskId: `task-${runSeq}`,
      seq: 0,
      mode: fastMode ? "fast" : "standard",
      phase: "planning",
      observing: false,
      provider: MOCK_PROVIDER,
      modelId: fastMode ? "gpt-6.1-terra" : MOCK_MODEL,
      ...(fastMode || !fallbackReason ? {} : { reason: fallbackReason }),
    };
    run.computer = computer;
    let lastComputerKey = "";
    run.emitComputer = (patch = {}) => {
      Object.assign(computer, patch);
      const observing = computer.observing && !computer.observationStopped;
      const key = JSON.stringify([
        computer.mode, computer.phase, observing, computer.provider, computer.modelId,
        computer.windowLabel ?? null, computer.reason ?? null,
      ]);
      if (key === lastComputerKey) return;
      lastComputerKey = key;
      computer.seq += 1;
      const event: ComputerUseStatusEvent = {
        type: "computerUseStatus",
        runId,
        taskId: computer.taskId,
        seq: computer.seq,
        mode: computer.mode,
        phase: computer.phase,
        observing,
        provider: computer.provider,
        modelId: computer.modelId,
        ...(computer.windowLabel ? { windowLabel: computer.windowLabel } : {}),
        ...(computer.reason ? { reason: computer.reason } : {}),
      };
      emit(event);
    };
    const moveQueueToRecovered = () => {
      if (!run.items.length) return;
      mockRecovered.set(sessionId, [...(mockRecovered.get(sessionId) ?? []), ...run.items.splice(0)]);
      emitMockQueue(sessionId, run);
    };
    let steerRequested = false;
    let corrected = false;
    let wakeSteer: (() => void) | undefined;
    const waitDesktop = async (ms: number) => {
      if (steerRequested && !corrected) return;
      await new Promise<void>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = () => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          if (wakeSteer === done) wakeSteer = undefined;
          resolve();
        };
        timer = setTimeout(done, ms * SPEED);
        wakeSteer = done;
      });
    };
    run.onComputerSteer = () => {
      if (corrected) return;
      steerRequested = true;
      wakeSteer?.();
      run.emitComputer?.({ phase: "steering", observing: false });
      for (const [approvalId, pending] of pendingApprovals) {
        if (pending.sessionId !== sessionId) continue;
        pendingApprovals.delete(approvalId);
        pending.resolve("aborted");
      }
    };
    run.emitComputer();
    const finish = async (denied: boolean) => {
      run.onComputerSteer = undefined;
      run.emitComputer?.({ phase: "ended", observing: false });
      const finalTime = stamp();
      const finalText = denied ? "桌面操作已停止。" : corrected ? "已按纠正重新读取窗口。" : "桌面操作已完成。";
      const finalId = `${entryId}-final`;
      emit({ type: "messageStart", entryId: finalId, role: "assistant" });
      emit({ type: "textDelta", contentIndex: 0, delta: finalText });
      emit({ type: "messageEnd", entryId: finalId, stopReason: "stop", api: "anthropic-messages", provider: MOCK_PROVIDER, modelId: MOCK_MODEL });
      persist([
        { kind: "message", id: `${entryId}-user`, timestamp: started.iso, message: { role: "user", timestamp: started.timestamp, content: [{ type: "text", text }] } },
        ...recorded,
        { kind: "message", id: finalId, timestamp: finalTime.iso, message: {
          role: "assistant", content: [{ type: "text", text: finalText }], timestamp: finalTime.timestamp,
          stopReason: "stop", api: "anthropic-messages", provider: MOCK_PROVIDER, model: MOCK_MODEL,
        } },
      ]);
      if (!abortedMockSessions.has(sessionId)) await replyToQueue();
      mockRuns.delete(sessionId);
      emit({ type: "runFinished", sessionId, runId, status: "completed" });
      out.end();
      probe.activeRuns--;
    };
    const finishAborted = (tool?: { callId: string; entryId: string; name: string }) => {
      run.onComputerSteer = undefined;
      if (tool) {
        const resultTime = stamp();
        const abortedText = "Tool execution aborted by user.";
        emit({
          type: "toolExecEnd", toolCallId: tool.callId, toolName: tool.name, isError: true, durationMs: 0,
          result: { content: [{ type: "text", text: abortedText }], details: { aborted: true } },
        });
        recorded.push({
          kind: "message", id: `${tool.entryId}-r`, timestamp: resultTime.iso,
          message: {
            role: "toolResult", toolCallId: tool.callId, toolName: tool.name,
            content: [{ type: "text", text: abortedText }], isError: true, details: { aborted: true }, timestamp: resultTime.timestamp,
          },
        });
      }
      persist([
        { kind: "message", id: `${entryId}-user`, timestamp: started.iso, message: { role: "user", timestamp: started.timestamp, content: [{ type: "text", text }] } },
        ...recorded,
      ]);
      moveQueueToRecovered();
      run.emitComputer?.({ phase: "ended", observing: false });
      mockRuns.delete(sessionId);
      emit({ type: "runFinished", sessionId, runId, status: "aborted" });
      out.end();
      probe.activeRuns--;
    };

    let denied = false;
    const skipPendingTool = (callId: string, entryId: string, name: string) => {
      const skippedText = "Skipped due to queued user message.";
      const details = { status: "skipped" };
      const resultTime = stamp();
      emit({
        type: "toolExecEnd", toolCallId: callId, toolName: name, isError: true, durationMs: 0,
        result: { content: [{ type: "text", text: skippedText }], details },
      });
      recorded.push({
        kind: "message", id: `${entryId}-r`, timestamp: resultTime.iso,
        message: {
          role: "toolResult", toolCallId: callId, toolName: name,
          content: [{ type: "text", text: skippedText }], isError: true, details, timestamp: resultTime.timestamp,
        },
      });
    };
    for (let index = 0; index < steps.length; index++) {
      if (abortedMockSessions.has(sessionId)) {
        finishAborted();
        return;
      }
      if (steerRequested && !corrected) break;
      const step = steps[index];
      const requiresAuthorization =
        needsComputerAuthorization && !computerAuthorizationDecided && step.name === "computer_observe";
      const needsStepApproval = requiresAuthorization || MOCK_TOOL_APPROVAL || (correctionTask && step.name === "computer_click");
      if (step.name === "computer_windows") {
        run.emitComputer?.({ phase: "planning" });
      } else if (step.name === "computer_observe" || step.name === "computer_inspect") {
        run.emitComputer?.({
          phase: "observing",
          windowLabel,
          ...(fastMode &&
          (!continuousAuthorization || computerAuthorizationGranted) &&
          !computer.observationStopped
            ? { observing: true }
            : {}),
        });
      } else {
        run.emitComputer?.({ phase: "acting", windowLabel });
      }
      const stepCallId = `${toolCallId}-${index + 1}`;
      const stepEntryId = index === 0 ? entryId : `${entryId}-s${index}`;
      const callTime = stamp();
      if (index > 0) emit({ type: "messageStart", entryId: stepEntryId, role: "assistant" });
      emit({ type: "toolCallStart", contentIndex: 0, toolCallId: stepCallId, toolName: step.name });
      emit({ type: "toolCallReady", toolCallId: stepCallId, toolName: step.name, arguments: step.args });
      emit({ type: "messageEnd", entryId: stepEntryId, stopReason: "toolUse", api: "anthropic-messages", provider: MOCK_PROVIDER, modelId: MOCK_MODEL });
      recorded.push({
        kind: "message", id: stepEntryId, timestamp: callTime.iso,
        message: {
          role: "assistant", content: [{ type: "toolCall", id: stepCallId, name: step.name, arguments: step.args }],
          timestamp: callTime.timestamp, stopReason: "toolUse", api: "anthropic-messages", provider: MOCK_PROVIDER, model: MOCK_MODEL,
        },
      });
      emit({ type: "toolExecStart", toolCallId: stepCallId, toolName: step.name });
      if (needsStepApproval) {
        const point = step.name === "computer_click" || step.name === "computer_scroll" || step.name === "computer_drag";
        const decision = await requestApproval(stepCallId, step.name, step.args, {
          windowLabel: step.name === "computer_windows" ? undefined : windowLabel,
          observationId: point ? step.observationId : undefined,
          computerAuthorization: requiresAuthorization ? {
            provider: computer.provider,
            modelId: computer.modelId,
            endpoint: "https://user:secret@example.invalid/v1?token=leaked#frag",
            scope: continuousAuthorization ? "continuous" : "screenshot",
          } : undefined,
        });
        if (decision === "aborted") {
          if (steerRequested && !corrected && !abortedMockSessions.has(sessionId)) {
            skipPendingTool(stepCallId, stepEntryId, step.name);
            break;
          }
          finishAborted({ callId: stepCallId, entryId: stepEntryId, name: step.name });
          return;
        }
        if (requiresAuthorization) {
          computerAuthorizationDecided = true;
          computerAuthorizationGranted = decision.approved;
          if (continuousAuthorization && decision.approved && !computer.observationStopped) {
            run.emitComputer?.({ observing: true });
          }
        }
        if (!decision.approved) {
          denied = true;
          const deniedResult = mockDeniedResult(step.name, decision.feedback);
          const resultTime = stamp();
          emit({
            type: "toolExecEnd", toolCallId: stepCallId, toolName: step.name, isError: true, durationMs: 0,
            result: { content: [{ type: "text", text: deniedResult.text }], details: deniedResult.details },
          });
          recorded.push({
            kind: "message", id: `${stepEntryId}-r`, timestamp: resultTime.iso,
            message: {
              role: "toolResult", toolCallId: stepCallId, toolName: step.name,
              content: [{ type: "text", text: deniedResult.text }], isError: true,
              ...(deniedResult.details && { details: deniedResult.details }), timestamp: resultTime.timestamp,
            },
          });
          if (requiresAuthorization && continuousAuthorization) {
            // 拒绝持续观察不等于允许单张截图；标准模式只继续无图读取。
            run.emitComputer?.({ mode: "standard", reason: "standardOnly", observing: false });
            steps.splice(index + 1, steps.length, inspect({ nodes: [], controls: [], truncated: false }));
            continue;
          }
          break;
        }
      }
      await waitDesktop(80);
      if (abortedMockSessions.has(sessionId)) {
        finishAborted({ callId: stepCallId, entryId: stepEntryId, name: step.name });
        return;
      }
      if (steerRequested && !corrected) {
        skipPendingTool(stepCallId, stepEntryId, step.name);
        break;
      }
      const resultTime = stamp();
      emit({
        type: "toolExecEnd", toolCallId: stepCallId, toolName: step.name, isError: false, durationMs: 80,
        result: { content: step.content, details: step.details },
      });
      recorded.push({
        kind: "message", id: `${stepEntryId}-r`, timestamp: resultTime.iso,
        message: {
          role: "toolResult", toolCallId: stepCallId, toolName: step.name,
          content: step.content, isError: false, ...(step.details && { details: step.details }), timestamp: resultTime.timestamp,
        },
      });
      if (step.name !== "computer_windows" && step.name !== "computer_observe" && step.name !== "computer_inspect") {
        run.emitComputer?.({ phase: "verifying" });
      }
      if (step.name === "computer_observe") await waitDesktop(60);
    }
    if (abortedMockSessions.has(sessionId)) {
      finishAborted();
      return;
    }
    if (steerRequested && !corrected) {
      corrected = true;
      steerRequested = false;
      const steering = run.items.filter((item) => item.mode === "steer");
      run.items = run.items.filter((item) => item.mode !== "steer");
      for (const entry of steering.map(queuedEntry)) {
        recorded.push(entry);
        emit({ type: "userMessageAppended", entry });
      }
      emitMockQueue(sessionId, run);
      run.emitComputer?.({ phase: "planning", windowLabel });
      const rereadCallId = `${toolCallId}-reread`;
      const rereadEntryId = `${entryId}-reread`;
      const callTime = stamp();
      emit({ type: "messageStart", entryId: rereadEntryId, role: "assistant" });
      emit({ type: "toolCallStart", contentIndex: 0, toolCallId: rereadCallId, toolName: "computer_observe" });
      emit({ type: "toolCallReady", toolCallId: rereadCallId, toolName: "computer_observe", arguments: { window: windowToken } });
      emit({ type: "messageEnd", entryId: rereadEntryId, stopReason: "toolUse", api: "anthropic-messages", provider: MOCK_PROVIDER, modelId: MOCK_MODEL });
      recorded.push({
        kind: "message", id: rereadEntryId, timestamp: callTime.iso,
        message: {
          role: "assistant", content: [{ type: "toolCall", id: rereadCallId, name: "computer_observe", arguments: { window: windowToken } }],
          timestamp: callTime.timestamp, stopReason: "toolUse", api: "anthropic-messages", provider: MOCK_PROVIDER, model: MOCK_MODEL,
        },
      });
      emit({ type: "toolExecStart", toolCallId: rereadCallId, toolName: "computer_observe" });
      run.emitComputer?.({ phase: "observing", windowLabel });
      await waitDesktop(80);
      const reread = observeStep(`observation-${runSeq}-reread`, 80, 48, LANDSCAPE_PNG);
      const resultTime = stamp();
      emit({
        type: "toolExecEnd", toolCallId: rereadCallId, toolName: "computer_observe", isError: false, durationMs: 80,
        result: { content: reread.content, details: reread.details },
      });
      recorded.push({
        kind: "message", id: `${rereadEntryId}-r`, timestamp: resultTime.iso,
        message: {
          role: "toolResult", toolCallId: rereadCallId, toolName: "computer_observe",
          content: reread.content, isError: false, details: reread.details, timestamp: resultTime.timestamp,
        },
      });
    }
    await finish(denied);
    return;
  }
  emit({ type: "thinkingStart", contentIndex: 0 });
  // Long enough to observe the live block expanded in place, then auto-collapse when done.
  // `长思考` makes the block exceed its 260px scroll cap, so nested-scroll regressions can be reproduced.
  const longThinking = /长思考/.test(text);
  const thinkingPieces = longThinking
    ? Array.from({ length: 10 }, (_, i) =>
        Array.from(
          { length: 4 },
          (_, j) => `第 ${i + 1} 段推理 ${j + 1}：检查嵌套滚动区的 wheel 冒泡是否会误释放外层贴底，并核对输入框遮挡情况。`
        ).join("")
      )
    : [
        "先确认用户的真实意图，再决定要不要动代码。",
        "阅读现有实现，理清从输入到渲染的完整数据流。",
        "对照截图逐项核对：默认展开、完成后收起、位置随消息流而不是固定在输入框上方。",
        "检查 store 里 thinkingStartedAt 与 thinkingDurationMs 的写入时机是否与 parts 同步。",
        "还要确认 hideThinking 设置下整个块不渲染，以及长文本时滚动区的高度上限生效。",
        "最后跑一遍 tsc 和单测，确保没有悬空引用。",
      ];
  for (const piece of thinkingPieces) {
    await sleep(220);
    emit({ type: "thinkingDelta", contentIndex: 0, delta: piece });
  }
  const showImage = text === "测试流式图片";
  const reply = showImage ? "![实时图片](./preview.png)" : `收到：「${text.slice(0, 40)}」。这是浏览器 mock 的流式回复，用来检查滚动贴底和渲染。`;
  for (let i = 0; i < reply.length; i += 6) {
    await sleep(25);
    emit({ type: "textDelta", contentIndex: 1, delta: reply.slice(i, i + 6) });
  }

  const toolName = wantsBash ? "bash" : "read";
  const args = wantsBash ? { command: "pnpm test" } : { path: showImage ? "live.png" : "src/lib/format.ts" };
  emit({ type: "toolCallStart", contentIndex: 2, toolCallId, toolName });
  emit({ type: "toolCallReady", toolCallId, toolName, arguments: args });
  emit({ type: "messageEnd", entryId, stopReason: "toolUse", api: "anthropic-messages", provider: MOCK_PROVIDER, modelId: MOCK_MODEL });

  if (MOCK_TOOL_APPROVAL && wantsBash) {
    const decision = await requestApproval(toolCallId, toolName, args);
    if (decision === "aborted") {
      await replyToQueue();
      mockRuns.delete(sessionId);
      emit({ type: "runFinished", sessionId, runId, status: "aborted" });
      out.end();
      probe.activeRuns--;
      return;
    }
    if (!decision.approved) {
      const deniedResult = mockDeniedResult(toolName, decision.feedback);
      const timestamp = Date.now();
      const isoTime = new Date(timestamp).toISOString();
      emit({ type: "toolExecStart", toolCallId, toolName });
      emit({
        type: "toolExecEnd", toolCallId, toolName, isError: true, durationMs: 0,
        result: { content: [{ type: "text", text: deniedResult.text }], details: deniedResult.details },
      });
      persist([
        { kind: "message", id: `${entryId}-user`, timestamp: isoTime, message: { role: "user", timestamp, content: [{ type: "text", text }] } },
        { kind: "message", id: entryId, timestamp: isoTime, message: {
          role: "assistant", content: [{ type: "text", text: reply }, { type: "toolCall", id: toolCallId, name: toolName, arguments: args }],
          timestamp, stopReason: "toolUse", api: "anthropic-messages", provider: MOCK_PROVIDER, model: MOCK_MODEL,
        } },
        { kind: "message", id: `${entryId}-result`, timestamp: isoTime, message: {
          role: "toolResult", toolCallId, toolName, content: [{ type: "text", text: deniedResult.text }], isError: true,
          ...(deniedResult.details && { details: deniedResult.details }), timestamp,
        } },
      ]);
      mockRuns.delete(sessionId);
      emit({ type: "runFinished", sessionId, runId, status: "completed" });
      out.end();
      probe.activeRuns--;
      return;
    }
  }

  emit({ type: "toolExecStart", toolCallId, toolName });
  await sleep(200);
  emit({
    type: "toolExecEnd",
    toolCallId,
    toolName,
    isError: false,
    durationMs: 200,
    result: showImage
      ? { content: [{ type: "image", data: PORTRAIT_PNG, mimeType: "image/png" }], details: args }
      : { content: [{ type: "text", text: wantsBash ? "✔ 42 tests passed" : "export function formatDuration(ms: number) { … }" }], details: wantsBash ? { exitCode: 0 } : { path: "src/lib/format.ts" } },
  });
  if (showImage) await sleep(2500);
  if (run.items.length) {
    const timestamp = Date.now();
    const isoTime = new Date(timestamp).toISOString();
    persist([
      {
        kind: "message",
        id: entryId,
        timestamp: isoTime,
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: thinkingPieces.join("") },
            { type: "text", text: reply },
            { type: "toolCall", id: toolCallId, name: toolName, arguments: args },
          ],
          timestamp,
          stopReason: "toolUse",
          api: "anthropic-messages",
          provider: MOCK_PROVIDER,
          model: MOCK_MODEL,
        },
      },
      {
        kind: "message",
        id: `${entryId}-result`,
        timestamp: isoTime,
        message: {
          role: "toolResult",
          toolCallId,
          toolName,
          content: [{ type: "text", text: "读取完成" }],
          isError: false,
          timestamp,
        },
      },
    ]);
    await replyToQueue();
  } else {
    persist([]);
  }
  mockRuns.delete(sessionId);
  emit({ type: "runFinished", sessionId, runId, status: abortedMockSessions.has(sessionId) ? "aborted" : "completed" });
  out.end();
  probe.activeRuns--;
}

const mockRunReports = new Map<string, RunReport>();

function terminalSession(ch: ChannelRef, cwd: string) {
  const out = channelSender(ch);
  const emit = (ev: TerminalEvent) => out.send(ev);
  setTimeout(() => emit({ type: "data", chunk: `\x1b[32mmock\x1b[0m ${cwd}\r\n$ ` }), 20);
  return emit;
}

const MOCK_PLUGIN_SOURCE = "C:/plugins/test-fixture";

const MOCK_PLUGIN_CONFIG_FIELDS = [
  {
    key: "greeting",
    title: "问候语",
    description: "运行夹具命令时使用的问候文字",
    renamedFrom: "message",
    type: "string",
    default: "你好",
    minLength: 2,
    maxLength: 12,
  },
  {
    key: "limit",
    title: "次数上限",
    description: "允许带小数的上限值",
    type: "number",
    default: 3,
    min: 0.5,
    max: 10,
  },
  { key: "verbose", title: "详细输出", type: "boolean", default: false },
  {
    key: "mode",
    title: "运行模式",
    type: "enum",
    default: "fast",
    options: ["fast", "slow"],
  },
] as const;

type MockPluginConfig = Record<string, string | number | boolean>;

function mockPluginConfigDefaults(): MockPluginConfig {
  return Object.fromEntries(MOCK_PLUGIN_CONFIG_FIELDS.map((field) => [field.key, field.default]));
}


export function installMockIpc() {
  const { scenario, theme } = readMockParams();
  const pluginFixtureMode = new URLSearchParams(window.location.search).get("pluginFixture");
  const pluginUpgradeMode =
    pluginFixtureMode === "upgrade" ||
    pluginFixtureMode === "upgradeLegacy" ||
    pluginFixtureMode === "upgradeKeep";
  type MockPluginFixture = {
    apiVersion: number;
    id: string;
    name: string;
    version: string;
    description: string;
    commands: Array<{ id: string; title: string }>;
    prompts: Array<{ id: string; title: string; text: string }>;
    panels: Array<{
      id: string;
      title: string;
      fields: Array<{ id: string; label: string }>;
      actions: Array<{ command: string; label: string }>;
    }>;
    runtime?: string;
    minHostVersion?: string;
    permissions?: string[];
    configuration?: typeof MOCK_PLUGIN_CONFIG_FIELDS;
  };
  type MockPluginRecord = MockPluginFixture & {
    enabled: boolean;
    digest: string;
    developmentPath?: string;
    upgrade?: PluginUpgradeInfo;
  };
  const pluginFixtureBase = {
    apiVersion: 1,
    id: "test.fixture",
    name: "测试夹具",
    description: "插件生命周期测试",
    commands: [{ id: "verify", title: "执行夹具命令" }],
    prompts: [{ id: "template", title: "夹具提示词", text: "测试模板 $ARGUMENTS" }],
    panels: [{ id: "fixture", title: "夹具面板", fields: [{ id: "value", label: "夹具参数" }], actions: [{ command: "verify", label: "运行夹具" }] }],
  };
  const pluginFixture: MockPluginFixture = {
    ...pluginFixtureBase,
    version: "1.0.0",
    ...(pluginFixtureMode === "permissions"
      ? { runtime: "service", minHostVersion: "1.0.8", permissions: ["settings/get"] }
      : {}),
    ...(pluginFixtureMode === "config" ? { configuration: MOCK_PLUGIN_CONFIG_FIELDS } : {}),
    ...(pluginUpgradeMode
      ? { runtime: "service", permissions: ["settings/get"], configuration: MOCK_PLUGIN_CONFIG_FIELDS }
      : {}),
  };
  const pluginPackageFixture: MockPluginFixture | null = pluginUpgradeMode
    ? {
        ...pluginFixtureBase,
        version: "2.0.0",
        runtime: "service",
        description: pluginFixtureMode === "upgradeLegacy"
          ? "插件升级测试（旧版模式）"
          : pluginFixtureMode === "upgradeKeep"
            ? "插件升级测试（保留启用）"
            : "插件升级测试（新增权限）",
        configuration: MOCK_PLUGIN_CONFIG_FIELDS,
        ...(pluginFixtureMode === "upgradeLegacy"
          ? {}
          : { permissions: pluginFixtureMode === "upgrade" ? ["settings/get", "session/info"] : ["settings/get"] }),
      }
    : null;
  const pluginDigest = "0".repeat(64);
  const pluginFixtureDigest = (fixture: MockPluginFixture): string =>
    fixture.version === "2.0.0" ? "1".repeat(64) : pluginDigest;
  const pluginPackageSource = (version: string) => `C:/plugins/test-fixture-${version}.pragent-plugin`;
  const isPluginPackageSource = (source: string) => source.toLowerCase().endsWith(".pragent-plugin");
  const pluginFixtureHasConfig = pluginFixtureMode === "config" || pluginUpgradeMode;
  const upgradeChanges = {
    addedPermissions: pluginFixtureMode === "upgradeKeep" ? [] : ["session/info"],
    legacyPermissions: pluginFixtureMode === "upgradeLegacy",
  };
  const upgradeRequiresReenable =
    upgradeChanges.addedPermissions.length > 0 || upgradeChanges.legacyPermissions;
  const packageFixtureFromSource = (source: string): MockPluginFixture => {
    if (pluginUpgradeMode && source.toLowerCase().endsWith("-2.0.0.pragent-plugin")) {
      if (!pluginPackageFixture) throw new Error("Invalid plugin package");
      return pluginPackageFixture;
    }
    if (source.toLowerCase().endsWith("-1.0.0.pragent-plugin")) return pluginFixture;
    throw new Error("Invalid plugin package");
  };
  let installedPlugin: MockPluginRecord | null = null;
  let developmentPlugin: MockPluginRecord | null = null;
  let mockPluginConfig: MockPluginConfig = mockPluginConfigDefaults();
  const mockPluginRuntime = new Map<string, PluginRuntimeStatus>();
  const pluginRuntimeIsService = (id: string): boolean => {
    if (id === pluginFixture.id) return pluginFixture.runtime === "service";
    return id === "pragent.progress-rules" || id === "pragent.instructions";
  };
  const mockPluginRuntimeStatus = (id: string): PluginRuntimeStatus => {
    const existing = mockPluginRuntime.get(id);
    if (existing) return existing;
    const seeded: PluginRuntimeStatus = pluginRuntimeIsService(id)
      ? id === pluginFixture.id && pluginFixtureMode === "permissions"
        ? {
            state: "backoff",
            inFlight: 0,
            lastDurationMs: 120,
            restartCount: 1,
            lastRestartAt: 1_700_000_000_000,
            retryAfterMs: 1500,
            lastError: "exited",
          }
        : {
            state: "running",
            inFlight: 0,
            lastDurationMs: null,
            restartCount: 0,
            lastRestartAt: null,
            retryAfterMs: 0,
            lastError: null,
          }
      : {
          state: "idle",
          inFlight: 0,
          lastDurationMs: 24,
          restartCount: 0,
          lastRestartAt: null,
          retryAfterMs: 0,
          lastError: "request",
        };
    mockPluginRuntime.set(id, seeded);
    return seeded;
  };
  const mockMcpServers: Record<string, McpServerConfig> = new URLSearchParams(window.location.search).has("mcp")
    ? { notes: { transport: "http", url: "http://localhost:4567/mcp", defaultToolExposure: "deferred" } }
    : {};
  const mockMcpSignedIn = new Set<string>();
  const mockMcpSubscriptions = new Map<string, Set<string>>();
  const mockMcpPendingNotifications: McpNotification[] = [];
  const mockAppUris: Record<string, string> = { search_notes: "ui://notes/search", write_note: "ui://notes/write" };
  const mockMcpClientSecrets = new Set<string>();
  const confidential = (config: McpServerConfig) => Boolean(config.oauth?.tokenEndpointAuthMethod && config.oauth.tokenEndpointAuthMethod !== "none");
  const mockMcpState = (): McpState => ({
    configPath: "C:/Users/demo/.pragent/mcp.json",
    config: { mcpServers: mockMcpServers },
    servers: Object.entries(mockMcpServers).map(([id, config]) => ({
      id, transport: config.transport ?? "http", status: config.disabled ? "disabled" : config.oauth && !mockMcpSignedIn.has(id) ? "authRequired" : "running",
      disabled: Boolean(config.disabled), url: config.url,
      oauthStatus: config.oauth ? mockMcpSignedIn.has(id) ? "signedIn" : "required" : undefined,
      oauthClientSecretConfigured: confidential(config) ? mockMcpClientSecrets.has(id) : undefined,
      oauthClientRevision: confidential(config) ? `mock-client:${id}` : undefined,
      supportsResources: id === "notes" && !config.disabled && (!config.oauth || mockMcpSignedIn.has(id)),
      supportsPrompts: id === "notes" && !config.disabled && (!config.oauth || mockMcpSignedIn.has(id)),
      tools: config.disabled || (config.oauth && !mockMcpSignedIn.has(id)) ? [] : ["search_notes", "write_note"].map((name) => ({
        name, description: name, readOnly: name === "search_notes",
        exposure: config.toolExposure?.[name] ?? config.defaultToolExposure ?? "direct",
        appResourceUri: config.allowAppPreviews && id === "notes" ? mockAppUris[name] : undefined,
      })),
    })),
  });
  const probe: MockProbe = { scenario, theme, calls: [], activeRuns: 0 };
  probe.emitAgentEvent = (sessionId, event) => {
    const run = mockRuns.get(sessionId);
    if (!run) return false;
    run.emit(event);
    return true;
  };
  window.__PRAGENT_MOCK__ = probe;
  if (typeof window !== "undefined") {
    class MockTauriNotification {
      static permission: NotificationPermission = "granted";
      static requestPermission = async () => "granted" as NotificationPermission;
      constructor(title: string, options?: NotificationOptions & { extra?: Record<string, unknown> }) {
        void invoke("plugin:notification|notify", {
          options: { ...(options ?? {}), title },
        });
      }
    }
    Object.defineProperty(window, "Notification", {
      value: MockTauriNotification,
      configurable: true,
    });
  }
  const session = buildSession(scenario);
  mockActiveSession = session;
  const mockSearchBranch = new URLSearchParams(window.location.search).has("searchBranch");
  const oldSearchEntry: DisplayEntry = {
    kind: "message", id: "old-search-user", timestamp: new Date().toISOString(),
    message: { role: "user", content: [{ type: "text", text: "旧版路由记录" }], timestamp: Date.now() },
  };
  const mockTaskEvidence = new URLSearchParams(window.location.search).get("taskEvidence");
  let mockTrayLocale = new URLSearchParams(window.location.search).get("locale") || "zh-CN";
  let mockTrayTheme: "light" | "dark" = theme;
  const mockTaskArtifacts = new Map<string, TaskArtifacts>();
  const mockNavigation = new URLSearchParams(window.location.search).get("navigation");
  const mockImagePreview = new URLSearchParams(window.location.search).has("imagePreview");
  const mockSources: Record<string, string> = mockNavigation === "go" ? {
    "main.go": "package main\nfunc main() { helper() }\n",
    "support.go": "package main\n\nfunc helper() {}\n",
  } : mockNavigation === "ts" ? {
    "main.ts": "export function main() {}\nconst value = helper();\n",
    "support.ts": "// helper fixture\n\nexport function helper(): Date { return new Date(); }\n",
  } : {
    "main.rs": "fn main() {\r\n    let _ = \"😀\"; helper();\r\n}\r\n",
    "support.rs": "// helper fixture\n\npub fn helper() {}\n",
  };
  if (mockTaskEvidence) {
    const at = Date.now();
    session.timelineView = {
      activeTreeId: "receipt-tree", annotations: [], reports: [], error: null,
      trees: [{ id: "receipt-tree", title: "验收计划", description: "", createdAt: at, tasks: [{
        id: "timeline-test", parent: null, title: "核对格式化测试", description: "", status: "done",
        done: [1, 1], timeShare: 1, remaining: null, mode: "serial", note: "", details: "", priority: null,
        history: [], createdAt: at, updatedAt: at,
      }] }],
    };
    session.teamView = { enabled: true, tasks: [
      { id: "team-failed", revision: 3, subject: "核对编译测试", description: "", status: "completed", ownerName: "previous-owner", blockedBy: [], writeScopes: [], ready: false, writeScopeWarnings: [] },
      { id: "team-missing", revision: 2, subject: "旧版任务", description: "", status: "completed", blockedBy: [], writeScopes: [], ready: false, writeScopeWarnings: [] },
    ] };
  }
  if (new URLSearchParams(window.location.search).get("thinking") === "stale") {
    // A session keeps a level its model no longer advertises (e.g. after an app update
    // narrowed the tiers). The UI must clamp for display instead of showing "off".
    session.thinkingLevel = "max";
  }
  if (new URLSearchParams(window.location.search).get("goal") === "complete") {
    const at = Date.now();
    session.goalState = {
      goalId: "goal-complete-1",
      revision: 2,
      objective: "补全插件系统宿主能力",
      phase: "complete",
      roundsUsed: 2,
      maxGoalRounds: 20,
      summary: "已补齐宿主能力并通过本地验证。",
      createdAt: at,
      updatedAt: at,
    };
  }
  if (new URLSearchParams(window.location.search).get("dock") === "both") {
    const at = Date.now();
    session.goalState = {
      goalId: "goal-dock-1",
      revision: 1,
      objective: "优化任务树与目标卡片的复合展示布局",
      phase: "active",
      roundsUsed: 1,
      maxGoalRounds: 20,
      createdAt: at,
      updatedAt: at,
      activeMs: 14_941_000,
      activeSince: at,
    };
    session.timelineView = {
      activeTreeId: "dock-tree",
      annotations: [],
      reports: [],
      error: null,
      trees: [{
        id: "dock-tree",
        title: "底部托盘改版",
        description: "",
        createdAt: at,
        tasks: [
          {
            id: "dock-t1", parent: null, title: "合并容器", description: "", status: "done",
            done: [1, 1], timeShare: 1, remaining: null, mode: "serial", note: "", details: "", priority: null,
            history: [], createdAt: at, updatedAt: at,
          },
          {
            id: "dock-t2", parent: null, title: "验证效果", description: "", status: "active",
            done: [0, 1], timeShare: 1, remaining: null, mode: "serial", note: "", details: "", priority: null,
            history: [], createdAt: at, updatedAt: at,
          },
        ],
      }],
    };
  }
  if (new URLSearchParams(window.location.search).get("goal") === "stalled") {
    const at = Date.now();
    session.goalState = {
      goalId: "goal-stalled-1",
      revision: 1,
      objective: "优化任务树与目标卡片的复合展示布局",
      phase: "paused",
      roundsUsed: 1,
      maxGoalRounds: 20,
      createdAt: at - 15_000_000,
      updatedAt: at - 60_000,
      activeMs: 14_941_000,
    };
  }
  if (new URLSearchParams(window.location.search).get("queue") === "sample") {
    mockRecovered.set(session.sessionId, [
      { id: "saved-steer", mode: "steer", text: "之前保存的插队消息", images: [], createdAt: 1 },
      { id: "saved-follow-up", mode: "followUp", text: "之前保存的追问", images: [], createdAt: 2 },
    ]);
  }
  const mockJobs = new Map<string, { root: string; startedAt: number; job: BashJobSnapshot }>();
  let trayJobStopped = false;
  let mockWebSearchHealth: SearchEngineHealth[] = [
    { engine: "mwmbl", attempts: 9, successes: 8, failures: 1, consecutiveFailures: 0, averageLatencyMs: 3200, lastLatencyMs: 2100, lastError: null, lastUsedAt: Date.now() - 60_000, status: "healthy" },
    { engine: "github", attempts: 6, successes: 6, failures: 0, consecutiveFailures: 0, averageLatencyMs: 540, lastLatencyMs: 480, lastError: null, lastUsedAt: Date.now() - 120_000, status: "healthy" },
    { engine: "juejin", attempts: 4, successes: 3, failures: 1, consecutiveFailures: 0, averageLatencyMs: 900, lastLatencyMs: 800, lastError: null, lastUsedAt: Date.now() - 180_000, status: "healthy" },
    { engine: "csdn", attempts: 3, successes: 2, failures: 1, consecutiveFailures: 1, averageLatencyMs: 1400, lastLatencyMs: 1200, lastError: "HTTP 202 verification challenge", lastUsedAt: Date.now() - 240_000, status: "degraded" },
  ];
  /** Window fullscreen state, so the mock toggles on F11 the way the desktop shell does. */
  let mockFullscreen = false;
  /** Inline shell commands aborted through the stop button. */
  const mockInlineAborts = new Set<string>();

  const jobScenario = new URLSearchParams(window.location.search).get("jobs");
  if (jobScenario === "sample") {
    mockJobs.set("bash-demo-running", { root: session.sessionId, startedAt: Date.now(), job: {
      jobId: "bash-demo-running", runId: "mock-background-run", sessionId: "mock-build-worker",
      agentName: "build-worker", command: "pnpm test --watch", cwd: session.cwd,
      status: "running", elapsedMs: 0, exitCode: null, output: "watcher ready\n", outputTruncated: false, error: null,
    } });
    mockJobs.set("bash-demo-failed", { root: session.sessionId, startedAt: Date.now(), job: {
      jobId: "bash-demo-failed", runId: "mock-previous-run", sessionId: session.sessionId,
      agentName: null, command: "pnpm build", cwd: session.cwd,
      status: "failed", elapsedMs: 1432, exitCode: 7, output: "build failed\n", outputTruncated: true, error: null,
    } });
  } else if (jobScenario === "callback" || jobScenario === "callback-stop") {
    // 等待用户手动停止或自动结束，两种情况均应回调模型。
    const startedAt = Date.now();
    mockJobs.set("bash-callback-job", { root: session.sessionId, startedAt, job: {
      jobId: "bash-callback-job", runId: "mock-callback-run", sessionId: session.sessionId,
      agentName: null, command: "pnpm run build:slow", cwd: session.cwd,
      status: "running", elapsedMs: 0, exitCode: null,
      output: "compiling assets\n", outputTruncated: false, error: null,
      notifyOnComplete: true,
    } });
    if (jobScenario === "callback") setTimeout(() => {
      const record = mockJobs.get("bash-callback-job");
      if (!record || record.job.status !== "running") return;
      record.job = { ...record.job, status: "succeeded", exitCode: 0, elapsedMs: Date.now() - record.startedAt,
        output: `${record.job.output}build finished\n` };
    }, 1200);
  } else if (jobScenario === "promote") {
    // An auto-promoted job: it finishes with notifyOnComplete=false and is upgraded later
    // when the owning run ends early. The callback must wait for the upgrade, not forget it.
    const startedAt = Date.now();
    mockJobs.set("bash-promote-job", { root: session.sessionId, startedAt, job: {
      jobId: "bash-promote-job", runId: "mock-promote-run", sessionId: session.sessionId,
      agentName: null, command: "pnpm run build:promoted", cwd: session.cwd,
      status: "running", elapsedMs: 0, exitCode: null,
      output: "compiling promoted assets\n", outputTruncated: false, error: null,
      notifyOnComplete: false,
    } });
    setTimeout(() => {
      const record = mockJobs.get("bash-promote-job");
      if (!record) return;
      record.job = { ...record.job, status: "succeeded", exitCode: 0, elapsedMs: Date.now() - record.startedAt,
        output: `${record.job.output}promoted build finished\n` };
    }, 1200);
    setTimeout(() => {
      const record = mockJobs.get("bash-promote-job");
      if (!record) return;
      record.job = { ...record.job, notifyOnComplete: true };
    }, 2600);
  } else if (jobScenario === "wake") {
    const baseEntries = session.linearEntries;
    const now = Date.now();
    session.linearEntries = [
      ...baseEntries,
      {
        kind: "message",
        id: "wake-bg-1",
        timestamp: new Date(now).toISOString(),
        message: {
          role: "user",
          content: [{ type: "text", text: '<background_job_completed job_id="bash-hidden-1" status="succeeded" exit_code="0">\nCommand: npm run lint\n\nOutput:\nok\n</background_job_completed>' }],
          timestamp: now,
        },
      },
      {
        kind: "message",
        id: "wake-subagent-1",
        timestamp: new Date(now + 10).toISOString(),
        source: {
          kind: "subagentSettled",
          senderSessionId: "child-worker-1",
          senderName: "worker",
          stopReason: "completed",
          summary: "Subagent finished checks.",
        },
        message: {
          role: "user",
          content: [{ type: "text", text: "Subagent worker finished checks." }],
          timestamp: now + 10,
        },
      },
    ];
    session.totalEntries = session.linearEntries.length;
  }
  const mockJobSummary = ({ output: _output, outputTruncated: _truncated, error: _error, ...summary }: BashJobSnapshot) => summary;
  const addedSessions = new Map<string, SessionLoadedState>();
  const deletedSessionPaths = new Set<string>();
  const clearedSessionIds = new Set<string>();
  const otherSessions = new Map<string, SessionLoadedState>();
  const loadedSession = (id: string) => id === session.sessionId
    ? session
    : Array.from(addedSessions.values()).find((item) => item.sessionId === id) ?? otherSessions.get(id);
  /**
   * Purge state for sessions that are not materialised as loaded objects, keyed by id.
   * Mirrors the backend: each conversation owns its switch and never inherits another's.
   */
  const mockSessionPurge = new Map<string, SessionPurgeState>();
  const offPurge = (): SessionPurgeState => ({ enabled: false, mode: "strict" });
  /** Resolves the purge owner for a session id (base, forked/added, or a sidebar summary). */
  const resolveMockPurge = (
    sessionId: unknown
  ): { sessionId: string; purge: SessionPurgeState } | undefined => {
    const id = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!id) return undefined;
    const loaded = loadedSession(id);
    if (loaded) {
      if (!loaded.purge) loaded.purge = offPurge();
      return { sessionId: id, purge: loaded.purge };
    }
    const summary = buildSessionList(scenario).find((item) => item.sessionId === id);
    if (!summary) return undefined;
    let purge = mockSessionPurge.get(id);
    if (!purge) {
      purge = offPurge();
      mockSessionPurge.set(id, purge);
    }
    return { sessionId: id, purge };
  };
  type MockLabel = { kind: "label"; id: string; timestamp: string; targetId: string; label: string | null };
  const appendedEntries = new Map<string, (DisplayEntry | MockLabel)[]>();
  const appendHistory = (id: string, entries: (DisplayEntry | MockLabel)[]) => {
    appendedEntries.set(id, [...(appendedEntries.get(id) ?? []), ...entries]);
  };
  const compactSession = (id: string, summary: string): AgentStreamEvent => {
    const target = loadedSession(id)!;
    const { estimatedTokens: tokensBefore, contextWindow, compactionCount } = target.contextStats;
    const contextStats: ContextStats = {
      estimatedTokens: 5_700, contextWindow, usageRatio: 5_700 / contextWindow,
      compactionCount: compactionCount + 1,
      systemTokens: 4_800, systemPromptTokens: 2_600, toolsTokens: 2_200, messagesTokens: 900,
      uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
    };
    const entryId = `mock-compaction-${contextStats.compactionCount}`;
    const firstKeptEntryId = target.activeLeafId ?? "";
    target.contextStats = contextStats;
    target.activeLeafId = entryId;
    appendHistory(id, [{
      kind: "compaction", id: entryId, timestamp: new Date().toISOString(),
      summary, tokensBefore, firstKeptEntryId, readFiles: [], modifiedFiles: [],
    }]);
    return { type: "compactionEnd", entryId, summary, tokensBefore, firstKeptEntryId, contextStats };
  };
  const rawHistoryEntries = (loaded: SessionLoadedState) => [
    ...loaded.linearEntries,
    ...(appendedEntries.get(loaded.sessionId) ?? []),
  ];
  const historyLabels = (entries: (DisplayEntry | MockLabel)[]) => {
    const labels = new Map<string, string | undefined>();
    for (const entry of entries) {
      if (entry.kind === "label") labels.set(entry.targetId, entry.label ?? undefined);
    }
    return labels;
  };
  const visibleHistoryEntries = (entries: (DisplayEntry | MockLabel)[]) => {
    const labels = historyLabels(entries);
    // 每次加载独立投影，后续修改书签时不能改变已返回的快照。
    return entries.map((entry) => entry.kind === "message" && labels.has(entry.id)
      ? { ...entry, label: labels.get(entry.id) }
      : entry);
  };
  const withHistory = (loaded: SessionLoadedState): SessionLoadedState => {
    const entries = rawHistoryEntries(loaded);
    const visible = visibleHistoryEntries(entries).filter((entry) => entry.kind !== "label");
    return {
      ...loaded,
      recoveredInputs: mockRecovered.get(loaded.sessionId)?.slice(),
      linearEntries: visible,
      activeLeafId: entries[entries.length - 1]?.id ?? loaded.activeLeafId,
      totalEntries: loaded.totalEntries + (appendedEntries.get(loaded.sessionId)?.length ?? 0),
    };
  };
  /** `?sessions=many` seeds a long workspace; shared by list + load so every row is openable. */
  const bulkSessionSummaries = () =>
    new URLSearchParams(window.location.search).get("sessions") === "many"
      ? Array.from({ length: 9 }, (_, i) => ({
          sessionId: `mock-bulk-${i}`,
          sessionPath: `${MOCK_CWD}/.pragent/sessions/mock-bulk-${i}.jsonl`,
          cwd: MOCK_CWD,
          name: `批量会话 ${i + 1}`,
          previewText: `批量会话 ${i + 1}`,
          // Older than the fixture sessions so the default conversation stays the newest.
          updatedAt: new Date(Date.now() - (30 + i) * 60_000).toISOString(),
          entryCount: 4,
          hasUserMessage: true,
        }))
      : [];
  const allMockSummaries = () => [...buildSessionList(scenario), ...bulkSessionSummaries()];
  const worktreeData = (projectCwd: string, revision: string) => {
    if (revision === "missing-ref") throw new Error("The selected Git revision does not resolve to a commit");
    const branch = `pragent/isolated-${addedSessions.size + 1}`;
    return { cwd: `C:/Users/demo/.pragent/worktrees/isolated-${addedSessions.size + 1}`,
      worktree: { projectCwd, branch, baseCommit: revision } };
  };
  const terminals = new Map<string, (ev: TerminalEvent) => void>();
  const gitScenario = new URLSearchParams(window.location.search).get("git");
  const pullRequestScenario = new URLSearchParams(window.location.search).get("pr");
  const rewindScenario = new URLSearchParams(window.location.search).get("rewind");
  const gitDiff: GitWorkspaceDiff = structuredClone(GIT_DIFF);
  let gitRevision = 0;
  let rejectGitCommit = gitScenario === "stale";
  const updateGitDiff = () => {
    gitDiff.files = Array.from(new Map([...gitDiff.staged, ...gitDiff.unstaged].map((diff) => [diff.path, diff])).values());
    gitDiff.commitSnapshot = gitDiff.staged.length ? `mock-review-${++gitRevision}` : null;
  };
  if (gitScenario === "review" || gitScenario === "hunks" || rejectGitCommit) {
    const change: GitFileDiff = { path: "docs/new-notes.md", status: "??", addedLines: 1, removedLines: 0,
      hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1,
        lines: [{ kind: "add", newLine: 1, content: "notes from the worktree" }] }] };
    gitDiff.unstaged = [change, ...gitDiff.unstaged];
    if (gitScenario === "hunks") {
      change.hunks.push({ oldStart: 20, oldLines: 0, newStart: 21, newLines: 1,
        lines: [{ kind: "add", newLine: 21, content: "second section of notes" }] });
      change.addedLines += 1;
    }
    updateGitDiff();
  }
  if (gitScenario === "stage-hunk") {
    const guide: GitFileDiff = {
      path: "src/lib/guide.ts", status: "M", addedLines: 2, removedLines: 1,
      hunks: [
        { oldStart: 2, oldLines: 3, newStart: 2, newLines: 4, lines: [
          { kind: "context", oldLine: 2, newLine: 2, content: "export const guide = [" },
          { kind: "del", oldLine: 3, content: "  'old step'," },
          { kind: "add", newLine: 3, content: "  'first revised step'," },
          { kind: "add", newLine: 4, content: "  'second revised step'," },
          { kind: "context", oldLine: 4, newLine: 5, content: "];" },
        ] },
        { oldStart: 20, oldLines: 3, newStart: 21, newLines: 3, lines: [
          { kind: "context", oldLine: 20, newLine: 21, content: "export const footer = [" },
          { kind: "del", oldLine: 21, content: "  'old footer'," },
          { kind: "add", newLine: 22, content: "  'new footer'," },
          { kind: "context", oldLine: 22, newLine: 23, content: "];" },
        ] },
      ],
    };
    gitDiff.unstaged = [guide, ...gitDiff.unstaged];
    updateGitDiff();
  }
  const mockSkills = [
    {
      name: "code-review",
      description: "Inspect pull requests and uncommitted diffs for security & logic bugs",
      location: "C:/Users/demo/.pragent/skills/code-review/SKILL.md",
      source: "global",
      enabled: true,
      body: "## Checklist\n1. Check auth & input validation.\n2. Verify tests cover edge cases.",
    },
    {
      name: "format-helper",
      description: "Conventions for date and duration helpers in src/lib",
      location: `${MOCK_CWD}/.pi/skills/format-helper/SKILL.md`,
      source: "project",
      enabled: true,
      body: "Always return `—` for negative or NaN values.",
    },
  ];
  const mockExternalAgents = [
    {
      agentId: "claude-code",
      agentName: "Claude Code",
      searchedPaths: ["C:/Users/demo/.claude/skills"],
      skills: [
        {
          name: "claude-commit",
          description: "Generate concise conventional commits from staged diffs",
          location: "C:/Users/demo/.claude/skills/claude-commit/SKILL.md",
          sourceDir: "C:/Users/demo/.claude/skills/claude-commit",
          alreadyInstalled: false,
          body: "Inspect `git diff --cached` before writing commit subject.",
        },
      ],
    },
    {
      agentId: "codex",
      agentName: "Codex",
      searchedPaths: ["C:/Users/demo/.codex/skills"],
      skills: [
        {
          name: "rust-audit",
          description: "Audit Rust crates for unsafe blocks and error propagation",
          location: "C:/Users/demo/.codex/skills/rust-audit/SKILL.md",
          sourceDir: "C:/Users/demo/.codex/skills/rust-audit",
          alreadyInstalled: false,
          body: "Check unwrap() calls in production code.",
        },
      ],
    },
  ];
  const currentSkillsOverview = (cwdArg?: unknown) => ({
    globalDir: "C:/Users/demo/.pragent/skills",
    projectDir: typeof cwdArg === "string" && cwdArg ? `${cwdArg}/.pi/skills` : `${MOCK_CWD}/.pi/skills`,
    skills: mockSkills.map(({ body: _body, ...rest }) => rest),
  });

  let mockConfig = buildConfig(theme);
  let reference = {
    builtAt: "2026-12-18T17:45:14.810Z", modelCount: 84, checkedAt: Date.now() - 86_400_000, failed: false,
  };
  const mockParams = new URLSearchParams(window.location.search);
  if (mockParams.has("fingerprintModels")) {
    const provider = mockConfig.resolvedProviders[0];
    for (const id of ["deepseek-flash", "deepseek-v4.1-flash"]) {
      provider.models.push({ ...provider.models[0], id, name: id });
      mockConfig.modelsConfig.providers[provider.id].models.push({ id, name: id, reasoning: true });
    }
  }
  if (mockParams.has("computerUseModels")) {
    const mockProvider = mockConfig.resolvedProviders[0];
    const providerConfig = mockConfig.modelsConfig.providers[mockProvider.id];
    const baseModel = mockProvider.models[0];
    providerConfig.models[0].input = ["text", "image"];
    mockProvider.models.push({
      ...baseModel,
      id: "mock-text",
      name: "Mock Text",
      reasoning: false,
      supportsImage: false,
    });
    providerConfig.models.push({
      id: "mock-text",
      name: "Mock Text",
      reasoning: false,
      input: ["text"],
    });
  }
  if (mockParams.has("computerUseStale")) {
    const staleRoute = { modelProvider: "mock", modelId: "removed-model" };
    mockConfig = {
      ...mockConfig,
      globalSettings: { ...mockConfig.globalSettings, computerUse: staleRoute },
      effectiveSettings: { ...mockConfig.effectiveSettings, computerUse: staleRoute },
    };
  }
  if (mockParams.has("computerUseSecretEndpoint")) {
    const secretBaseUrl = "https://user:secret@example.invalid/v1/tokens/tok-123?api_key=leaked#frag";
    mockConfig = {
      ...mockConfig,
      resolvedProviders: mockConfig.resolvedProviders.map((provider) =>
        provider.id === MOCK_PROVIDER
          ? {
              ...provider,
              baseUrl: secretBaseUrl,
              models: provider.models.map((model) => ({ ...model, baseUrl: secretBaseUrl })),
            }
          : provider
      ),
    };
  }
  try {
    const raw = localStorage.getItem("pragent-mock-ui-prefs");
    const saved = raw ? (JSON.parse(raw) as Partial<UiPreferences>) : null;
    if (saved) {
      mockConfig = { ...mockConfig, uiPrefs: { ...mockConfig.uiPrefs, ...saved } };
      if (saved.theme) mockTrayTheme = saved.theme === "dark" ? "dark" : "light";
      if (saved.locale) mockTrayLocale = saved.locale;
    }
  } catch {
    // Ignore malformed/browser-unavailable storage; the mock must always boot.
  }
  const trustStatus = (cwd: unknown) => {
    const root = String(cwd ?? MOCK_CWD);
    return { root, trusted: true, revision: `mock-trust:${root}` };
  };
  const approvedMcpRoots = new Set<string>();
  const projectMcpStatus = (cwd: unknown) => {
    const { root } = trustStatus(cwd);
    const review = new URLSearchParams(window.location.search).has("projectMcp");
    const approved = review && approvedMcpRoots.has(root);
    return {
      status: review ? "review" : "missing",
      path: `${root}/.pi/mcp.json`,
      revision: review ? `mock-project-mcp:${root}` : null,
      approved,
      hasApproval: approved,
      servers: review ? [{ id: "project-notes", url: "https://notes.example.com/mcp", allowResources: true, conflicts: false }] : [],
    };
  };

  const pendingProbes = new Map<string, () => void>();
  mockWindows("main");
  mockIPC(
    (cmd, payload) => {
      probe.calls.push(cmd);
      const p = (payload ?? {}) as Record<string, any>;
      switch (cmd) {
        case "plugin:path|resolve_directory":
          if (p.directory === 7) return "C:/Users/demo/Downloads";
          throw new Error("Unsupported mock path directory");
        case "session_get_tool_image":
          if (p.sessionId === session.sessionId && p.entryId === "r1") {
            if (p.contentIndex === 0) return LANDSCAPE_PNG;
            if (p.contentIndex === 2) return PORTRAIT_PNG;
          }
          throw new Error("Image missing");
        case "preview_remote_image":
          if (p.url !== "https://example.org/example.png") throw new Error("Image missing");
          return { mimeType: "image/png", data: LANDSCAPE_PNG };
        case "copy_image_to_clipboard": {
          probe.copiedImage = p.data;
          probe.calls.push(
            p.url ? `copied-image-url:${String(p.url)}` : `copied-image:${String(p.data ?? "").length}`
          );
          return null;
        }
        case "composer_clipboard_paths": {
          const params = new URLSearchParams(window.location.search);
          if (!params.has("clipboardPaths")) return [];
          const paths = params.get("clipboardPaths") === "windows"
            ? [String.raw`C:\Users\Ashu\Desktop\Hero.txt`, String.raw`C:\Users\Ashu\Desktop\项目 目录`]
            : [`${MOCK_CWD}/测试 文档.txt`, `${MOCK_CWD}/项目 目录`];
          return params.has("slowClipboard") ? sleep(1200).then(() => paths) : paths;
        }
        case "composer_stage_paths": {
          const root = String(p.cwd ?? MOCK_CWD).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
          const paths = Array.isArray(p.paths) ? (p.paths as string[]) : [];
          return paths.map((path) => {
            const normalized = path.replace(/\\/g, "/");
            const lower = normalized.toLowerCase();
            if (
              lower.startsWith(`${root}/`) ||
              lower.startsWith(`${MOCK_STAGED_ROOT.toLowerCase()}/`)
            ) {
              return path;
            }
            const name = normalized.split("/").filter(Boolean).pop() || "file";
            return `${MOCK_STAGED_ROOT}/${mockStagedKey(path)}/${name}`;
          });
        }
        case "composer_stage_files": {
          const files = Array.isArray(p.files) ? (p.files as Array<{ name?: string; data?: string }>) : [];
          return files.map((file) => {
            const name = String(file.name || "file").replace(/[\\/:*?"<>|]/g, "_");
            return `${MOCK_STAGED_ROOT}/${mockStagedKey(`${name}:${String(file.data ?? "").slice(0, 64)}`)}/${name}`;
          });
        }
        case "__mock_emit_event": {
          void emitTauriEvent(String(p.event), p.payload);
          return null;
        }
        // Config / startup
        case "config_get_state":
          return {
            ...mockConfig,
            resolvedProviders: mockConfig.resolvedProviders.filter(
              (provider) => !mockConfig.modelsConfig.providers[provider.id]?.disabled,
            ),
          };
        case "config_get_startup_options":
          return { cwd: MOCK_CWD, continueLatest: false, planMode: false };
        case "config_save_settings": {
          const isObject = (value: unknown): value is Record<string, unknown> =>
            !!value && typeof value === "object" && !Array.isArray(value);
          const merge = (target: unknown, patch: unknown): unknown => {
            if (!isObject(patch)) return patch;
            const fields = new Map(Object.entries(isObject(target) ? target : {}));
            for (const [key, value] of Object.entries(patch)) {
              if (value === null) fields.delete(key);
              else fields.set(key, merge(fields.get(key), value));
            }
            return Object.fromEntries(fields);
          };
          if (isObject(p.settings)) {
            const patch = { ...p.settings };
            delete patch.permissionMode;
            mockConfig = {
              ...mockConfig,
              globalSettings: merge(mockConfig.globalSettings, patch) as typeof mockConfig.globalSettings,
              effectiveSettings: merge(mockConfig.effectiveSettings, patch) as typeof mockConfig.effectiveSettings,
            };
          }
          return null;
        }
        case "config_save_models": {
          const modelsConfig = p.models as typeof mockConfig.modelsConfig;
          const prevById = new Map(mockConfig.resolvedProviders.map((rp) => [rp.id, rp]));
          const resolvedProviders = Object.entries(modelsConfig?.providers ?? {}).map(([pid, prov]) => {
            const prevProv = prevById.get(pid);
            const prevModelById = new Map((prevProv?.models ?? []).map((m) => [m.id, m]));
            return {
              id: pid,
              name: prov.name?.trim() || prevProv?.name || pid,
              baseUrl: prov.baseUrl ?? prevProv?.baseUrl ?? "",
              api: prov.api ?? prevProv?.api ?? "openai-completions",
              isBuiltin: prevProv?.isBuiltin ?? true,
              models: (prov.models ?? []).map((m) => {
                const prevModel = prevModelById.get(m.id);
                return {
                  id: m.id,
                  name: m.name ?? prevModel?.name ?? m.id,
                  provider: pid,
                  api: m.api ?? prov.api ?? prevModel?.api ?? "openai-completions",
                  baseUrl: prov.baseUrl ?? prevModel?.baseUrl ?? "",
                  reasoning: m.reasoning ?? prevModel?.reasoning ?? false,
                  supportsImage: m.input ? m.input.includes("image") : (prevModel?.supportsImage ?? false),
                  desktopProfile: m.input?.includes("image") ? m.desktopProfile : undefined,
                  contextWindow: m.contextWindow ?? prevModel?.contextWindow ?? 128_000,
                  maxTokens: m.maxTokens ?? prevModel?.maxTokens ?? 16_384,
                  headers: m.headers ?? prevModel?.headers ?? {},
                  reasoningLevels: m.reasoningLevels,
                };
              }),
            };
          });
          mockConfig = { ...mockConfig, modelsConfig, resolvedProviders };
          return null;
        }
        case "config_save_auth_key":
          if (probe.failAuthSaveOnce) {
            probe.failAuthSaveOnce = false;
            throw new Error("模拟密钥存储失败");
          }
          return null;
        case "auth_logout":
          return null;
        case "config_save_ui_prefs": {
          const next = p.prefs as import("@/types/ipc").UiPreferences | undefined;
          if (next) {
            mockConfig = { ...mockConfig, uiPrefs: next };
            mockTrayLocale = next.locale || mockTrayLocale;
            mockTrayTheme = next.theme === "dark" ? "dark" : "light";
            try {
              localStorage.setItem("pragent-mock-ui-prefs", JSON.stringify(next));
            } catch {
              // Ignore storage failures; the in-memory prefs still drive this session.
            }
          }
          return null;
        }
        case "tray_get_state":
          return {
            locale: mockTrayLocale,
            theme: mockTrayTheme,
            labels: mockTrayLocale.toLowerCase() === "en"
              ? { show: "Show Window", newSession: "New Session", toggleTheme: "Switch Theme", quit: "Quit App" }
              : { show: "显示窗口", newSession: "新建会话", toggleTheme: "切换主题", quit: "退出应用" },
          };
        case "tray_toggle_theme": {
          mockTrayTheme = mockTrayTheme === "dark" ? "light" : "dark";
          mockConfig = {
            ...mockConfig,
            uiPrefs: { ...mockConfig.uiPrefs, theme: mockTrayTheme },
          };
          return { ...mockConfig.uiPrefs };
        }
        case "tray_show_main":
        case "tray_new_session":
        case "tray_hide_menu":
        case "tray_quit_app":
        case "tray_open_session":
          return null;
        case "tray_run_status": {
          if (new URLSearchParams(window.location.search).get("trayRun") !== "active") {
            return {
              runningSessions: 0, waitingApproval: 0, waitingQuestion: 0, runningJobs: 0,
              recentSessions: [], activeJobs: [],
            } satisfies TrayRunStatus;
          }
          const summaries = allMockSummaries();
          const first = summaries[0];
          const second = summaries[1];
          const now = new Date().toISOString();
          const recent = [
            { summary: first, running: true, approval: true, jobs: 1 },
            { summary: second, running: false, approval: false, jobs: 0 },
          ].filter((item) => item.summary).map(({ summary, running, approval, jobs }) => ({
            sessionId: summary!.sessionId,
            title: summary!.name || summary!.previewText || "运行中的会话",
            cwd: summary!.cwd,
            sessionPath: summary!.sessionPath,
            updatedAt: now,
            running,
            waitingApproval: approval,
            waitingQuestion: false,
            jobCount: jobs,
          }));
          return {
            runningSessions: 1,
            waitingApproval: 1,
            waitingQuestion: 0,
            runningJobs: trayJobStopped ? 0 : 1,
            recentSessions: recent,
            activeJobs: trayJobStopped ? [] : [{
              jobId: "tray-job-1",
              sessionId: first?.sessionId ?? "mock-running",
              rootSessionId: first?.sessionId ?? "mock-running",
              runId: "mock-run",
              agentName: null,
              command: "pnpm test",
              cwd: first?.cwd ?? MOCK_CWD,
              status: "running",
              elapsedMs: 12_000,
              exitCode: null,
              notifyOnComplete: true,
            }],
          } satisfies TrayRunStatus;
        }
        case "fingerprint_reference": {
          if (p.action === "status") return reference;
          probe.calls.push(`reference:${p.action}`);
          return sleep(100).then(() => {
            reference = { ...reference, checkedAt: Date.now(), failed: probe.referenceOutcome === "failed" };
            if (probe.referenceOutcome === "updated") {
              reference.builtAt = "2026-12-20T01:00:00.000Z";
              reference.modelCount = 85;
            }
            return reference;
          });
        }
        case "test_model_fingerprint": {
          const progress = channelSender(p.onProgress as ChannelRef);
          return (async () => {
            const grade = probe.fingerprintOutcome === undefined ? "full" : probe.fingerprintOutcome;
            for (let completed = 0; completed < 3; completed++) {
              progress.send({ completed, retries: [null, null, null] });
              await sleep(150);
            }
            await probe.beforeFingerprintResult;
            if (grade === "retryExhausted") {
              for (const [attempt, seconds] of [[1, 2], [2, 5]]) {
                for (const waitSeconds of [seconds, 0]) {
                  progress.send({ completed: 2, retries: [null, null, { attempt, waitSeconds }] });
                  await sleep(650);
                }
              }
              progress.end();
              throw new Error("retryExhausted");
            }
            if (grade === "error" || grade === "rateLimited") {
              progress.end();
              throw new Error(grade === "error" ? "provider" : grade);
            }
            progress.send({ completed: 3, retries: [null, null, null] });
            await sleep(150);
            progress.end();
            const badgeVersion = grade === "full" ? probe.fingerprintVersion ?? null : null;
            const result: ModelFingerprint = {
              provider: p.provider, modelId: p.modelId, grade, badgeVersion,
              matchKind: grade === null ? null : grade !== "full" ? "crossFamily"
                : !badgeVersion ? "exact" : p.modelId === "deepseek-flash" ? "alias" : "snapshot",
              closest: badgeVersion ? `deepseek-v4.1-flash-${badgeVersion}` : grade === "full" ? p.modelId : "gpt-5.4",
              confidence: 0.91,
              targetRank: grade === null ? null : grade === "full" ? 1 : grade === "partial" ? 2 : 4,
              testedAt: Date.now(), referenceVersion: reference.builtAt,
            };
            mockConfig.modelFingerprints = [result, ...(mockConfig.modelFingerprints ?? []).filter(
              (r) => r.provider !== result.provider || r.modelId !== result.modelId
            )];
            return result;
          })();
        }
        case "config_fetch_models":
          if (p.baseUrl === "https://gpt.example.invalid/v1") {
            return [
              { id: "gpt-6.2-sol", reasoning: true },
              { id: "gpt-6.1-terra", reasoning: true, contextWindow: 350_000 },
            ];
          }
          // Deliberately mixed limits: imported models without provider limits must fall back
          // to the 500K / 128K defaults the settings UI promises.
          return [
            {
              id: "mock-sonnet",
              name: "Mock Sonnet",
              reasoning: true,
              input: ["text", "image"],
              contextWindow: 200_000,
              maxTokens: 32_000,
            },
            { id: "mock-defaults", name: "Mock Defaults", reasoning: false, input: ["text"] },
            {
              id: "mock-large",
              name: "Mock Large",
              reasoning: false,
              input: ["text"],
              contextWindow: 1_000_000,
              maxTokens: 64_000,
            },
          ];
        case "smart_context_clear":
          return 5;
        case "config_cancel_computer_use_probe":
          pendingProbes.get(p.requestId)?.();
          pendingProbes.delete(p.requestId);
          return null;
        case "config_probe_computer_use": {
          if (mockConfig.globalSettings.computerUse?.modelId) return { kind: "standard", reason: "dedicatedModel" };
          if (!mockParams.has("computerUseCandidate")) return { kind: "standard", reason: "notListed" };
          const route = { provider: "mock", modelId: "gpt-6.1-terra", baseUrl: "https://mock.invalid/v1" };
          if (!p.confirmed) return { kind: "candidate", route };
          if (mockParams.has("computerUseSlowProbe")) {
            return new Promise((resolve) => pendingProbes.set(p.requestId, () => resolve({
              kind: "tested", outcome: {
                status: "cancelled", cached: false, requests: 1,
                usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
              },
            })));
          }
          return { kind: "tested", outcome: {
            status: "verified", cached: false, requests: 2,
            usage: { input: 100, output: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 115 },
          } };
        }
        case "config_test_web_search": {
          const eng = String(p.engine || "auto");
          if (p.apiKey === "bad-key") {
            return { ok: false, latencyMs: 18, resultCount: 0, error: `${eng}: HTTP 401 Unauthorized` };
          }
          const engines = eng === "auto" ? ["mwmbl"] : [eng];
          mockWebSearchHealth = [...mockWebSearchHealth.filter((entry) => entry.engine !== engines[0]), {
            engine: engines[0], attempts: 1, successes: 1, failures: 0, consecutiveFailures: 0,
            averageLatencyMs: 32, lastLatencyMs: 32, lastError: null, lastUsedAt: Date.now(), status: "healthy",
          }];
          return {
            ok: true,
            usedEngine: engines[0],
            engines,
            latencyMs: 32,
            resultCount: 3,
            sampleTitle: "Mock Web Search Result",
          };
        }
        case "web_search_health":
          return mockWebSearchHealth;
        case "reset_web_search_health":
          mockWebSearchHealth = [];
          return null;
        case "system_list_shells":
          return [
            {
              id: "pwsh",
              label: "PowerShell 7 (pwsh)",
              program: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
              installed: true,
              isDefault: true,
            },
            {
              id: "git-bash",
              label: "Git Bash",
              program: "C:\\Program Files\\Git\\bin\\bash.exe",
              installed: true,
              isDefault: false,
            },
            {
              id: "powershell",
              label: "Windows PowerShell",
              program: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
              installed: true,
              isDefault: false,
            },
            {
              id: "cmd",
              label: "Command Prompt (cmd.exe)",
              program: "C:\\Windows\\System32\\cmd.exe",
              installed: true,
              isDefault: false,
            },
          ];
        case "system_pick_shell":
          return "D:\\tools\\custom-shell.exe";
        case "system_get_usage_stats": {
          const unpriced = new URLSearchParams(window.location.search).has("usageUnpriced") ? 48_000_000 : 0;
          return {
            today: "2026-11-28",
            totalTokens: 4_190_000_000,
            totalInputTokens: 3_354_000_000,
            totalOutputTokens: 836_000_000,
            totalCacheReadTokens: 2_780_000_000,
            totalCacheWriteTokens: 120_000_000,
            totalCostUsd: 1216.25,
            unpricedTokens: unpriced,
            unpricedModels: unpriced ? ["local/unpriced-model"] : [],
            totalSessions: 48,
            totalTurns: 620,
            activeDays: 19,
            daily: [
              { date: "2026-10-12", totalTokens: 420_000_000, inputTokens: 340_000_000, outputTokens: 80_000_000, cacheReadTokens: 280_000_000, costUsd: 105.4, unpricedTokens: 0, sessions: 5, turns: 64 },
              { date: "2026-10-20", totalTokens: 570_000_000, inputTokens: 460_000_000, outputTokens: 110_000_000, cacheReadTokens: 390_000_000, costUsd: 142.8, unpricedTokens: 0, sessions: 6, turns: 82 },
              { date: "2026-11-10", totalTokens: 780_000_000, inputTokens: 610_000_000, outputTokens: 170_000_000, cacheReadTokens: 510_000_000, costUsd: 194.2, unpricedTokens: 0, sessions: 9, turns: 110 },
              { date: "2026-11-18", totalTokens: 1_120_000_000, inputTokens: 900_000_000, outputTokens: 220_000_000, cacheReadTokens: 750_000_000, costUsd: 395.5, unpricedTokens: 0, sessions: 12, turns: 176 },
              { date: "2026-11-27", totalTokens: 820_000_000, inputTokens: 650_000_000, outputTokens: 170_000_000, cacheReadTokens: 540_000_000, costUsd: 256.8, unpricedTokens: 0, sessions: 9, turns: 118 },
              { date: "2026-11-28", totalTokens: 480_000_000, inputTokens: 380_000_000, outputTokens: 100_000_000, cacheReadTokens: 310_000_000, costUsd: 121.55, unpricedTokens: unpriced, sessions: 7, turns: 70 },
            ],
            modelDaily: [
              { date: "2026-10-12", modelKey: "deepseek-v4.1-flash", modelId: "deepseek-v4.1-flash", modelName: "DeepSeek-V4.1-Flash", totalTokens: 420_000_000, costUsd: 105.4 },
              { date: "2026-10-20", modelKey: "deepseek-v4.1-flash", modelId: "deepseek-v4.1-flash", modelName: "DeepSeek-V4.1-Flash", totalTokens: 570_000_000, costUsd: 142.8 },
              { date: "2026-11-10", modelKey: "deepseek-v4.1-flash", modelId: "deepseek-v4.1-flash", modelName: "DeepSeek-V4.1-Flash", totalTokens: 720_000_000, costUsd: 180.4 },
              { date: "2026-11-10", modelKey: "glm-5.3-flash", modelId: "glm-5.3-flash", modelName: "GLM-5.3-Flash", totalTokens: 60_000_000, costUsd: 13.8 },
              { date: "2026-11-18", modelKey: "deepseek-v4.1-flash", modelId: "deepseek-v4.1-flash", modelName: "DeepSeek-V4.1-Flash", totalTokens: 980_000_000, costUsd: 245.5 },
              { date: "2026-11-18", modelKey: "gpt-6.2-sol", modelId: "gpt-6.2-sol", modelName: "GPT-6.2-Sol", totalTokens: 140_000_000, costUsd: 150.0 },
              { date: "2026-11-27", modelKey: "deepseek-v4.1-flash", modelId: "deepseek-v4.1-flash", modelName: "DeepSeek-V4.1-Flash", totalTokens: 740_000_000, costUsd: 184.8 },
              { date: "2026-11-27", modelKey: "glm-5.4", modelId: "glm-5.4", modelName: "GLM-5.4", totalTokens: 80_000_000, costUsd: 72.0 },
              { date: "2026-11-28", modelKey: "deepseek-v4.1-flash", modelId: "deepseek-v4.1-flash", modelName: "DeepSeek-V4.1-Flash", totalTokens: 440_000_000, costUsd: 112.35 },
              { date: "2026-11-28", modelKey: "glm-5.3-flash", modelId: "glm-5.3-flash", modelName: "GLM-5.3-Flash", totalTokens: 40_000_000, costUsd: 9.2 },
            ],
            models: [
              { modelKey: "deepseek-v4.1-flash", modelId: "deepseek-v4.1-flash", modelName: "DeepSeek-V4.1-Flash", totalTokens: 3_870_000_000, inputTokens: 3_100_000_000, outputTokens: 770_000_000, cacheReadTokens: 2_610_000_000, cacheWriteTokens: 90_000_000, costUsd: 971.25, turns: 540 },
              { modelKey: "gpt-6.2-sol", modelId: "gpt-6.2-sol", modelName: "GPT-6.2-Sol", totalTokens: 140_000_000, inputTokens: 110_000_000, outputTokens: 30_000_000, cacheReadTokens: 72_000_000, cacheWriteTokens: 16_000_000, costUsd: 150.0, turns: 32 },
              { modelKey: "glm-5.3-flash", modelId: "glm-5.3-flash", modelName: "GLM-5.3-Flash", totalTokens: 100_000_000, inputTokens: 80_000_000, outputTokens: 20_000_000, cacheReadTokens: 58_000_000, cacheWriteTokens: 8_000_000, costUsd: 23.0, turns: 28 },
              { modelKey: "glm-5.4", modelId: "glm-5.4", modelName: "GLM-5.4", totalTokens: 80_000_000, inputTokens: 64_000_000, outputTokens: 16_000_000, cacheReadTokens: 40_000_000, cacheWriteTokens: 6_000_000, costUsd: 72.0, turns: 20 },
            ],
            breakdown: {
              systemPrompt: 62_363_000,
              toolDefinitions: 222_070_000,
              userMessages: 6_357_000,
              injectedContent: 48_395_000,
              skillInjections: 100_560_000,
              toolCalls: 2_371_540_000,
              modelThinking: 1_343_152_000,
              modelReply: 35_563_000,
            },
          };
        }
        case "system_doctor":
          return {
            agentDir: "C:/Users/demo/.pragent",
            settingsOk: true,
            modelsOk: true,
            authOk: true,
            providerCount: 1,
            modelCount: 4,
            shellName: "PowerShell 7 (pwsh)",
            shellProgram: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
            gitVersion: "git version 2.47.0",
            ripgrepAvailable: true,
            cwdExists: true,
            issues: [],
          };
        case "plugin_list":
          return [...(installedPlugin ? [installedPlugin] : []), ...(developmentPlugin ? [developmentPlugin] : [])];
        case "plugin_list_development":
          return developmentPlugin ? [developmentPlugin] : [];
        case "plugin_inspect": {
          const source = String(p.source ?? "");
          if (isPluginPackageSource(source)) {
            const candidate = packageFixtureFromSource(source);
            const digest = pluginFixtureDigest(candidate);
            if (developmentPlugin && developmentPlugin.id === candidate.id) {
              throw new Error("Cannot upgrade a development-linked plugin");
            }
            if (isBuiltinPluginId(candidate.id)) throw new Error("Cannot install a built-in plugin id");
            if (installedPlugin && installedPlugin.id === candidate.id) {
              if (installedPlugin.version !== "1.0.0" || candidate.version !== "2.0.0") {
                throw new Error("Plugin package must be a higher version than the installed plugin");
              }
              return {
                ...candidate,
                digest,
                enabled: false,
                upgrade: {
                  installedVersion: installedPlugin.version,
                  installedDigest: installedPlugin.digest,
                  installedEnabled: installedPlugin.enabled,
                  ...upgradeChanges,
                  requiresReenable: upgradeRequiresReenable,
                },
              };
            }
            return { ...candidate, digest, enabled: false };
          }
          return { ...pluginFixture, digest: pluginDigest, enabled: false };
        }
        case "plugin_install": {
          const source = String(p.source ?? "");
          const fixture = isPluginPackageSource(source)
            ? packageFixtureFromSource(source)
            : pluginFixture;
          const digest = pluginFixtureDigest(fixture);
          if (p.expectedDigest !== digest) throw new Error("Plugin inspection expired");
          if (installedPlugin) throw new Error("Plugin already installed");
          if (developmentPlugin && developmentPlugin.id === fixture.id) {
            throw new Error("Plugin is linked for development");
          }
          installedPlugin = { ...fixture, digest, enabled: false };
          return installedPlugin;
        }
        case "plugin_update": {
          const source = String(p.source ?? "");
          if (!isPluginPackageSource(source)) throw new Error("Plugin update requires a plugin package");
          const candidate = packageFixtureFromSource(source);
          const digest = pluginFixtureDigest(candidate);
          if (!installedPlugin) throw new Error("Plugin not installed");
          if (candidate.id !== installedPlugin.id) throw new Error("Plugin id mismatch");
          if (developmentPlugin && developmentPlugin.id === candidate.id) {
            throw new Error("Cannot upgrade a development-linked plugin");
          }
          if (p.expectedDigest !== digest) throw new Error("Plugin inspection expired");
          if (p.installedDigest !== installedPlugin.digest) throw new Error("Installed plugin changed");
          if (p.expectedEnabled !== installedPlugin.enabled) throw new Error("Installed plugin state changed");
          if (installedPlugin.version !== "1.0.0" || candidate.version !== "2.0.0") {
            throw new Error("Plugin package must be a higher version than the installed plugin");
          }
          installedPlugin = {
            ...candidate,
            digest,
            enabled: upgradeRequiresReenable ? false : installedPlugin.enabled,
          };
          return installedPlugin;
        }
        case "plugin_link_development":
          if (p.expectedDigest !== pluginDigest) throw new Error("Plugin inspection expired");
          developmentPlugin = { ...pluginFixture, enabled: false, digest: pluginDigest, developmentPath: MOCK_PLUGIN_SOURCE };
          return developmentPlugin;
        case "plugin_set_enabled":
          if (isBuiltinPluginId(p.id)) {
            return setBuiltinPluginEnabled(p.id, p.enabled === true);
          }
          if (developmentPlugin && p.id === developmentPlugin.id) {
            developmentPlugin = { ...developmentPlugin, enabled: p.enabled === true };
            return developmentPlugin;
          }
          if (!installedPlugin || p.id !== installedPlugin.id) throw new Error("Plugin not installed");
          installedPlugin = { ...installedPlugin, enabled: p.enabled === true };
          return installedPlugin;
        case "plugin_uninstall":
          if (developmentPlugin && p.id === developmentPlugin.id) developmentPlugin = null;
          else installedPlugin = null;
          return null;
        case "plugin_config_get":
          if (!pluginFixtureHasConfig || p.id !== pluginFixture.id) throw new Error("插件未声明配置");
          return { ...mockPluginConfig };
        case "plugin_config_set": {
          if (!pluginFixtureHasConfig || p.id !== pluginFixture.id) throw new Error("插件未声明配置");
          (probe.pluginConfigChanges ??= []).push(p);
          const change = p.change as { patch?: MockPluginConfig; reset?: boolean };
          if (change.reset === true) {
            mockPluginConfig = mockPluginConfigDefaults();
          } else if (change.patch && typeof change.patch === "object") {
            mockPluginConfig = { ...mockPluginConfig, ...change.patch };
          }
          return { ...mockPluginConfig };
        }
        case "plugin_runtime_status":
          return { ...mockPluginRuntimeStatus(String(p.id)) };
        case "plugin_service_restart": {
          const id = String(p.id);
          if (!pluginRuntimeIsService(id)) throw new Error("插件不是常驻服务");
          const current = mockPluginRuntimeStatus(id);
          const next: PluginRuntimeStatus = {
            ...current,
            state: "running",
            inFlight: 0,
            restartCount: current.restartCount + 1,
            lastRestartAt: Date.now(),
            retryAfterMs: 0,
            lastError: current.lastError,
          };
          mockPluginRuntime.set(id, next);
          return { ...next };
        }
        case "plugin_ui_state":
          return null;
        case "plugin_ui_call":
          return null;
        case "plugin_invoke": {
          const target = developmentPlugin?.id === p.id ? developmentPlugin : installedPlugin;
          if (!target?.enabled || p.command !== "verify") {
            throw new Error("Plugin command unavailable");
          }
          if (target === developmentPlugin && String(p.args).includes("fail")) {
            throw new Error("dev stack trace: expected fixture failure");
          }
          const value = (p.inputs as Record<string, string> | undefined)?.value || String(p.args ?? "");
          return {
            message: `夹具返回 ${value}`,
            prompt: `夹具草稿 ${value}`,
            ...(target === developmentPlugin ? { debugLog: `开发输出 ${value}` } : {}),
          };
        }
        case "resources_list": {
          const enabledPlugin = developmentPlugin?.enabled ? developmentPlugin : installedPlugin?.enabled ? installedPlugin : null;
          return {
            skills: mockSkills.filter((s) => s.enabled).map(({ body: _b, ...rest }) => rest),
            promptTemplates: [
              { name: "project-review", content: "Project review", location: `${p.cwd}/.pi/prompts/project-review.md`, source: "project" },
              ...(enabledPlugin?.prompts.map((prompt) => ({
                name: `plugin:${enabledPlugin.id}:prompt:${prompt.id}`,
                content: prompt.text, description: prompt.title, location: prompt.id, source: `plugin:${enabledPlugin.id}`,
              })) ?? []),
            ],
          };
        }
        case "purge_get_state":
          return buildMockPurgeOverview(resolveMockPurge(p.sessionId) ?? null);
        case "purge_update_settings": {
          const patch = (p.patch ?? {}) as PurgeSettingsPatch;
          const target = resolveMockPurge(p.sessionId);
          if (!target) throw new Error("Open a session before changing its purge switch");
          // Mutate in place: the object is owned by the session (or the pending map).
          if (typeof patch.enabled === "boolean") target.purge.enabled = patch.enabled;
          if (patch.mode) target.purge.mode = patch.mode;
          return buildMockPurgeOverview(target);
        }
        case "skills_list_all":
          return currentSkillsOverview(p.cwd);
        case "skills_set_enabled": {
          const target = mockSkills.find((s) => s.name === String(p.name ?? ""));
          if (target) target.enabled = Boolean(p.enabled);
          return currentSkillsOverview(p.cwd);
        }
        case "skills_read_content": {
          const loc = String(p.location ?? "");
          const found =
            mockSkills.find((s) => s.location === loc) ??
            mockExternalAgents.flatMap((g) => g.skills).find((s) => s.location === loc);
          return found
            ? {
                name: found.name,
                description: found.description,
                body: found.body,
                location: found.location,
                source: "source" in found ? found.source : "external",
                enabled: "enabled" in found ? found.enabled : true,
              }
            : { name: "unknown", description: "", body: "", location: loc, source: "global", enabled: true };
        }
        case "skills_save": {
          const params = (p.params ?? {}) as Record<string, any>;
          const name = String(params.name ?? "").trim();
          const description = String(params.description ?? "").trim();
          const body = String(params.body ?? "");
          const scope = params.scope === "project" ? "project" : "global";
          const orig = params.originalLocation ? String(params.originalLocation) : "";
          const existing = orig ? mockSkills.find((s) => s.location === orig) : undefined;
          if (existing) {
            existing.name = name;
            existing.description = description;
            existing.body = body;
            return { ...existing };
          }
          const base = scope === "project" ? `${MOCK_CWD}/.pi/skills` : "C:/Users/demo/.pragent/skills";
          const created = {
            name,
            description,
            location: `${base}/${name}/SKILL.md`,
            source: scope,
            enabled: true,
            body,
          };
          mockSkills.push(created);
          return created;
        }
        case "skills_delete": {
          const loc = String(p.location ?? "");
          const idx = mockSkills.findIndex((s) => s.location === loc);
          if (idx >= 0) mockSkills.splice(idx, 1);
          return null;
        }
        case "skills_scan_external_agents":
          return mockExternalAgents.map((g) => ({
            ...g,
            skills: g.skills.map(({ body: _b, ...s }) => ({
              ...s,
              alreadyInstalled: mockSkills.some((m) => m.name === s.name),
            })),
          }));
        case "skills_import": {
          const params = (p.params ?? {}) as Record<string, any>;
          const sources = Array.isArray(params.sources) ? params.sources.map(String) : [];
          const scope = params.scope === "project" ? "project" : "global";
          const overwrite = Boolean(params.overwrite);
          const imported: string[] = [];
          const skipped: string[] = [];
          const errors: string[] = [];
          for (const src of sources) {
            const candidate = mockExternalAgents
              .flatMap((g) => g.skills)
              .find((s) => s.location === src || s.sourceDir === src);
            const name = candidate?.name ?? (src.split(/[\\/]/).filter(Boolean).pop() || "imported-skill").replace(/\.md$/i, "");
            const existsIdx = mockSkills.findIndex((s) => s.name === name);
            if (existsIdx >= 0 && !overwrite) {
              skipped.push(name);
              continue;
            }
            const base = scope === "project" ? `${MOCK_CWD}/.pi/skills` : "C:/Users/demo/.pragent/skills";
            const item = {
              name,
              description: candidate?.description ?? `Imported skill (${name})`,
              location: `${base}/${name}/SKILL.md`,
              source: scope,
              enabled: true,
              body: candidate?.body ?? "Imported instructions.",
            };
            if (existsIdx >= 0) mockSkills[existsIdx] = item;
            else mockSkills.push(item);
            imported.push(name);
          }
          return { imported, skipped, errors };
        }
        case "skills_pick_source":
          return p.mode === "file"
            ? "C:/Users/demo/downloads/custom-skill/SKILL.md"
            : "C:/Users/demo/downloads/custom-skill";
        case "mcp_get_state":
        case "mcp_restart_all":
        case "mcp_restart_server":
          return mockMcpState();
        case "mcp_project_status":
          return projectMcpStatus(p.cwd);
        case "mcp_set_project_approval": {
          const { root } = trustStatus(p.cwd);
          const status = projectMcpStatus(root);
          if (p.approved && p.expectedRevision !== status.revision) throw new Error("Project MCP configuration changed");
          if (p.approved) approvedMcpRoots.add(root);
          else approvedMcpRoots.delete(root);
          return projectMcpStatus(root);
        }
        case "mcp_oauth_login":
          if (confidential(mockMcpServers[String(p.id)]) && !mockMcpClientSecrets.has(String(p.id))) throw new Error("Client secret missing");
          mockMcpSignedIn.add(String(p.id));
          return mockMcpState();
        case "mcp_oauth_logout":
          mockMcpSignedIn.delete(String(p.id));
          return mockMcpState();
        case "mcp_set_oauth_client_secret": {
          const id = String(p.id);
          if (p.expectedRevision !== `mock-client:${id}`) throw new Error("Client configuration changed");
          if (p.secret === null) mockMcpClientSecrets.delete(id);
          else mockMcpClientSecrets.add(id);
          mockMcpSignedIn.delete(id);
          return mockMcpState();
        }
        case "mcp_save_server":
          mockMcpServers[String(p.id)] = p.server as McpServerConfig;
          return mockMcpState();
        case "mcp_read_app_preview": {
          const server = mockMcpState().servers.find((entry) => entry.id === p.id);
          if (!server?.supportsResources || !server.tools.some((tool) => tool.name === p.toolName && tool.appResourceUri === p.uri)) {
            throw new Error("MCP App preview is unavailable");
          }
          if (p.toolName === "write_note") return `<main><div id="root"></div></main>\n<script>window.__mockAppRan = true</script>`;
          return `<!doctype html><html><head><base href="https://mcp-preview.invalid/" />
            <link rel="stylesheet" href="https://mcp-preview.invalid/main.css" />
            <meta http-equiv="refresh" content="0;url=https://mcp-preview.invalid/" /></head>
            <body><main><h2>Note dashboard</h2><p onclick="window.__mockAppRan = true" style="background:url(https://mcp-preview.invalid/image)">Read-only <strong>summary</strong>.</p></main>
            <script>window.__mockAppRan = true</script><style>@import "https://mcp-preview.invalid/style";</style>
            <img src="https://mcp-preview.invalid/image" onerror="window.__mockAppRan = true" />
            <iframe src="https://mcp-preview.invalid/frame"></iframe><form action="https://mcp-preview.invalid/form"><input name="q" /></form>
            <svg><a href="https://mcp-preview.invalid/svg">Foreign content</a></svg>
            <a href="https://mcp-preview.invalid/link">Link label</a></body></html>`;
        }
        case "mcp_list_resources":
        case "mcp_read_resource": {
          const id = String(p.id);
          const server = mockMcpState().servers.find((server) => server.id === id);
          if (!mockMcpServers[id]?.allowResources || !server?.supportsResources) throw new Error("Resource access is disabled");
          if (cmd === "mcp_read_resource") {
            const uri = String(p.uri);
            return { server: id, uri, truncated: false, contents: [
              { uri, mimeType: "text/html", text: "<strong>Literal resource text</strong>", binaryOmitted: false },
              { uri: "notes://attachment", mimeType: "image/png", text: null, binaryOmitted: true },
            ] };
          }
          const entries = p.templates ? [{ name: "Note by ID", uriTemplate: "notes://items/{id}" }]
            : p.cursor === "next-page" ? [{ name: "Second note", uri: "notes://items/2" }]
              : [{ name: "First note", uri: "notes://items/1" }];
          return { server: id, entries, nextCursor: p.templates || p.cursor ? null : "next-page", truncated: false };
        }
        case "mcp_subscribe_resource":
        case "mcp_unsubscribe_resource": {
          const id = String(p.id);
          const uri = String(p.uri);
          if (!mockMcpServers[id]?.allowResources) throw new Error("Resource access is disabled");
          const current = mockMcpSubscriptions.get(id) ?? new Set<string>();
          if (cmd === "mcp_subscribe_resource") {
            current.add(uri);
            if (!mockMcpPendingNotifications.some((item) => item.kind === "resourceUpdated" && item.server === id && item.uri === uri)) {
              mockMcpPendingNotifications.push({ kind: "resourceUpdated", server: id, uri });
            }
          } else {
            current.delete(uri);
          }
          mockMcpSubscriptions.set(id, current);
          return null;
        }
        case "mcp_subscribed_resources":
          return [...(mockMcpSubscriptions.get(String(p.id)) ?? [])];
        case "mcp_list_prompts": {
          const id = String(p.id);
          const server = mockMcpState().servers.find((server) => server.id === id);
          if (!server || server.disabled) throw new Error("MCP server is disabled");
          const entries = p.cursor === "next-page"
            ? [{ name: "release_notes", title: "Release notes", description: "Draft release notes", arguments: [] }]
            : [{ name: "summarize", title: "Summarize", description: "Summarize a note", arguments: [{ name: "topic", description: "Topic to summarize", required: true }] }];
          return { server: id, entries, nextCursor: p.cursor ? null : "next-page", truncated: false };
        }
        case "mcp_get_prompt": {
          const id = String(p.id);
          const name = String(p.name);
          const args = (p.arguments ?? {}) as Record<string, string>;
          if (name === "summarize" && !args.topic?.trim()) throw new Error("Missing required argument: topic");
          return {
            server: id,
            name,
            description: "Mock prompt",
            messages: [{ role: "user", content: [{ type: "text", text: `Prompt ${name}: ${args.topic ?? ""}`.trim() }] }],
            truncated: false,
          };
        }
        case "mcp_drain_notifications": {
          const serverId = typeof p.id === "string" ? p.id : null;
          if (!serverId) return mockMcpPendingNotifications.splice(0);
          const hits = mockMcpPendingNotifications.filter((item) => item.server === serverId);
          for (const hit of hits) {
            const index = mockMcpPendingNotifications.indexOf(hit);
            if (index >= 0) mockMcpPendingNotifications.splice(index, 1);
          }
          return hits;
        }
        case "mcp_set_tool_exposure": {
          const server = mockMcpServers[String(p.id)];
          const overrides = { ...server.toolExposure };
          if (p.exposure) overrides[String(p.toolName)] = p.exposure as McpToolExposure;
          else delete overrides[String(p.toolName)];
          mockMcpServers[String(p.id)] = { ...server, toolExposure: overrides };
          return mockMcpState();
        }

        // Sessions
        case "session_list": {
          // `?sessions=many` seeds a long workspace so the sidebar's 5-session preview fold
          // and its "show the rest" affordance can be exercised.
          const manySessions = bulkSessionSummaries();
          const ids = Array.isArray(p.sessionIds) ? new Set(p.sessionIds) : null;
          const summaries = [...Array.from(addedSessions.values(), (item) => {
            const extraEntries = appendedEntries.get(item.sessionId) ?? [];
            const allEntries = [...item.linearEntries, ...extraEntries];
            let firstUserText = "";
            for (const entry of allEntries) {
              if (entry.kind !== "message" || entry.message.role !== "user") continue;
              const textPart = entry.message.content.find((part) => part.type === "text");
              if (textPart && textPart.type === "text" && textPart.text.trim()) {
                firstUserText = textPart.text.trim().slice(0, 120);
                break;
              }
            }
            return {
              sessionId: item.sessionId, sessionPath: item.sessionPath, name: item.name,
              cwd: item.cwd, projectCwd: item.worktree?.projectCwd,
              previewText: firstUserText || item.name || "New session",
              updatedAt: new Date().toISOString(), entryCount: item.totalEntries + extraEntries.length,
              hasUserMessage: allEntries.some((entry) => entry.kind === "message" && entry.message.role === "user"),
            };
          }), ...(scenario === "empty" ? [] : buildSessionList(scenario)), ...manySessions];
          return summaries
            .filter((item) => !deletedSessionPaths.has(item.sessionPath) && (!ids || ids.has(item.sessionId)))
            .map((item) =>
              clearedSessionIds.has(item.sessionId)
                ? { ...item, name: undefined, previewText: "New session", entryCount: 0, hasUserMessage: false }
                : item
            )
            .slice(0, Number(p.limit ?? 100));
        }
        case "session_search": {
          const query = String(p.query ?? "").trim().toLowerCase();
          const filters = p.filters as SessionSearchFilters | undefined;
          const archived = filters?.archivedSessionIds.includes(session.sessionId) ?? false;
          if ((filters?.project && normalizeWorkspacePathKey(filters.project) !== normalizeWorkspacePathKey(session.cwd))
            || (filters?.archive === "archived" ? !archived : filters?.archive !== "all" && archived)
            || (filters?.updatedSince && Date.parse(filters.updatedSince) > Date.now())) return { hits: [], limited: false };
          const entries = mockSearchBranch && filters?.includeOldBranches && session.activeLeafId !== oldSearchEntry.id
            ? [...session.linearEntries, oldSearchEntry] : session.linearEntries;
          const hits = query ? entries.flatMap((entry) => {
            if (entry.kind !== "message" || (entry.message.role !== "user" && entry.message.role !== "assistant")) return [];
            const part = entry.message.content.find((part) => part.type === "text" && part.text.toLowerCase().includes(query));
            if (!part || part.type !== "text") return [];
            return [{ sessionId: session.sessionId, sessionPath: session.sessionPath, cwd: session.cwd,
              sessionName: session.name ?? null, entryId: entry.id, snippet: part.text,
              branchLeafId: entry === oldSearchEntry && session.activeLeafId !== oldSearchEntry.id ? oldSearchEntry.id : null }];
          }) : [];
          return { hits: hits.slice(0, 100), limited: hits.length > 100, limitReason: hits.length > 100 ? "hits" : undefined };
        }
        case "session_preview_file_rewind":
          if (!rewindScenario || p.sessionId !== session.sessionId || p.turnId !== "u1") throw new Error("Turn not recorded");
          return { token: "mock-rewind-preview", files: [{ path: "src/lib/format.ts", action: "restore" }] };
        case "session_apply_file_rewind":
          if (rewindScenario === "conflict" || p.token !== "mock-rewind-preview") throw new Error("File changed or is no longer safe to restore: src/lib/format.ts");
          return 1;
        case "session_compact": {
          const out = channelSender(p.onEvent as ChannelRef);
          out.send({ type: "compactionStart", reason: "manual" });
          out.send(compactSession(p.sessionId, "手动压缩摘要"));
          out.end();
          return probe.afterCompaction;
        }
        case "session_load": {
          const targetPath = String(p.sessionPath ?? "");
          if (addedSessions.has(targetPath)) {
            const loaded = addedSessions.get(targetPath)!;
            return withHistory({ ...loaded, worktreeUnavailable: Boolean(loaded.worktree && gitScenario === "missing-worktree") });
          }
          if (!targetPath || targetPath === session.sessionPath) return withHistory(session);
          const summary = allMockSummaries().find((item) => item.sessionPath === targetPath);
          if (!summary) {
            // Never fall back to the currently open conversation: that would show its
            // transcript under a different workspace's row.
            const fallbackId = targetPath.split(/[\\/]/).pop()?.replace(/\.jsonl$/i, "") || "unknown-session";
            return {
              ...buildSession("empty"),
              sessionId: fallbackId,
              sessionPath: targetPath,
              name: undefined,
            };
          }
          // Build independent history for every other session. Spreading the currently open
          // session here used to leak its `linearEntries` into the switched-to conversation.
          const base = buildSession("empty");
          const stamp = Date.now();
          const otherUserId = `${summary.sessionId}-user`;
          const otherAssistantId = `${summary.sessionId}-assistant`;
          const otherEntries: DisplayEntry[] = [
            {
              kind: "message",
              id: otherUserId,
              timestamp: new Date(stamp - 60_000).toISOString(),
              message: {
                role: "user",
                content: [{ type: "text", text: summary.previewText || summary.name || "…" }],
                timestamp: stamp - 60_000,
              },
            },
            {
              kind: "message",
              id: otherAssistantId,
              timestamp: new Date(stamp - 50_000).toISOString(),
              message: {
                role: "assistant",
                content: [{ type: "text", text: `这是「${summary.name ?? summary.previewText}」的会话内容。` }],
                api: "anthropic-messages",
                provider: MOCK_PROVIDER,
                model: MOCK_MODEL,
                timestamp: stamp - 50_000,
              },
            },
          ];
          const otherSession: SessionLoadedState = {
            ...base,
            sessionId: summary.sessionId,
            sessionPath: summary.sessionPath,
            cwd: summary.cwd,
            name: summary.name,
            linearEntries: otherEntries,
            totalEntries: otherEntries.length,
            activeLeafId: otherAssistantId,
            // Never inherit the previously open conversation's purge switch.
            purge: resolveMockPurge(summary.sessionId)?.purge ?? offPurge(),
          };
          otherSessions.set(summary.sessionId, otherSession);
          return withHistory(otherSession);
        }
        case "session_switch_branch":
          if (mockSearchBranch && p.targetEntryId === oldSearchEntry.id && p.sessionId === session.sessionId) {
            if (p.requiredEntryId !== oldSearchEntry.id || p.summarizeAbandoned) throw new Error("Invalid search jump");
            session.activeLeafId = oldSearchEntry.id;
            session.linearEntries = [oldSearchEntry];
            session.totalEntries = 1;
          }
          return withHistory(loadedSession(p.sessionId) ?? session);
        case "session_fork": {
          const source = loadedSession(p.sessionId) ?? session;
          const entries = rawHistoryEntries(source);
          const index = entries.findIndex((entry) => entry.id === p.entryId);
          if (index < 0) throw new Error("Entry not found");
          const prefix = entries.slice(0, index + (p.beforeUserMessage ? 0 : 1));
          const linearEntries = visibleHistoryEntries(prefix).filter((entry) => entry.kind !== "label");
          const sessionId = `mock-fork-${addedSessions.size + 1}`;
          const sessionPath = `${MOCK_CWD}/.pragent/sessions/${sessionId}.jsonl`;
          const isolated = p.worktreeRevision && worktreeData(source.worktree?.projectCwd ?? source.cwd, p.worktreeRevision);
          const forked = { ...source, ...(isolated || {}), sessionId, sessionPath, linearEntries,
            name: isolated ? "派生独立会话" : undefined,
            activeLeafId: prefix[prefix.length - 1]?.id ?? null,
            totalEntries: linearEntries.length };
          const inheritedLabels = prefix.filter((entry): entry is MockLabel => entry.kind === "label");
          if (inheritedLabels.length) appendedEntries.set(sessionId, inheritedLabels);
          addedSessions.set(sessionPath, forked);
          return withHistory(forked);
        }
        case "session_import_scan": {
          const source = String(p.source || "zcode");
          const isZcode = source === "zcode";
          const isDsh = source === "dsh";
          const sourceMeta = source === "claude-code"
            ? { prefix: "claude-mock", label: "Claude Code", root: "C:/Users/mock/.claude/projects" }
            : source === "codex"
              ? { prefix: "codex-mock", label: "Codex CLI", root: "C:/Users/mock/.codex/sessions" }
              : source === "generic"
                ? { prefix: "generic-mock", label: "通用 JSONL", root: "C:/Users/mock/.pragent/import" }
                : isZcode
                  ? { prefix: "zcode-mock", label: "ZCode", root: "C:/Users/mock/.zcode/cli/db/db.sqlite" }
                  : { prefix: "session-mock", label: "DeepSeek Harness", root: "C:/Users/mock/.dsh/sessions" };
          const params = new URLSearchParams(window.location.search);
          const sessions = [
            {
              id: `${sourceMeta.prefix}-1`,
              title: isZcode ? "ZCode 历史会话" : isDsh ? "DeepSeek Harness 历史会话" : `${sourceMeta.label} 历史会话`,
              cwd: MOCK_CWD,
              updatedAt: new Date().toISOString(),
              messageCount: 6,
              preview: isZcode ? "来自 ZCode 的示例消息" : isDsh ? "来自 DeepSeek Harness 的示例消息" : `来自 ${sourceMeta.label} 的示例消息`,
              isChild: false,
              alreadyImported: false,
            },
            {
              id: `${sourceMeta.prefix}-2`,
              title: isZcode ? "已导入的会话" : isDsh ? "已导入的 DSH 会话" : `已导入的 ${sourceMeta.label} 会话`,
              cwd: MOCK_CWD,
              updatedAt: new Date().toISOString(),
              messageCount: 2,
              preview: "这条会话已经导入过",
              isChild: false,
              alreadyImported: true,
            },
            {
              id: `${sourceMeta.prefix}-3`,
              title: isZcode ? "另一个项目的会话" : isDsh ? "另一个项目的 DSH 会话" : `另一个项目的 ${sourceMeta.label} 会话`,
              cwd: "C:/Users/mock/other-project",
              updatedAt: new Date(Date.now() - 86_400_000).toISOString(),
              messageCount: 3,
              preview: "来自另一个文件夹的示例消息",
              isChild: false,
              alreadyImported: false,
            },
          ];
          if (params.has("importBulk")) {
            for (let i = 0; i < 60; i += 1) {
              sessions.push({
                id: `bulk-${i}`,
                title: `批量导入会话 ${i + 1}`,
                cwd: MOCK_CWD,
                updatedAt: new Date(Date.now() - (i + 1) * 60_000).toISOString(),
                messageCount: 1,
                preview: `批量导入示例 ${i + 1}`,
                isChild: false,
                alreadyImported: false,
              });
            }
          }
          const scan = {
            source,
            available: true,
            root: sourceMeta.root,
            error: null,
            warnings: params.has("importWarn")
              ? ["DSH 会话尾部不完整，已恢复有效前缀"]
              : [],
            sessions,
          };
          // `importDelay=dsh` lets the test switch sources while a scan is still in flight.
          return params.get("importDelay") === source ? sleep(1200).then(() => scan) : scan;
        }
        case "session_import_apply": {
          const ids = Array.isArray(p.ids) ? p.ids.map(String) : [];
          return {
            imported: ids.map((id) => ({
              id,
              title: id,
              sessionPath: `${MOCK_CWD}/.pragent/sessions/${id}.jsonl`,
              cwd: String(p.cwd || MOCK_CWD),
            })),
            failed: [],
            warnings: new URLSearchParams(window.location.search).has("importWarn")
              ? ["导入时仅保留了有效前缀"]
              : [],
          };
        }
        case "session_create": {
          const base = buildSession("empty");
          const cwd = String(p.cwd || MOCK_CWD);
          const isolated = p.worktreeRevision && worktreeData(cwd, p.worktreeRevision);
          const sessionId = isolated
            ? `mock-worktree-${addedSessions.size + 1}`
            : `mock-new-${addedSessions.size + 1}`;
          const createdPurge = offPurge();
          mockSessionPurge.set(sessionId, createdPurge);
          const created = {
            ...base,
            purge: createdPurge,
            cwd,
            ...(isolated || {}),
            sessionId,
            sessionPath: `${MOCK_CWD}/.pragent/sessions/${sessionId}.jsonl`,
            name: isolated ? "独立会话" : base.name,
            activeProvider:
              typeof p.provider === "string" && p.provider ? p.provider : base.activeProvider,
            activeModelId:
              typeof p.modelId === "string" && p.modelId ? p.modelId : base.activeModelId,
            thinkingLevel:
              typeof p.thinkingLevel === "string" && p.thinkingLevel
                ? (p.thinkingLevel as SessionLoadedState["thinkingLevel"])
                : base.thinkingLevel,
          };
          // Every created session must be listed immediately (even before its first prompt);
          // the sidebar keeps running sessions visible and `sendPrompt` patches the row too.
          addedSessions.set(created.sessionPath, created);
          return created;
        }
        case "session_get_tree":
          {
            const entries = rawHistoryEntries(loadedSession(p.sessionId) ?? session);
            const labels = historyLabels(entries);
            return visibleHistoryEntries(entries).filter((e) => e.kind !== "label").map((e, i, all) => ({
            id: e.id,
            parentId: i === 0 ? null : all[i - 1].id,
            entryType: e.kind === "bashExecution" ? "bash" : e.kind,
            timestamp: e.timestamp,
            previewText: e.id,
            label: labels.get(e.id),
            isOnActivePath: true,
            }));
          }
        case "session_set_label":
          appendHistory(p.sessionId, [{
            kind: "label", id: crypto.randomUUID(), timestamp: new Date().toISOString(),
            targetId: p.targetId, label: p.label,
          }]);
          return null;
        case "session_rename":
        case "session_rename_by_path":
          return null;
        case "session_delete":
          deletedSessionPaths.add(String(p.sessionPath));
          return null;
        case "session_clear": {
          const sid = String(p.sessionId ?? "");
          const target = loadedSession(sid);
          if (!target) throw new Error("Session is not loaded");
          if (probe.activeRuns > 0) throw new Error("Cannot clear a running session. Stop the run first.");
          const base = buildSession("empty");
          const clearedPurge = offPurge();
          mockSessionPurge.set(sid, clearedPurge);
          appendedEntries.delete(sid);
          mockRecovered.delete(sid);
          clearedSessionIds.add(sid);
          const cleared: SessionLoadedState = {
            ...base,
            sessionId: target.sessionId,
            sessionPath: target.sessionPath,
            cwd: target.cwd,
            worktree: target.worktree,
            worktreeUnavailable: target.worktreeUnavailable,
            name: undefined,
            activeLeafId: null,
            activeProvider: target.activeProvider,
            activeModelId: target.activeModelId,
            thinkingLevel: target.thinkingLevel,
            planMode: false,
            purge: clearedPurge,
            goalState: null,
            todoList: [],
            timelineView: base.timelineView,
            teamView: base.teamView,
            linearEntries: [],
            totalEntries: 0,
            recoveredInputs: [],
            hasUnknownToolOutcomes: false,
            contextStats: {
              ...base.contextStats,
              contextWindow: target.contextStats.contextWindow,
              compactionCount: 0,
              messagesTokens: 0,
              uncachedInputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 0,
            },
          };
          if (addedSessions.has(target.sessionPath)) {
            addedSessions.set(target.sessionPath, cleared);
          } else if (sid === session.sessionId) {
            Object.assign(session, cleared);
          }
          return cleared;
        }
        case "subagent_list_tree": {
          const running = new URLSearchParams(window.location.search).get("subagents") === "running";
          const now = Date.now();
          return {
            rootSessionId: session.sessionId,
            running: running ? 3 : 0,
            limit: 4,
            subagents: running
              ? [1, 2, 3].map((index) => ({
                  childId: `mock-subagent-${index}`,
                  parentSessionId: session.sessionId,
                  rootSessionId: session.sessionId,
                  name: `worker-${index}`,
                  label: `worker-${index}`,
                  mode: "spawn",
                  provider: MOCK_PROVIDER,
                  modelId: MOCK_MODEL,
                  status: "running",
                  delegationDepth: 1,
                  createdAt: now - index * 3_000,
                  startedAt: now - index * 3_000,
                  sessionPath: `${MOCK_CWD}/.pragent/sessions/mock-subagent-${index}.jsonl`,
                }))
              : [],
          };
        }
        case "team_set_enabled": {
          const nextEnabled = Boolean(p.enabled);
          const nextTeam = { ...(session.teamView ?? { tasks: [] }), enabled: nextEnabled };
          session.teamView = nextTeam;
          return nextTeam;
        }
        case "task_list_artifacts":
        case "task_edit_artifact":
        case "task_artifact_destination": {
          const target = p.target as TaskEvidenceTarget;
          const key = JSON.stringify([p.sessionId, target]);
          const snapshot = mockTaskArtifacts.get(key) ?? { revision: "artifacts-initial", cwd: session.cwd, items: [] };
          if (cmd === "task_list_artifacts") return structuredClone(snapshot);
          if (p.revision !== snapshot.revision) throw new Error("The active branch changed.");
          if (cmd === "task_artifact_destination") {
            const item = snapshot.items.find((entry) => entry.id === p.id);
            if (!item) throw new Error("Artifact not found");
            return (item.kind === "file" ? { kind: item.kind, path: item.path } : { kind: item.kind, url: item.url }) satisfies TaskArtifactLink;
          }
          const edit = p.edit as TaskArtifactEdit;
          if (edit.action === "add") {
            if (edit.link.kind === "file" && edit.link.path !== "src/lib/format.ts") throw new Error("The artifact file is not available in this workspace");
            if (edit.link.kind === "link" && !/^https:\/\/[^?]+$/.test(edit.link.url)) throw new Error("Use an HTTPS link without credentials or query parameters");
            snapshot.items.push({ ...edit.link, id: crypto.randomUUID(), label: edit.label });
          } else {
            snapshot.items = snapshot.items.filter((entry) => entry.id !== edit.id);
          }
          snapshot.revision = crypto.randomUUID();
          mockTaskArtifacts.set(key, snapshot);
          return structuredClone(snapshot);
        }
        case "task_get_evidence": return (async () => {
          if (mockTaskEvidence === "slow") await sleep(650);
          if (!mockTaskEvidence || p.sessionId !== session.sessionId) return null;
          const target = p.target as TaskEvidenceTarget;
          if (target.kind === "timeline" && target.treeId === "receipt-tree" && target.taskId === "timeline-test") {
            const edit = (tool: string, content: string) => ({
              id: "file-format", path: "src/lib/format.ts", tool, addedLines: 1, removedLines: 0, truncated: false,
              hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: "add" as const, newLine: 1, content }] }],
            });
            if (mockTaskEvidence === "verification") {
              return {
                sourceAgent: null, truncated: false,
                edits: [edit("edit", "return formattedDuration;")],
                verifications: [
                  {
                    id: "verification-model", summary: "修复后格式化测试通过", reproduce: "pnpm test -- format",
                    before: "1 failed", after: "1 passed", status: "passed", truncated: false,
                  },
                  {
                    id: "verification-command", summary: "复测 pnpm test -- format", reproduce: "pnpm test -- format",
                    before: "1 failed", after: "1 passed", status: "passed",
                    source: "command", exitCode: 0, truncated: false,
                  },
                ],
                commands: [
                  { id: "verify-repair", command: "pnpm test -- format", output: "format suite: 1 failed", exitCode: 1, outcome: "failed", isTest: true, truncated: false,
                    verificationRun: { status: "failed", attempt: 1, action: "repair" } },
                  { id: "verify-stop", command: "pnpm test -- format", output: "format suite: 1 failed again", exitCode: 1, outcome: "failed", isTest: true, truncated: false,
                    verificationRun: { status: "failed", attempt: 2, action: "stop" } },
                  { id: "verify-pass", command: "pnpm test -- format", output: "format suite: 12 passed", exitCode: 0, outcome: "succeeded", isTest: true, truncated: false,
                    verificationRun: { status: "passed", attempt: 1, action: "verified" } },
                  { id: "verify-unverified", command: "pnpm test -- format --watch", output: "background job started", exitCode: null, outcome: "notRecorded", isTest: true, truncated: false,
                    verificationRun: { status: "unverified", attempt: 1, action: "unverified" } },
                  { id: "plain-command", command: "pnpm lint", output: "lint ok", exitCode: 0, outcome: "succeeded", isTest: false, truncated: false },
                ],
              } satisfies TaskEvidence;
            }
            return {
              sourceAgent: null, truncated: false,
              edits: [edit("edit", "return formattedDuration;")],
              ...(mockTaskEvidence === "net" ? {
                netChanges: [edit("net", "return finalDuration;")],
                observedChanges: [edit("observed", "return externalDuration;")],
                unverifiedEdits: true,
                limitedObservations: true,
              } : {}),
              commands: [{ id: "test-format", command: "pnpm test", output: "format suite: 12 passed", exitCode: 0, outcome: "succeeded", isTest: true, truncated: false }],
            } satisfies TaskEvidence;
          }
          if (target.kind === "team" && target.taskId === "team-failed") {
            return {
              sourceAgent: "build-worker", truncated: false,
              edits: [{ id: "file-build", path: "src/build.rs", tool: "write", addedLines: 1, removedLines: 0, truncated: false,
                hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: "add", newLine: 1, content: "fn verify_build() {}" }] }] }],
              commands: [
                { id: "test-build", command: "cargo test", output: "1 failed", exitCode: 101, outcome: "failed", isTest: true, truncated: false },
                { id: "test-background", command: "go test ./...", output: "background job started", exitCode: null, outcome: "notRecorded", isTest: true, truncated: false },
              ],
            } satisfies TaskEvidence;
          }
          return null;
        })();

        case "jobs_list":
          return Array.from(mockJobs.values()).filter((record) => record.root === p.sessionId).map(({ job, startedAt }) =>
            mockJobSummary(job.status === "running" ? { ...job, elapsedMs: Date.now() - startedAt } : job));
        case "jobs_recovered":
          return p.sessionId === session.sessionId && new URLSearchParams(window.location.search).get("jobs") === "recovered"
            ? [{
                jobId: "bash-recovered-output", command: "pnpm test --watch", cwd: MOCK_CWD,
                startedAt: Date.now() - 90_000, logTail: "Running 3 test files...\n✓ first.test.ts\n", logTruncated: false,
              }]
            : [];
        case "jobs_receipts":
          return p.sessionId === session.sessionId && new URLSearchParams(window.location.search).get("jobs") === "receipts"
            ? [{ jobId: "bash-previous-result", runId: "previous-run-id", status: "failed", elapsedMs: 1250, exitCode: 9, finishedAt: 1796000000000 }]
            : [];
        case "jobs_wake": {
          // Mirrors the backend: a completion is injected into the live run instead of being
          // queued as a visible prompt. With no live run the caller starts a fresh turn.
          const record = mockJobs.get(p.jobId);
          if (!record || record.root !== p.sessionId) return "unavailable";
          return mockRuns.has(p.sessionId) ? "injected" : "no-run";
        }
        case "jobs_snapshot":
        case "jobs_stop": {
          if (p.jobId === "tray-job-1") {
            trayJobStopped = true;
            return {
              jobId: "tray-job-1", sessionId: p.sessionId, rootSessionId: p.sessionId, runId: "mock-run", agentName: null,
              command: "pnpm test", cwd: MOCK_CWD, status: "cancelled", elapsedMs: 12_000,
              exitCode: null, notifyOnComplete: true,
            } satisfies BashJobSummary;
          }
          const record = mockJobs.get(p.jobId);
          if (!record || record.root !== p.sessionId) throw new Error("Background job is not available in this session.");
          const { job, startedAt } = record;
          if (cmd === "jobs_snapshot") {
            const elapsedMs = Date.now() - startedAt;
            return job.status === "running" ? { ...job, elapsedMs, output: `${job.output}${elapsedMs > 1800 ? "watcher still running\n" : ""}` } : { ...job };
          }
          if (job.status === "running") {
            job.status = "stopping";
            setTimeout(() => {
              job.elapsedMs = Date.now() - startedAt;
              job.status = "cancelled";
              job.output += "watcher stopped\n";
            }, 150);
          }
          return mockJobSummary(job);
        }

        // Agent
        case "agent_run_report": return mockRunReports.get(p.sessionId) ?? null;
        case "agent_run_inline_bash": {
          const sessionId = String(p.sessionId);
          const command = String(p.command);
          const excludeFromContext = Boolean(p.excludeFromContext);
          const out = channelSender(p.onEvent as ChannelRef);
          mockInlineAborts.delete(sessionId);
          return (async () => {
            out.send({ type: "inlineBashStart", command, excludeFromContext });
            let output = "";
            for (let i = 0; i < 4; i += 1) {
              await sleep(600);
              if (mockInlineAborts.has(sessionId)) throw new Error("Inline command cancelled");
              output += `mock line ${i + 1}\n`;
              out.send({ type: "inlineBashDelta", delta: `mock line ${i + 1}\n` });
            }
            const timestamp = Date.now();
            const entry: DisplayEntry = {
              kind: "bashExecution" as const,
              id: `inline-${++runSeq}`,
              timestamp: new Date(timestamp).toISOString(),
              command,
              output,
              exitCode: 0,
              cancelled: false,
              truncated: false,
              excludeFromContext,
            };
            appendHistory(sessionId, [entry]);
            return entry;
          })();
        }
        case "agent_prompt": {
          const run = mockRuns.get(p.sessionId);
          const promptText = String(p.text ?? "");
          const promptImages = Array.isArray(p.images) ? (p.images as ImageAttachment[]) : [];
          const mode = p.mode === "followUp" ? "followUp" : "steer";
          if (run) {
            run.items.push({
              id: crypto.randomUUID(), text: promptText, images: promptImages,
              mode, createdAt: Date.now(),
            });
            emitMockQueue(p.sessionId, run);
            if (mode === "steer") run.onComputerSteer?.();
            return { runId: run.runId, queued: true };
          }
          // Persist the prompt up front (like the backend does before calling the
          // model) so a failed run still leaves a retryable user message behind.
          const userEntry: DisplayEntry = {
            kind: "message",
            id: `mock-user-${Date.now()}-${Math.random()}`,
            timestamp: new Date().toISOString(),
            message: {
              role: "user",
              timestamp: Date.now(),
              content: [
                { type: "text", text: promptText },
                ...promptImages.map((im) => ({
                  type: "image" as const,
                  data: im.data,
                  mimeType: im.mimeType,
                })),
              ],
            },
          };
          void streamReply(
            p.sessionId,
            promptText,
            p.onEvent as ChannelRef,
            (entries) => appendHistory(p.sessionId, entries),
            userEntry,
            // The optimistic bubble already shows this prompt.
            false,
            promptText === "测试自动压缩上下文" ? () => compactSession(p.sessionId, "自动压缩摘要") : undefined,
          );
          return { runId: mockRuns.get(p.sessionId)?.runId, queued: false };
        }
        case "agent_send_recovered": {
          if (mockRuns.has(p.sessionId)) throw new Error("Agent is running");
          const items = mockRecovered.get(p.sessionId) ?? [];
          const index = items.findIndex((item) => item.id === p.itemId);
          if (index < 0) throw new Error("Saved input not found");
          const [item] = items.splice(index, 1);
          void streamReply(p.sessionId, item.text, p.onEvent as ChannelRef, (entries) => {
            appendHistory(p.sessionId, entries);
          }, queuedEntry(item));
          return { runId: mockRuns.get(p.sessionId)?.runId, queued: false };
        }
        case "agent_retry": {
          // Mirrors the backend: replay the persisted user message instead of appending a copy.
          if (mockRuns.has(p.sessionId)) throw new Error("Agent is running");
          const existing = [
            ...session.linearEntries,
            ...(appendedEntries.get(p.sessionId) ?? []),
          ].find((entry) => entry.id === p.entryId);
          if (!existing || existing.kind !== "message" || existing.message.role !== "user") {
            throw new Error("Only a user message can be retried");
          }
          const retryText = existing.message.content
            .filter((part): part is { type: "text"; text: string } => part.type === "text")
            .map((part) => part.text)
            .join("\n");
          void streamReply(
            p.sessionId,
            retryText,
            p.onEvent as ChannelRef,
            (entries) => {
              // Drop the mock's synthetic user twin: the retried prompt already exists.
              const fresh = entries.filter(
                (entry) => !(entry.kind === "message" && entry.message.role === "user")
              );
              appendHistory(p.sessionId, fresh);
            },
            existing,
            // The retried message is already in the transcript.
            false,
          );
          return { runId: mockRuns.get(p.sessionId)?.runId, queued: false };
        }
        case "agent_update_queued":
        case "agent_remove_queued": {
          const run = mockRuns.get(p.sessionId);
          const updating = cmd === "agent_update_queued";
          const matches = (item: QueuedInput) => item.id === p.itemId && item.mode === p.queueType;
          const items = run?.items.some(matches) ? run.items : mockRecovered.get(p.sessionId) ?? [];
          const index = items.findIndex(matches);
          if (index < 0) return null;
          if (updating) {
            items[index] = { ...items[index], text: String(p.text ?? "").trim() };
            if (run) emitMockQueue(p.sessionId, run);
            return items[index];
          }
          const [removed] = items.splice(index, 1);
          if (run) emitMockQueue(p.sessionId, run);
          return removed;
        }
        case "agent_resolve_tool_approval": {
          const pending = pendingApprovals.get(p.approvalId);
          if (!pending) return null;
          if (p.approved && pending.observationId !== p.observationId) {
            throw new Error("Desktop screenshot does not match the approval request.");
          }
          pendingApprovals.delete(p.approvalId);
          const decision: MockApprovalDecision = {
            approved: Boolean(p.approved),
            allowForSession: Boolean(p.allowForSession),
            feedback: typeof p.feedback === "string" ? p.feedback : undefined,
          };
          (probe.approvalDecisions ??= []).push({
            approved: decision.approved,
            allowForSession: decision.allowForSession,
            feedback: decision.feedback,
            observationId: typeof p.observationId === "string" ? p.observationId : undefined,
          });
          pending.resolve(decision);
          return null;
        }
        case "agent_resolve_user_question": {
          const question = pendingQuestions.get(p.sessionId);
          if (!question || question.runId !== p.runId || question.requestId !== p.requestId) {
            throw new Error("This question is no longer awaiting an answer.");
          }
          pendingQuestions.delete(p.sessionId);
          question.respond(p.reply);
          return null;
        }
        case "agent_set_model":
          return "medium";
        case "agent_set_plan_mode":
          return Boolean(p.enabled);
        case "agent_stop_computer_observation": {
          const stop = {
            sessionId: String(p.sessionId),
            runId: String(p.runId),
            taskId: String(p.taskId),
          };
          (probe.computerObservationStops ??= []).push(stop);
          const run = mockRuns.get(stop.sessionId);
          const computer = run?.computer;
          if (!run || !computer || run.runId !== stop.runId || computer.taskId !== stop.taskId || !computer.observing) {
            return false;
          }
          computer.observationStopped = true;
          computer.observing = false;
          const delay = probe.stopObservationDelayMs ?? 300;
          setTimeout(() => {
            if (mockRuns.get(stop.sessionId) !== run) return;
            run.emitComputer?.({ observing: false });
          }, delay);
          return true;
        }
        case "agent_abort": {
          if (p.queuedInput) {
            const run = mockRuns.get(p.sessionId);
            if (!run || run.runId !== p.queuedInput.runId || !run.items.some((item) => item.id === p.queuedInput.itemId)) {
              throw new Error("The message is no longer queued in this run");
            }
          }
          mockInlineAborts.add(String(p.sessionId));
          abortedMockSessions.add(String(p.sessionId));
          for (const [approvalId, pending] of pendingApprovals) {
            if (pending.sessionId !== String(p.sessionId)) continue;
            pendingApprovals.delete(approvalId);
            pending.resolve("aborted");
          }
          pendingQuestions.get(p.sessionId)?.respond("aborted");
          pendingQuestions.delete(p.sessionId);
          return null;
        }
        case "agent_set_thinking":
        case "agent_resolve_plan_review":
          return null;
        case "agent_goal_command": {
          const now = Date.now();
          const action = String(p.action ?? "");
          if (action === "clear") {
            session.goalState = null;
            return null;
          }
          if (action === "set") {
            const objective = String(p.objective ?? "").trim();
            if (!objective) throw new Error("Goal objective cannot be empty.");
            const next: NonNullable<typeof session.goalState> = {
              goalId: `goal-mock-${now}`,
              revision: 1,
              objective,
              phase: "active",
              roundsUsed: 0,
              maxGoalRounds: Number(p.maxGoalRounds ?? 20),
              createdAt: now,
              updatedAt: now,
              activeMs: 0,
              activeSince: now,
            };
            session.goalState = next;
            return next;
          }
          const current = session.goalState;
          if (!current) return null;
          const next: NonNullable<typeof session.goalState> = { ...current };
          if (action === "edit" && typeof p.objective === "string" && p.objective.trim()) {
            next.objective = p.objective.trim();
          }
          if (action === "pause" || action === "complete" || action === "blocked") {
            if (next.phase === "active") {
              next.activeMs =
                (next.activeMs ?? 0) + Math.max(0, now - (next.activeSince ?? next.updatedAt));
              next.activeSince = undefined;
            }
            next.phase = action === "pause" ? "paused" : action === "complete" ? "complete" : "blocked";
          }
          if (action === "resume") {
            next.phase = "active";
            next.activeSince = now;
          }
          next.revision += 1;
          next.updatedAt = now;
          session.goalState = next;
          return next;
        }

        // Workspace
        case "workspace_list_tree": {
          if (mockNavigation) return [...FILE_TREE, ...Object.keys(mockSources).map((path) => ({ name: path, relPath: path, isDir: false }))];
          const isolated = Array.from(addedSessions.values()).find((item) => item.worktree && item.cwd === p.cwd);
          if (isolated) return [...FILE_TREE, { name: "isolated-only.txt", relPath: "isolated-only.txt", isDir: false }];
          if (mockImagePreview) return [...FILE_TREE, { name: "preview.png", relPath: "preview.png", isDir: false, size: 68 }];
          return FILE_TREE;
        }
        case "workspace_search_files":
          return ["src/lib/format.ts", "tests/format.test.ts", "package.json"].filter((f) => f.includes(String(p.query ?? "")));
        case "workspace_read_file_preview":
          if (String(p.path ?? "").endsWith("TelBot-首次登录密码.txt")) {
            if (String(p.cwd ?? "").replace(/\\/g, "/").replace(/\/+$/, "") === MOCK_CWD) {
              throw new Error("Path not found: 下载/TelBot-首次登录密码.txt");
            }
            const localText = "初始登录密码：mock-secret\n";
            return { relPath: p.path, kind: "text", content: localText, size: localText.length, truncated: false };
          }
          if (!mockImagePreview && p.path === "preview.png") {
            return { relPath: p.path, kind: "image", content: LANDSCAPE_PNG, mimeType: "image/png", size: 140, truncated: false };
          }
          if (mockImagePreview && p.path === "preview.png") {
            const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgQIAF6JXvgAAAABJRU5ErkJggg==";
            return { relPath: "preview.png", kind: "image", content: image, mimeType: "image/png", size: 68, truncated: false };
          }
          if (mockNavigation && Object.prototype.hasOwnProperty.call(mockSources, p.path)) {
            return { relPath: p.path, kind: "text", content: mockSources[p.path], size: mockSources[p.path].length, truncated: false, revision: `source-${p.path}` };
          }
          if (/\.(md|mdx)$/i.test(String(p.path ?? ""))) {
            const md = `# ${p.path}\n\n## 7.9 节\n\n这是工作区内引用的 Markdown 文档预览内容。\n`;
            return { relPath: p.path, kind: "text", content: md, size: md.length, truncated: false };
          }
          return { relPath: p.path, kind: "text", content: "export function formatDuration(ms: number): string {\n  // …\n}\n", size: 64, truncated: false };
        case "workspace_navigate": {
          const request = p.request as NavigationRequest;
          const extension = mockNavigation === "go" ? "go" : mockNavigation === "ts" ? "ts" : "rs";
          const main = `main.${extension}`;
          const support = `support.${extension}`;
          const documentMode = request.mode === "symbols" || request.mode === "diagnostics";
          const caretColumn = extension === "rs" ? 20 : 16;
          const helperColumn = extension === "rs" ? 19 : 15;
          const helperDefinitionColumn = extension === "go" ? 6 : extension === "ts" ? 17 : 8;
          const positionOk = documentMode
            ? request.line === 1 && request.column === 1
            : request.line === 2 && request.column === caretColumn;
          if (!mockNavigation || request.path !== main || request.revision !== `source-${main}` || !positionOk) {
            return { status: "invalidPosition" } satisfies NavigationResult;
          }
          const extended = extension === "rs" || extension === "ts";
          if (!extended && request.mode !== "definition" && request.mode !== "references" && request.mode !== "text") {
            return { status: "unsupported" } satisfies NavigationResult;
          }
          if (request.mode !== "text" && mockNavigation === "missing") {
            return { status: "missingServer" } satisfies NavigationResult;
          }
          if (request.mode === "hover") {
            return { status: "hover", text: extension === "ts" ? "function helper(): Date" : "fn helper()", limited: false } satisfies NavigationResult;
          }
          if (request.mode === "symbols") {
            return { status: "symbols", items: [
              { name: "main", line: 1, column: extension === "rs" ? 4 : 17 },
              { name: "helper", line: 2, column: helperColumn },
            ], limited: false } satisfies NavigationResult;
          }
          if (request.mode === "diagnostics") {
            return { status: "diagnostics", items: [
              { line: 2, column: helperColumn, severity: "warning", message: "unused helper" },
            ], limited: false } satisfies NavigationResult;
          }
          if (request.mode === "definition" || request.mode === "typeDefinition") {
            return { status: "found", mode: request.mode, omitted: false, limited: false,
              locations: [{ path: support, line: 3, column: helperDefinitionColumn }],
            } satisfies NavigationResult;
          }
          return { status: "found", mode: request.mode, omitted: false, limited: false,
            locations: [{ path: main, line: 2, column: helperColumn }],
          } satisfies NavigationResult;
        }
        case "workspace_git_status_and_diff": {
          if (p.cwd === MOCK_CWD && probe.externalGitDiff) {
            return structuredClone(probe.externalGitDiff);
          }
          if (gitScenario === "clean") {
            return { isGitRepo: true, branch: "fix/format-duration", files: [], staged: [], unstaged: [] };
          }
          const isolated = Array.from(addedSessions.values()).find((item) => item.worktree && item.cwd === p.cwd);
          if (isolated) {
            const change = { path: "isolated-only.txt", status: "??", addedLines: 1, removedLines: 0, hunks: [] };
            return { isGitRepo: true, branch: isolated.worktree!.branch, files: [change], staged: [], unstaged: [change] };
          }
          return structuredClone(gitDiff);
        }
        case "workspace_pull_request": {
          const repository = "demo/agent";
          if (pullRequestScenario === "missing") return { status: "missingCli" } satisfies PullRequestLookup;
          if (pullRequestScenario === "login") return { status: "unauthorized" } satisfies PullRequestLookup;
          if (!p.number && pullRequestScenario === "ambiguous") return { status: "ambiguous", repository, numbers: [8, 9] } satisfies PullRequestLookup;
          if (p.number !== 8 && p.number !== 9) return { status: "notFound", repository, branch: p.number ? null : "fix/format-duration" } satisfies PullRequestLookup;
          return {
            status: "found",
            review: {
              repository, number: p.number, title: "验证格式化分支", state: "OPEN", isDraft: true,
              baseRef: "main", headRef: "fix/format-duration", headSha: "1".repeat(40), localSha: "2".repeat(40),
              checksState: p.number === 8 ? "failed" : "unreported", moreChecks: p.number === 8,
              checks: p.number === 8 ? [
                { name: "Rust tests", state: "failed", detail: "FAILURE" },
                { name: "Frontend build", state: "passed", detail: "SUCCESS" },
                { name: "Integration", state: "pending", detail: "QUEUED" },
              ] : [],
              changedFiles: 42, moreFiles: true,
              files: [{ path: "src/lib/format.ts", changeType: "MODIFIED", additions: 4, deletions: 2 }],
            },
          } satisfies PullRequestLookup;
        }
        case "workspace_git_stage": {
          const change = gitDiff.unstaged.find((diff) => diff.path === p.path);
          if (p.cwd !== MOCK_CWD || !change) throw new Error("File is not available to stage");
          gitDiff.unstaged = gitDiff.unstaged.filter((diff) => diff !== change);
          gitDiff.staged = [...gitDiff.staged.filter((diff) => diff.path !== change.path), {
            ...change, status: change.status === "??" ? "A" : change.status,
          }];
          updateGitDiff();
          return null;
        }
        case "workspace_git_unstage": {
          const change = gitDiff.staged.find((diff) => diff.path === p.path);
          if (p.cwd !== MOCK_CWD || !change) throw new Error("This exact file is no longer staged");
          gitDiff.staged = gitDiff.staged.filter((diff) => diff !== change);
          if (!gitDiff.unstaged.some((diff) => diff.path === change.path)) {
            gitDiff.unstaged = [...gitDiff.unstaged, { ...change, status: change.status === "A" ? "??" : change.status }];
          }
          updateGitDiff();
          return null;
        }
        case "workspace_git_stage_hunk": {
          const change = gitDiff.unstaged.find((diff) => diff.path === p.path);
          const hunk = p.hunk as DiffHunk | undefined;
          if (p.cwd !== MOCK_CWD || !change || change.status !== "M" || !hunk) {
            throw new Error("This diff hunk is no longer available");
          }
          const hunkIndex = change.hunks.findIndex((item) => JSON.stringify(item) === JSON.stringify(hunk));
          if (hunkIndex < 0) throw new Error("This diff hunk has changed. Refresh and try again.");
          const [selected] = change.hunks.splice(hunkIndex, 1);
          change.addedLines -= selected.lines.filter((line) => line.kind === "add").length;
          change.removedLines -= selected.lines.filter((line) => line.kind === "del").length;
          const existing = gitDiff.staged.find((diff) => diff.path === change.path);
          if (existing) {
            existing.hunks = [...existing.hunks, selected].sort((a, b) => a.oldStart - b.oldStart);
            existing.addedLines += selected.lines.filter((line) => line.kind === "add").length;
            existing.removedLines += selected.lines.filter((line) => line.kind === "del").length;
          } else {
            gitDiff.staged = [...gitDiff.staged, {
              path: change.path,
              status: "M",
              addedLines: selected.lines.filter((line) => line.kind === "add").length,
              removedLines: selected.lines.filter((line) => line.kind === "del").length,
              hunks: [selected],
            }];
          }
          if (change.hunks.length === 0) gitDiff.unstaged = gitDiff.unstaged.filter((diff) => diff !== change);
          updateGitDiff();
          return null;
        }
        case "workspace_git_unstage_hunk": {
          const change = gitDiff.staged.find((diff) => diff.path === p.path);
          const hunk = p.hunk as DiffHunk | undefined;
          if (p.cwd !== MOCK_CWD || !change || change.status !== "M" || !hunk) {
            throw new Error("This diff hunk is no longer available");
          }
          const hunkIndex = change.hunks.findIndex((item) => JSON.stringify(item) === JSON.stringify(hunk));
          if (hunkIndex < 0) throw new Error("This diff hunk has changed. Refresh and try again.");
          const [selected] = change.hunks.splice(hunkIndex, 1);
          change.addedLines -= selected.lines.filter((line) => line.kind === "add").length;
          change.removedLines -= selected.lines.filter((line) => line.kind === "del").length;
          const existing = gitDiff.unstaged.find((diff) => diff.path === change.path);
          if (existing) {
            existing.hunks = [...existing.hunks, selected].sort((a, b) => a.oldStart - b.oldStart);
          } else {
            gitDiff.unstaged = [...gitDiff.unstaged, {
              path: change.path,
              status: "M",
              addedLines: selected.lines.filter((line) => line.kind === "add").length,
              removedLines: selected.lines.filter((line) => line.kind === "del").length,
              hunks: [selected],
            }];
          }
          if (change.hunks.length === 0) gitDiff.staged = gitDiff.staged.filter((diff) => diff !== change);
          updateGitDiff();
          return null;
        }
        case "workspace_git_commit": {
          if (rejectGitCommit) { rejectGitCommit = false; updateGitDiff(); }
          if (p.cwd !== MOCK_CWD || !p.message?.trim() || !gitDiff.commitSnapshot || p.snapshot !== gitDiff.commitSnapshot) {
            return { status: "rejected", issue: "indexChanged" };
          }
          gitDiff.staged = [];
          updateGitDiff();
          return { status: "committed", id: "abc1234" };
        }
        case "workspace_pick_directory":
          return MOCK_CWD;
        case "workspace_open_dir":
          return null;
        case "workspace_open_file":
          probe.openedFile = { action: "default", path: String(p.path ?? "") };
          return null;
        case "workspace_open_file_in_browser":
          probe.openedFile = { action: "browser", path: String(p.path ?? "") };
          return null;
        case "workspace_reveal_path":
          probe.openedFile = { action: "reveal", path: String(p.path ?? "") };
          return null;
        case "workspace_detect_ides":
          return [
            { id: "vscode", name: "VS Code" },
            { id: "visual-studio", name: "Visual Studio" },
          ];
        case "coding_tools_status":
          return {
            node: true,
            go: false,
            rustAnalyzer: true,
            typescriptServer: true,
            gopls: false,
            pyrightLangserver: false,
            astGrep: true,
            python: true,
            debugpy: false,
            gh: false,
          } satisfies import("@/types/ipc").CodingToolStatus;
        case "workspace_open_in_ide":
          probe.openedInIde = { path: p.path, ideId: p.ideId };
          return null;

        // Terminal
        case "terminal_spawn": {
          const terminalId = `term-${terminals.size + 1}`;
          terminals.set(terminalId, terminalSession(p.onData as ChannelRef, String(p.cwd)));
          return { terminalId, shellName: "mock-sh" };
        }
        case "terminal_write": {
          const emit = terminals.get(p.terminalId);
          const data = String(p.data ?? "");
          emit?.({ type: "data", chunk: data === "\r" ? "\r\n$ " : data });
          return null;
        }
        case "terminal_resize":
        case "terminal_kill":
          return null;

        // Timeline
        case "timeline_get_view":
          return session.timelineView ?? {
            trees: [],
            annotations: [],
            activeTreeId: null,
            reports: [],
            error: null,
          };
        case "timeline_annotate":
        case "timeline_control_task":
        case "timeline_import_tree":
        case "timeline_import_from_path":
        case "timeline_remove_tree":
          return {
            view: session.timelineView ?? {
              trees: [],
              annotations: [],
              activeTreeId: null,
              reports: [],
              error: null,
            },
            annotationId: null,
            treeId: null,
            reused: false,
            notified: true,
            promptToSend: null,
          };
        case "timeline_mark_delivery":
        case "timeline_set_priority":
          return session.timelineView ?? {
            trees: [],
            annotations: [],
            activeTreeId: null,
            reports: [],
            error: null,
          };

        // Updater
        case "app_check_update": {
          const mockAvailable =
            new URLSearchParams(window.location.search).get("update") === "available" ||
            Boolean(probe.updateVersion);
          const version = probe.updateVersion ?? "0.3.3";
          return {
            currentVersion: "0.3.2",
            available: mockAvailable,
            version: mockAvailable ? version : undefined,
            date: mockAvailable ? "2026-11-28T13:30:00Z" : undefined,
            notes: mockAvailable ? "- Improved auto-updater progress modal\n- Polished sidebar shadow and timeline auto-hide" : undefined,
            releaseUrl: "https://github.com/ashu1800/PRAgent/releases",
          };
        }
        case "app_download_update": {
          const out = channelSender(p.channel as ChannelRef);
          const version = probe.updateVersion ?? "0.3.3";
          return (async () => {
            if (probe.downloadFailureVersion === version) {
              throw new Error("Mock update download failed");
            }
            out.send({ event: "started", contentLength: 1000, version });
            await sleep(80);
            out.send({ event: "progress", chunkLength: 500, downloaded: 500, total: 1000 });
            await sleep(80);
            out.send({ event: "progress", chunkLength: 500, downloaded: 1000, total: 1000 });
            out.send({ event: "finished" });
            out.end();
            probe.updateDownloadedVersion = version;
            return {
              version,
              date: "2026-11-28T13:30:00Z",
              notes: "- Improved auto-updater progress modal\n- Polished sidebar shadow and timeline auto-hide",
              releaseUrl: "https://github.com/ashu1800/PRAgent/releases",
            };
          })();
        }
        case "app_install_update": {
          const version = probe.updateDownloadedVersion ?? probe.updateVersion ?? "0.3.3";
          probe.updateInstalledVersion = version;
          return { version };
        }
        case "app_relaunch":
          return null;

        // Plugins
        case "plugin:window|is_maximized":
          return false;
        case "plugin:window|is_fullscreen":
          return mockFullscreen;
        case "plugin:window|set_fullscreen": {
          mockFullscreen = Boolean(p.value);
          probe.calls.push(`fullscreen:${mockFullscreen}`);
          return null;
        }
        case "plugin:opener|open_url":
          window.open(String(p.url ?? ""), "_blank", "noopener");
          return null;
        case "plugin:clipboard-manager|write_text":
          return navigator.clipboard?.writeText(String(p.text ?? "")).then(() => null);
        case "plugin:dialog|open": {
          if (!new URLSearchParams(window.location.search).has("pluginFixture")) return null;
          const options = (p.options ?? p) as { directory?: boolean };
          if (options.directory === true) return `${MOCK_CWD}/plugin-fixture`;
          if (pluginUpgradeMode) return pluginPackageSource(installedPlugin ? "2.0.0" : "1.0.0");
          return pluginPackageSource(pluginFixture.version);
        }
        case "plugin:dialog|save":
          return null;
        case "plugin:notification|is_permission_granted":
          return true;
        case "plugin:notification|request_permission":
          return "granted";
        case "plugin:notification|register_listener":
        case "plugin:notification|remove_listener":
          return null;
        case "plugin:notification|notify": {
          const opt = (p.options ?? p) as {
            title?: unknown;
            body?: unknown;
            extra?: unknown;
          };
          probe.notifications ??= [];
          probe.notifications.push({
            title: String(opt.title ?? ""),
            body: typeof opt.body === "string" ? opt.body : undefined,
            extra:
              opt.extra && typeof opt.extra === "object"
                ? (opt.extra as Record<string, unknown>)
                : undefined,
          });
          return null;
        }
      }
      if (cmd.startsWith("plugin:window|")) return null;
      console.warn(`[mock-ipc] unhandled command: ${cmd}`, payload);
      return null;
    },
    { shouldMockEvents: true }
  );
}
