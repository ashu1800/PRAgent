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
  Bot,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Clock,
  Cpu,
  GitFork,
  Info,
  Loader2,
  OctagonX,
  Send,
  Wrench,
  X,
} from "lucide-react";
import { api } from "@/lib/tauri";
import { Tooltip } from "@/components/ui/Tooltip";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { formatElapsedDuration } from "@/lib/agentHelpers";
import { EMPTY_PROCESS_PLAN, planProcessSegments, type ProcessPlan } from "@/lib/processSegments";
import { useSessionStore } from "@/stores/useSessionStore";
import { useSubagentStore } from "@/stores/useSubagentStore";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { MessageBubble, type PairedToolResult } from "./MessageBubble";
import type { DisplayEntry, SessionLoadedState, SubagentInfo } from "@/types/ipc";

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

function userText(e: DisplayEntry): string {
  if (e.kind !== "message" || e.message.role !== "user") return "";
  return e.message.content
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

const TASK_CLAMP_CHARS = 360;
const TASK_CLAMP_LINES = 6;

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
  const [taskExpanded, setTaskExpanded] = useState(false);
  const [showInherited, setShowInherited] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const rootSessionId = target?.rootSessionId ?? "";
  const childId = target?.childId ?? "";
  // Narrow selector: `runStates` is replaced on every streaming flush, this boolean is not.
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
    setShowInherited(false);
    stickRef.current = true;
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

  // Follow new output only while the child is working and the reader is at the bottom.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && isChildRunning && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [entries, isChildRunning]);

  const view = useMemo(() => {
    const toolResultMap: Record<string, PairedToolResult> = {};
    let latestAssistantId: string | undefined;
    let toolCallCount = 0;
    for (const e of entries) {
      if (e.kind !== "message") continue;
      if (e.message.role === "toolResult") {
        toolResultMap[e.message.toolCallId] = {
          entryId: e.id,
          isError: e.message.isError,
          content: e.message.content,
          details: e.message.details,
        };
      } else if (e.message.role === "assistant") {
        latestAssistantId = e.id;
        toolCallCount += e.message.content.filter((p) => p.type === "toolCall").length;
      }
    }
    // The delegated prompt is the first message the parent sent; for forks everything
    // before it is inherited parent context.
    const delegatedIdx = entries.findIndex(
      (e) => e.kind === "message" && isUserEntry(e) && e.source?.kind === "agentMessage"
    );
    const taskIdx = delegatedIdx >= 0 ? delegatedIdx : entries.findIndex(isUserEntry);
    const inherited = taskIdx > 0 ? entries.slice(0, taskIdx) : [];
    const rest = taskIdx >= 0 ? entries.slice(taskIdx + 1) : entries;
    const plan: ProcessPlan = groupToolCalls
      ? planProcessSegments(rest, !hideThinking)
      : EMPTY_PROCESS_PLAN;
    return {
      toolResultMap,
      latestAssistantId,
      toolCallCount,
      taskText: taskIdx >= 0 ? userText(entries[taskIdx]) : "",
      inherited,
      rest,
      plan,
    };
  }, [entries, groupToolCalls, hideThinking]);

  if (!target) return null;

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
    try {
      await interruptSubagent(rootSessionId, childId);
      void loadTranscript(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSend = async () => {
    const msg = messageDraft.trim();
    if (!msg || !isRootRunning || sending) return;
    setSending(true);
    setError(null);
    try {
      await sendSubagentMessage(rootSessionId, childId, msg);
      setMessageDraft("");
      stickRef.current = true;
      void loadTranscript(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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

  const taskIsLong =
    view.taskText.length > TASK_CLAMP_CHARS ||
    view.taskText.split("\n").length > TASK_CLAMP_LINES;

  const metaChip =
    "inline-flex max-w-full items-center gap-1 text-[11.5px] text-tx-secondary tabular-nums";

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
        className="pragent-agent-inspector pragent-animate-modal flex h-full max-h-[85dvh] w-full max-w-[840px] flex-col overflow-hidden rounded-[var(--ui-radius-dialog)] border border-bd-strong bg-canvas outline-none dsw-shadow-popover"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="pragent-agent-header flex items-start justify-between gap-3 border-b border-bd-subtle">
          <div className="flex min-w-0 items-start gap-3">
            <div className="pragent-extension-icon">
              {subagentInfo?.mode === "fork" ? (
                <GitFork className="w-[18px] h-[18px]" />
              ) : (
                <Bot className="w-[18px] h-[18px]" />
              )}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span
                  id={titleId}
                  className="font-mono text-[15px] font-semibold text-tx-primary truncate"
                >
                  {subagentInfo?.name || childId}
                </span>
                <span
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11.5px] font-medium ${statusClass(
                    subagentInfo?.status ?? "inactive"
                  )}`}
                >
                  {isChildRunning && <Loader2 className="w-2.5 h-2.5 animate-spin" />}
                  {statusText}
                </span>
              </div>
              {subagentInfo?.label && (
                <div className="mt-0.5 text-[12px] text-tx-secondary truncate" title={subagentInfo.label}>
                  {subagentInfo.label}
                </div>
              )}
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className={metaChip}>
                  {subagentInfo?.mode === "fork" ? t("subagent.mode.fork") : t("subagent.mode.spawn")}
                </span>
                {subagentInfo && (
                  <span className={`${metaChip} font-mono`}>
                    {t("subagent.inspector.depth", { depth: subagentInfo.delegationDepth })}
                  </span>
                )}
                {subagentInfo?.modelId && (
                  <span className={`${metaChip} font-mono`} title={`${subagentInfo.provider}/${subagentInfo.modelId}`}>
                    <Cpu className="w-3 h-3" />
                    {subagentInfo.modelId}
                  </span>
                )}
                {elapsedLabel && (
                  <span className={`${metaChip} font-mono`}>
                    <Clock className="w-3 h-3" />
                    {elapsedLabel}
                  </span>
                )}
                {view.toolCallCount > 0 && (
                  <span className={metaChip}>
                    <Wrench className="w-3 h-3" />
                    {t("subagent.inspector.toolCalls", { count: view.toolCallCount })}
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
                className="inline-flex min-h-[30px] items-center gap-1 rounded-lg border border-danger/35 bg-danger-bg px-2.5 py-1 text-[12px] font-medium text-danger hover:bg-danger/15 transition-colors cursor-pointer"
              >
                <OctagonX className="w-3.5 h-3.5" />
                <span>{t("subagent.panel.interrupt")}</span>
              </button>
            )}
            <button
              type="button"
              onClick={closeSubagentInspector}
              aria-label={t("subagent.inspector.close")}
              className="pragent-dismiss"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Transcript body */}
        <div
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          }}
          role="region"
          aria-label={t("tool.subagent.inspect")}
          tabIndex={entries.length > 0 ? 0 : undefined}
          className="pragent-agent-record min-h-0 flex-1 overflow-y-auto"
          style={{ scrollbarGutter: "stable" }}
        >
          <div className="mx-auto w-full max-w-[740px] py-4">
            {loading && !transcript ? (
              <div role="status" className="pragent-agent-placeholder flex items-center justify-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>{t("subagent.inspector.loading")}</span>
              </div>
            ) : error && !transcript ? (
              <div role="alert" className="pragent-extension-notice">
                {error}
              </div>
            ) : entries.length === 0 ? (
              <div className="pragent-agent-placeholder">
                {t("subagent.inspector.empty")}
              </div>
            ) : (
              <>
                {view.inherited.length > 0 && (
                  <div className="mb-3">
                    <button
                      type="button"
                      onClick={() => setShowInherited((v) => !v)}
                      aria-expanded={showInherited}
                      className="inline-flex min-h-[28px] items-center gap-1.5 rounded-lg px-1 -mx-1 py-0.5 text-[12px] text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
                    >
                      {showInherited ? (
                        <ChevronDown className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5" />
                      )}
                      <GitFork className="w-3.5 h-3.5" />
                      {t("subagent.inspector.inherited", { count: view.inherited.length })}
                    </button>
                    {showInherited && (
                      <div className="mt-1 ml-[7px] pl-3 border-l border-bd-strong">
                        {view.inherited.map((e) => renderEntry(e))}
                      </div>
                    )}
                  </div>
                )}

                {view.taskText && (
                  <div className="mb-2 rounded-xl border-[0.5px] border-bd-strong bg-elevated">
                    <div className="flex items-center justify-between gap-2 px-3.5 pt-2.5">
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-tx-secondary">
                        <ClipboardList className="w-3.5 h-3.5 text-accent" />
                        {t("subagent.inspector.task")}
                      </span>
                      {taskIsLong && (
                        <button
                          type="button"
                          onClick={() => setTaskExpanded((v) => !v)}
                          aria-expanded={taskExpanded}
                          className="min-h-[26px] text-[12px] text-tx-secondary hover:text-accent-ink transition-colors cursor-pointer"
                        >
                          {taskExpanded
                            ? t("subagent.inspector.collapseTask")
                            : t("subagent.inspector.expandTask")}
                        </button>
                      )}
                    </div>
                    <div
                      className={`relative px-3.5 pb-2.5 pt-1 text-[13px] text-tx-primary ${
                        taskIsLong && !taskExpanded ? "max-h-32 overflow-hidden" : ""
                      }`}
                    >
                      <MarkdownRenderer content={view.taskText} />
                      {taskIsLong && !taskExpanded && (
                        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 rounded-b-xl bg-gradient-to-t from-elevated to-transparent" />
                      )}
                    </div>
                  </div>
                )}

                {view.rest.map((e) => renderEntry(e, view.plan))}

                {isChildRunning && (
                  <div className="mt-2 inline-flex items-center gap-1.5 text-[12px] text-accent-ink">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>{statusText}</span>
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {/* Footer follow-up / steer bar */}
        <div className="pragent-agent-footer border-t border-bd-subtle bg-surface">
          <div className="mx-auto w-full max-w-[740px]">
            {error && transcript && <div className="mb-2 text-[11px] text-danger">{error}</div>}
            {isRootRunning ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSend();
                }}
              >
                <div className="flex items-end gap-2 rounded-xl border border-bd-strong bg-canvas px-3 py-2 focus-within:border-accent/60 transition-colors">
                  <textarea
                    rows={1}
                    aria-label={t("subagent.inspector.sendPlaceholder")}
                    value={messageDraft}
                    onChange={(e) => {
                      setMessageDraft(e.target.value);
                      e.target.style.height = "auto";
                      e.target.style.height = `${Math.min(e.target.scrollHeight, 128)}px`;
                    }}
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
                    placeholder={t("subagent.inspector.sendPlaceholder")}
                    disabled={sending}
                    className="min-w-0 flex-1 resize-none bg-transparent py-1 text-[13px] leading-5 max-h-32 overflow-y-auto text-tx-primary placeholder:text-tx-secondary focus-visible:outline-none"
                  />
                  <Tooltip content={t("subagent.inspector.sendBtn")} wrapperClassName="inline-flex shrink-0">
                    <button
                      type="submit"
                      disabled={sending || !messageDraft.trim()}
                      aria-label={t("subagent.inspector.sendBtn")}
                      className="pragent-btn-primary grid size-[32px] shrink-0 cursor-pointer place-items-center rounded-lg"
                    >
                      {sending ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Send className="w-4 h-4" />
                      )}
                    </button>
                  </Tooltip>
                </div>
                <div className="mt-1 px-1 text-[11.5px] text-tx-secondary">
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
        </div>
      </div>
    </div>
  );
};
