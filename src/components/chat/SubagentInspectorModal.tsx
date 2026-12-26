import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  Bot,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Clock,
  Cpu,
  GitFork,
  Info,
  Loader2,
  Square,
  Wrench,
  X,
} from "lucide-react";
import { api } from "@/lib/tauri";
import { Collapse } from "@/components/ui/Collapse";
import { Tooltip } from "@/components/ui/Tooltip";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { isUserLayoutIntent } from "@/lib/layoutIntent";
import { bashCommandTitle, formatCompactToolName, formatElapsedDuration } from "@/lib/agentHelpers";
import { toolFileDisplayPath } from "@/lib/fileRowMerge";
import { EMPTY_PROCESS_PLAN, planProcessSegments, type ProcessPlan } from "@/lib/processSegments";
import { useSessionStore } from "@/stores/useSessionStore";
import { useSubagentStore } from "@/stores/useSubagentStore";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { MessageBubble, type PairedToolResult } from "./MessageBubble";
import type { AssistantContentPart, DisplayEntry, SessionLoadedState, SubagentInfo } from "@/types/ipc";

function statusClass(status: string): string {
  switch (status) {
    case "running":
      return "bg-accent-subtle text-accent-ink border-accent/25";
    case "completed":
      return "bg-success-bg text-success border-success/25";
    case "error":
      return "bg-danger-bg text-danger border-danger/25";
    case "aborted":
      return "bg-warning-bg text-warning border-warning/25";
    default:
      return "bg-elevated text-tx-secondary border-bd-subtle";
  }
}

function isUserEntry(e: DisplayEntry): boolean {
  return e.kind === "message" && e.message.role === "user";
}

// 与 subagent/messages.rs 的 with_result_delivery_guidance 保持一致，只剥离完整的系统附言。
const DELIVERY_NOTE = "\n\nYour final answer is delivered automatically if your parent is still online. Include the result and relevant evidence in that answer; " +
  "the parent does not receive your full transcript, tool output, or reasoning. If your last action is a message to your parent, " +
  "the completion notice omits your final answer; include the result and relevant evidence in that message.";

function taskBody(e: DisplayEntry): string {
  if (e.kind !== "message" || e.message.role !== "user") return "";
  const text = e.message.content
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("\n");
  if (e.source?.kind !== "agentMessage") return text;
  const prefix = `Agent ${e.source.senderName} sent a message: `;
  if (!text.startsWith(prefix)) return text;
  return text.slice(prefix.length, text.endsWith(DELIVERY_NOTE) ? -DELIVERY_NOTE.length : undefined);
}

const TASK_PREVIEW_HEIGHT = 92;

type ToolCall = Extract<AssistantContentPart, { type: "toolCall" }>;

// 摘要只取展示用的目标，不把命令正文、编辑内容等参数搬到折叠区外。
function callTarget(call: ToolCall, cwd?: string) {
  if (call.name === "bash") return bashCommandTitle(call.arguments);
  return toolFileDisplayPath(call.arguments, cwd);
}

export const SubagentInspectorModal: React.FC = () => {
  const { t, locale } = useI18n();
  const target = useSubagentStore((s) => s.subagentInspectorTarget);
  const subagentTrees = useSubagentStore((s) => s.subagentTrees);
  const closeSubagentInspector = useSubagentStore((s) => s.closeSubagentInspector);
  const interruptSubagent = useSubagentStore((s) => s.interruptSubagent);
  const sendSubagentMessage = useSubagentStore((s) => s.sendSubagentMessage);
  const groupToolCalls = useAppStore((s) => s.groupToolCalls);
  const hideThinking = useConfigStore(
    (s) => s.bundle?.effectiveSettings.hideThinkingBlock ?? false
  );

  const [transcript, setTranscript] = useState<SessionLoadedState | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [messageDraft, setMessageDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [awayFromEnd, setAwayFromEnd] = useState(false);
  const [taskIsLong, setTaskIsLong] = useState(false);
  const [taskExpanded, setTaskExpanded] = useState(false);
  const [showInherited, setShowInherited] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const rootSessionId = target?.rootSessionId ?? "";
  const childId = target?.childId ?? "";
  // 仅在启动、结束或交互状态变化时更新；输出增量走独立的实时订阅。
  const isRootRunning = useSessionStore((s) =>
    Boolean(rootSessionId && s.runStates[rootSessionId]?.isRunning)
  );

  const treeSnap = rootSessionId ? subagentTrees[rootSessionId] : undefined;
  const subagentInfo: SubagentInfo | undefined = treeSnap?.subagents.find(
    (item) => item.childId === childId
  );
  const isChildRunning = subagentInfo?.status === "running";

  // Only the latest request may write state: a slow response for a previous child
  // (or an older poll) must not overwrite a newer transcript.
  const reqSeq = useRef(0);
  const inFlight = useRef(0);
  const isOpen = Boolean(target);
  const dialogRef = useFocusTrap<HTMLDivElement>(isOpen);
  // Close on backdrop only when the press also started there; a text selection
  // dragged out of the dialog must not dismiss it.
  const backdropPressRef = React.useRef(false);
  const titleId = useId();
  const taskId = useId();
  const taskRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);

  const loadTranscript = useCallback(
    async (silent = false) => {
      if (!childId) return;
      const seq = ++reqSeq.current;
      inFlight.current += 1;
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const res = await api.subagentGetTranscript(childId, rootSessionId || undefined);
        if (seq === reqSeq.current) {
          setTranscript(res);
          setError(null);
        }
      } catch (err) {
        if (!silent && seq === reqSeq.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        inFlight.current -= 1;
        if (seq === reqSeq.current) setLoading(false);
      }
    },
    [childId, rootSessionId]
  );

  const targetKey = target ? `${target.rootSessionId}::${target.childId}` : null;
  const loadedTargetKeyRef = useRef<string | null>(null);
  const wasChildRunningRef = useRef(false);

  useEffect(() => {
    if (!target) {
      reqSeq.current += 1; // drop responses that land after close
      loadedTargetKeyRef.current = null;
      wasChildRunningRef.current = false;
      setTranscript(null);
      setError(null);
      setMessageDraft("");
      return;
    }
    loadedTargetKeyRef.current = targetKey;
    wasChildRunningRef.current = isChildRunning;
    setTranscript(null); // never show the previous child's transcript under a new header
    setTaskExpanded(false);
    setTaskIsLong(false);
    setActionError(null);
    setMessageDraft("");
    setShowInherited(false);
    stickRef.current = isChildRunning;
    void loadTranscript(false);
  }, [targetKey, loadTranscript]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!target) return;
    if (!isChildRunning) {
      // Skip duplicate initial fetch on mount; only refresh once on a running -> finished edge.
      if (wasChildRunningRef.current && loadedTargetKeyRef.current === targetKey) {
        void loadTranscript(true);
      }
      wasChildRunningRef.current = false;
      return;
    }
    wasChildRunningRef.current = true;
    const timer = window.setInterval(() => {
      // Skip ticks while a request is outstanding so slow backends can't pile up
      // requests that each get superseded before they land.
      if (inFlight.current === 0) void loadTranscript(true);
    }, 1400);
    return () => window.clearInterval(timer);
  }, [target, targetKey, isChildRunning, loadTranscript]);

  useEffect(() => {
    if (!target || !isChildRunning) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [target, isChildRunning]);

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (e: KeyboardEvent) => {
      // Esc while an IME is composing cancels the candidate, not the dialog.
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        if (document.querySelector(".pragent-lightbox-backdrop")) return;
        e.preventDefault();
        e.stopPropagation();
        closeSubagentInspector();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [target, closeSubagentInspector]);

  const entries: DisplayEntry[] = useMemo(() => transcript?.linearEntries ?? [], [transcript]);

  const syncScroll = useCallback(() => {
    const el = scrollRef.current!;
    const away = el.scrollHeight - el.scrollTop - el.clientHeight > 32;
    stickRef.current = isChildRunning && !away;
    setAwayFromEnd(away);
  }, [isChildRunning]);

  // 加载 Markdown 和调整输入框都会改变可见高度，主动展开工具明细时保留阅读位置。
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (stickRef.current && !isUserLayoutIntent()) el.scrollTop = el.scrollHeight;
      syncScroll();
    });
    observer.observe(el);
    observer.observe(el.firstElementChild!);
    return () => observer.disconnect();
  }, [targetKey, syncScroll]);

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = "auto";
    if (messageDraft) input.style.height = `${input.scrollHeight}px`;
  }, [messageDraft, isRootRunning]);

  const view = useMemo(() => {
    // 只统计委派后的工具调用；父对话仍需要完整的结果配对来展开详情。
    const delegatedIdx = entries.findIndex(
      (e) => e.kind === "message" && isUserEntry(e) && e.source?.kind === "agentMessage"
    );
    const taskIdx = delegatedIdx >= 0 ? delegatedIdx : entries.findIndex(isUserEntry);
    const task = entries[taskIdx];
    const sender = task?.kind === "message" && task.source?.kind === "agentMessage"
      ? task.source.senderName : undefined;
    const inherited = taskIdx > 0 ? entries.slice(0, taskIdx) : [];
    const rest = taskIdx >= 0 ? entries.slice(taskIdx + 1) : entries;
    const toolResultMap: Record<string, PairedToolResult> = {};
    let latestAssistantId: string | undefined;
    let lastCall: ToolCall | undefined;
    let toolCallCount = 0;
    for (const [index, e] of entries.entries()) {
      if (e.kind !== "message") continue;
      if (e.message.role === "toolResult") {
        toolResultMap[e.message.toolCallId] = {
          entryId: e.id,
          isError: e.message.isError,
          content: e.message.content,
          details: e.message.details,
        };
      } else if (index > taskIdx && e.message.role === "assistant") {
        latestAssistantId = e.id;
        for (const part of e.message.content) {
          if (part.type !== "toolCall") continue;
          lastCall = part;
          toolCallCount++;
        }
      }
    }
    const plan: ProcessPlan = groupToolCalls
      ? planProcessSegments(rest, !hideThinking)
      : EMPTY_PROCESS_PLAN;
    return {
      toolResultMap,
      latestAssistantId,
      toolCallCount,
      lastCall,
      sender,
      taskText: task ? taskBody(task) : "",
      inherited,
      rest,
      plan,
    };
  }, [entries, groupToolCalls, hideThinking]);

  // 以排版后的高度判断折叠，窄窗口换行和 Markdown 加载也会触发重测。
  useLayoutEffect(() => {
    const body = taskRef.current;
    if (!body) return;
    const measure = () => setTaskIsLong(body.offsetHeight > TASK_PREVIEW_HEIGHT);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, [view.taskText]);

  if (!target) return null;

  const name = subagentInfo?.name || childId;
  const lastTarget = view.lastCall && callTarget(view.lastCall, transcript?.cwd);
  const placeholder = t(isChildRunning ? "subagent.inspector.sendPlaceholder" : "subagent.inspector.resumePlaceholder", { name });
  const statusText = (() => {
    const st = subagentInfo?.status ?? "inactive";
    if (st === "running") return t("subagent.status.running");
    if (st === "completed") return t("subagent.status.completed");
    if (st === "error") return t("subagent.status.error");
    if (st === "aborted") return t("subagent.status.aborted");
    return t("subagent.status.inactive");
  })();

  const epochStart = subagentInfo ? subagentInfo.startedAt || subagentInfo.createdAt : 0;
  const elapsedLabel = !subagentInfo
    ? ""
    : isChildRunning
      ? formatElapsedDuration(Math.max(0, nowMs - epochStart), locale)
      : subagentInfo.finishedAt !== undefined
        ? formatElapsedDuration(Math.max(0, subagentInfo.finishedAt - epochStart), locale)
        : "";

  const handleInterrupt = async () => {
    setStopping(true);
    setActionError(null);
    try {
      await interruptSubagent(rootSessionId, childId);
      void loadTranscript(true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setStopping(false);
    }
  };

  const handleSend = async () => {
    const msg = messageDraft.trim();
    if (!msg || !isRootRunning || sending) return;
    setSending(true);
    setActionError(null);
    try {
      await sendSubagentMessage(rootSessionId, childId, msg);
      setMessageDraft("");
      stickRef.current = true;
      inputRef.current?.focus({ preventScroll: true });
      void loadTranscript(true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const renderEntry = (entry: DisplayEntry, plan?: ProcessPlan) =>
    plan?.absorbed.has(entry.id) ? null : (
      <MessageBubble
        key={entry.id}
        entry={entry}
        toolResultMap={view.toolResultMap}
        isLatestAssistant={entry.id === view.latestAssistantId}
        processPlan={plan?.byEntry.get(entry.id)}
        latestAssistantId={view.latestAssistantId}
        readOnly
        runActiveOverride={isChildRunning}
      />
    );

  const metaChip = "inline-flex min-w-0 max-w-full items-center gap-1.5 text-[12px] text-tx-secondary tabular-nums";

  return (
    <div
      className="pragent-animate-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-[3px] p-[8px] min-[720px]:p-[16px]"
      onMouseDown={(e) => {
        backdropPressRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (backdropPressRef.current && e.target === e.currentTarget) closeSubagentInspector();
        backdropPressRef.current = false;
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="pragent-agent-inspector pragent-animate-modal flex max-h-[85dvh] w-full max-w-[800px] flex-col overflow-hidden rounded-[var(--ui-radius-dialog)] border border-bd-strong bg-canvas outline-none dsw-shadow-popover"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="pragent-agent-header flex items-start justify-between gap-3 border-b border-bd-subtle">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <div className="pragent-agent-avatar grid size-10 shrink-0 place-items-center rounded-xl border border-accent/20 bg-accent-subtle text-accent-ink" aria-hidden="true">
              {subagentInfo?.mode === "fork" ? (
                <GitFork className="w-[18px] h-[18px]" />
              ) : (
                <Bot className="w-[18px] h-[18px]" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2.5">
                <h2 id={titleId} title={name} className="min-w-0 truncate font-mono text-[16px] font-semibold leading-6 text-tx-primary">
                  {name}
                </h2>
                <span
                  role="status"
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[12px] font-medium ${statusClass(
                    subagentInfo?.status ?? "inactive"
                  )}`}
                >
                  {isChildRunning && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
                  {statusText}
                </span>
              </div>
              {subagentInfo?.label && subagentInfo.label !== name && (
                <div className="mt-1 line-clamp-2 text-[13px] leading-5 text-tx-secondary" title={subagentInfo.label}>
                  {subagentInfo.label}
                </div>
              )}
              <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5">
                {subagentInfo && (
                  <span className={metaChip}>
                    {subagentInfo.mode === "fork" ? t("subagent.mode.fork") : t("subagent.mode.spawn")}
                    <span aria-hidden="true">·</span>
                    {t("subagent.inspector.depth", { depth: subagentInfo.delegationDepth })}
                  </span>
                )}
                {subagentInfo?.modelId && (
                  <span className={metaChip} title={`${subagentInfo.provider}/${subagentInfo.modelId}`}>
                    <Cpu className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="truncate font-mono">{subagentInfo.modelId}</span>
                  </span>
                )}
                {elapsedLabel && (
                  <span className={metaChip}>
                    <Clock className="size-3.5 shrink-0" aria-hidden="true" />
                    {elapsedLabel}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {isChildRunning && (
              <button
                type="button"
                onClick={handleInterrupt}
                disabled={stopping}
                className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-danger/25 px-2.5 py-1 text-[12px] font-medium text-danger transition-colors hover:bg-danger-bg disabled:cursor-wait disabled:opacity-60 cursor-pointer"
              >
                {stopping ? <Loader2 className="size-3.5 motion-safe:animate-spin" /> : <Square className="size-3" strokeWidth={2} />}
                <span>{t(stopping ? "jobs.status.stopping" : "subagent.panel.interrupt")}</span>
              </button>
            )}
            <button
              type="button"
              onClick={closeSubagentInspector}
              aria-label={t("subagent.inspector.close")}
              data-dialog-autofocus="true"
              className="pragent-dismiss"
            >
              <X className="size-4" />
            </button>
          </div>
        </header>

        <div
          ref={scrollRef}
          onScroll={syncScroll}
          role="region"
          aria-label={t("tool.subagent.inspect")}
          tabIndex={entries.length > 0 ? 0 : undefined}
          className="pragent-agent-record min-h-0 flex-auto overflow-y-auto"
        >
          <div className="min-w-0 py-5">
            {loading && !transcript ? (
              <div role="status" aria-label={t("subagent.inspector.loading")} className="space-y-3 py-2">
                <div className="pragent-skeleton h-4 w-36" />
                <div className="pragent-skeleton h-20 w-full rounded-xl" />
                <div className="pragent-skeleton h-4 w-48" />
                <div className="pragent-skeleton h-28 w-full rounded-xl" />
              </div>
            ) : error && !transcript ? (
              <div role="alert" className="pragent-extension-notice">
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{error}</span>
                <button type="button" className="shrink-0 cursor-pointer underline" onClick={() => void loadTranscript()}>
                  {t("app.retry")}
                </button>
              </div>
            ) : entries.length === 0 ? (
              <div className="pragent-agent-placeholder">
                {t(isChildRunning ? "subagent.inspector.waiting" : "subagent.inspector.empty")}
              </div>
            ) : (
              <>
                {view.inherited.length > 0 && (
                  <div className="mb-3">
                    <button
                      type="button"
                      onClick={() => {
                        stickRef.current = false;
                        setShowInherited((v) => !v);
                      }}
                      aria-expanded={showInherited}
                      className="inline-flex min-h-[28px] items-center gap-1.5 rounded-lg px-1 -mx-1 py-0.5 text-[12px] text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
                    >
                      <ChevronRight className={`w-3.5 h-3.5 transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${showInherited ? "rotate-90" : ""}`} />
                      <GitFork className="w-3.5 h-3.5" />
                      {t("subagent.inspector.inherited", { count: view.inherited.length })}
                    </button>
                    <Collapse open={showInherited}>
                      <div className="mt-1 ml-[7px] pl-3 border-l border-bd-strong">
                        {view.inherited.map((e) => renderEntry(e))}
                      </div>
                    </Collapse>
                  </div>
                )}

                {view.taskText && (
                  <section className="mb-5 rounded-xl border border-bd-subtle bg-elevated px-4 pb-3 pt-2.5">
                    <div className="mb-1.5 flex min-h-8 items-center gap-2">
                      <h3 className="inline-flex shrink-0 items-center gap-2 text-[13px] font-medium text-tx-primary">
                        <ClipboardList className="size-4 text-accent-ink" aria-hidden="true" />
                        {t("subagent.inspector.task")}
                      </h3>
                      {view.sender && (
                        <span className="min-w-0 truncate text-[12px] text-tx-secondary" title={view.sender}>
                          {t("subagent.inspector.from", { name: view.sender })}
                        </span>
                      )}
                      {taskIsLong && (
                        <button
                          type="button"
                          onClick={() => {
                            stickRef.current = false;
                            setTaskExpanded((v) => !v);
                          }}
                          aria-controls={taskId}
                          aria-expanded={taskExpanded}
                          className="ml-auto -mr-1.5 inline-flex min-h-8 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[12px] text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
                        >
                          {t(taskExpanded ? "subagent.inspector.collapseTask" : "subagent.inspector.expandTask")}
                          <ChevronDown className={`size-3.5 transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${taskExpanded ? "rotate-180" : ""}`} />
                        </button>
                      )}
                    </div>
                    <div
                      id={taskId}
                      className="pragent-agent-task"
                      data-clamped={taskIsLong && !taskExpanded}
                      style={{ maxHeight: taskExpanded ? undefined : TASK_PREVIEW_HEIGHT }}
                      onFocus={() => {
                        if (taskIsLong) setTaskExpanded(true);
                      }}
                    >
                      <div ref={taskRef} className="flow-root">
                        <MarkdownRenderer content={view.taskText} />
                      </div>
                    </div>
                  </section>
                )}

                <div className="mb-1 flex items-center gap-2">
                  <h3 className="inline-flex items-center gap-2 text-[13px] font-medium text-tx-primary">
                    <Activity className="size-4 text-accent-ink" aria-hidden="true" />
                    {t("subagent.inspector.activity")}
                  </h3>
                  <div className="mx-1 h-px flex-1 bg-bd-subtle" />
                  {view.toolCallCount > 0 && (
                    <span className={metaChip}>
                      <Wrench className="size-3.5" aria-hidden="true" />
                      {t("subagent.inspector.toolCalls", { count: view.toolCallCount })}
                    </span>
                  )}
                </div>
                {view.rest.map((e) => renderEntry(e, view.plan))}
                {isChildRunning && view.lastCall && (
                  <div className="mt-2 flex min-w-0 items-center gap-2 text-[12px] text-tx-secondary">
                    <span className="shrink-0">{t("subagent.inspector.latestCall")}</span>
                    <code className="max-w-[45%] truncate rounded bg-hover px-1.5 py-0.5 text-tx-primary">{formatCompactToolName(view.lastCall.name)}</code>
                    {lastTarget && <span className="min-w-0 truncate" title={lastTarget}>{lastTarget}</span>}
                  </div>
                )}
                {view.rest.length === 0 && (
                  <p className="mt-3 text-[13px] text-tx-secondary">
                    {t(isChildRunning ? "subagent.inspector.waiting" : "subagent.inspector.empty")}
                  </p>
                )}
              </>
            )}
          </div>
        </div>

        {awayFromEnd && (
          <div className="relative h-0 shrink-0">
            <button
              type="button"
              className="absolute bottom-3 right-[var(--agent-inset)] inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-full border border-bd-strong bg-elevated px-3 text-[12px] text-tx-primary dsw-shadow-card hover:bg-hover"
              onClick={() => {
                const el = scrollRef.current!;
                stickRef.current = true;
                el.scrollTop = el.scrollHeight;
                el.focus({ preventScroll: true });
              }}
            >
              <ArrowDown className="size-3.5" />
              {t("subagent.inspector.jumpToLatest")}
            </button>
          </div>
        )}

        <footer className="pragent-agent-footer border-t border-bd-subtle bg-surface">
          <div className="min-w-0">
            {actionError && <div role="alert" className="mb-2 text-[12px] text-danger">{actionError}</div>}
            {isRootRunning ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSend();
                }}
              >
                <div className="flex items-end gap-2 rounded-xl border border-bd-strong bg-canvas py-2 pl-3.5 pr-2 transition-colors focus-within:border-accent/60">
                  <textarea
                    ref={inputRef}
                    rows={1}
                    aria-label={placeholder}
                    value={messageDraft}
                    onChange={(e) => setMessageDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (
                        e.key === "Enter" &&
                        !e.shiftKey &&
                        !e.nativeEvent.isComposing &&
                        e.keyCode !== 229
                      ) {
                        e.preventDefault();
                        void handleSend();
                      }
                    }}
                    placeholder={placeholder}
                    readOnly={sending}
                    className="min-w-0 flex-1 resize-none overflow-y-auto bg-transparent py-1.5 text-[13px] leading-[21px] text-tx-primary placeholder:text-tx-secondary focus-visible:outline-none"
                  />
                  <Tooltip content={t("subagent.inspector.sendBtn")} wrapperClassName="inline-flex shrink-0">
                    <button
                      type="submit"
                      disabled={sending || !messageDraft.trim()}
                      aria-label={t("subagent.inspector.sendBtn")}
                      className="pragent-btn-primary grid size-[32px] shrink-0 cursor-pointer place-items-center rounded-lg"
                    >
                      {sending ? (
                        <Loader2 className="size-4 motion-safe:animate-spin" />
                      ) : (
                        <ArrowUp className="size-5" />
                      )}
                    </button>
                  </Tooltip>
                </div>
                <div className="mt-1.5 px-1 text-right text-[12px] text-tx-secondary">
                  {t("subagent.inspector.sendHint")}
                </div>
              </form>
            ) : (
              <div className="flex items-center gap-2 text-[12px] text-tx-secondary">
                <Info className="w-3.5 h-3.5 shrink-0" />
                {t("subagent.inspector.requiresActiveRoot")}
              </div>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
};
