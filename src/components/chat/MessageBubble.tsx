import React, { memo, useEffect, useRef, useState } from "react";
import {
  Bookmark,
  ChevronDown,
  ChevronRight,
  Scissors,
  GitBranch,
  GitFork,
  Copy,
  Check,
  ArrowRight,
  Terminal,
  Paperclip,
  RotateCcw,
  Bot,
  FileDiff,
} from "lucide-react";
import type { DisplayEntry, ToolResultContentPart, ToolResultDetails } from "@/types/ipc";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolCallGroup } from "@/components/tools/ToolCallGroup";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import type { ToolCardProps } from "@/components/tools/ToolCard";
import type { EntryProcessPlan } from "@/lib/processSegments";
import type { TurnDiffSummary } from "@/lib/chatTurns";
import { ProcessSegmentRow, toolCardPropsFor } from "./ProcessSegmentRow";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionStore, type LiveToolExec } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useI18n } from "@/lib/i18n";
import { appPrompt } from "@/components/ui/AppDialog";
import { ImagePreviewModal, type PreviewImageData } from "@/components/ui/ImagePreviewModal";
import { Tooltip } from "@/components/ui/Tooltip";
import { safeCopyText } from "@/lib/clipboard";
import { stripAttachedFilesXml, toRelativeDisplayPath } from "@/lib/agentHelpers";

const EMPTY_LIVE_TOOLS: Record<string, LiveToolExec> = {};

export interface PairedToolResult {
  isError: boolean;
  content: ToolResultContentPart[];
  details?: ToolResultDetails;
}

interface MessageBubbleProps {
  entry: DisplayEntry;
  toolResultMap: Record<string, PairedToolResult>;
  isLatestAssistant?: boolean;
  compactProcess?: boolean;
  showRetry?: boolean;
  /** Cross-message merge plan for this entry's thinking/tool-call parts. */
  processPlan?: EntryProcessPlan;
  latestAssistantId?: string;
  /** Hide actions that act on the main session (label/fork/jump); copy stays. */
  readOnly?: boolean;
  /** Run state of the session this entry belongs to (e.g. a subagent); disables main-session live tools. */
  runActiveOverride?: boolean;
  /** File edit/write summary for a completed turn, rendered always-visible in the turn footer. */
  turnDiffSummary?: TurnDiffSummary;
  /** Suppress redundant stopped badge when the turn summary header already conveys aborted status. */
  suppressAbortedNote?: boolean;
}

interface SubagentNoticeBubbleProps {
  title: string;
  body: string;
  canInspect?: boolean;
  childId?: string;
  sessionId?: string;
}

const SubagentNoticeBubble: React.FC<SubagentNoticeBubbleProps> = ({
  title,
  body,
  canInspect = false,
  childId,
  sessionId,
}) => {
  const [expanded, setExpanded] = useState(false);
  const openSubagentInspector = useSessionStore((s) => s.openSubagentInspector);
  const { t } = useI18n();

  return (
    <div className="my-2 rounded-xl border border-bd-subtle bg-elevated/70 px-3 py-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex items-center gap-1.5 min-w-0 text-left text-tx-secondary hover:text-tx-primary transition-colors cursor-pointer"
        >
          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5 shrink-0 text-tx-muted" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 shrink-0 text-tx-muted" />
          )}
          <Bot className="w-3.5 h-3.5 shrink-0 text-accent" />
          <span className="font-medium truncate">{title}</span>
        </button>
        <div className="flex items-center gap-1.5 shrink-0">
          {canInspect && childId && sessionId && (
            <button
              type="button"
              onClick={() =>
                // The notice may render in a non-root session; inspector APIs need the root.
                openSubagentInspector(
                  useSessionStore.getState().subagentTrees[sessionId]?.rootSessionId ?? sessionId,
                  childId
                )
              }
              className="rounded-md border border-bd-subtle bg-surface px-2 py-0.5 text-[10px] font-medium text-tx-secondary hover:border-accent/40 hover:text-accent transition-colors cursor-pointer"
            >
              {t("tool.subagent.inspect")}
            </button>
          )}
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-[10px] text-tx-muted hover:text-tx-secondary cursor-pointer"
          >
            {expanded ? t("subagent.notice.collapse") : t("subagent.notice.expand")}
          </button>
        </div>
      </div>
      {expanded && (
        <pre className="mt-2 border-t border-bd-subtle pt-2 text-[11px] font-mono text-tx-secondary whitespace-pre-wrap break-words max-h-[240px] overflow-y-auto">
          {body}
        </pre>
      )}
    </div>
  );
};

export const MessageBubble: React.FC<MessageBubbleProps> = memo(({
  entry,
  toolResultMap,
  isLatestAssistant = false,
  compactProcess = false,
  showRetry = false,
  processPlan,
  latestAssistantId,
  readOnly = false,
  runActiveOverride,
  turnDiffSummary,
  suppressAbortedNote = false,
}) => {
  const hideThinking = useConfigStore(
    (s) => s.bundle?.effectiveSettings.hideThinkingBlock ?? false
  );
  const isRunning = useSessionStore((s) => s.isRunning);
  const runningSessionId = useSessionStore((s) => s.runningSessionId);
  const currentSessionId = useSessionStore((s) => s.current?.sessionId);
  const thinkingDurations = useSessionStore((s) =>
    entry.kind === "message" ? s.thinkingDurationsByEntryId[entry.id] : undefined
  );
  const hasUnpairedToolCall =
    entry.kind === "message" &&
    entry.message.role === "assistant" &&
    entry.message.content.some((p) => p.type === "toolCall" && !toolResultMap[p.id]);
  const liveTools = useSessionStore((s) =>
    runActiveOverride === undefined &&
    hasUnpairedToolCall &&
    s.isRunning &&
    s.runningSessionId === s.current?.sessionId
      ? s.liveTools
      : EMPTY_LIVE_TOOLS
  );
  const activeRunInThisSession =
    runActiveOverride ?? (isRunning && runningSessionId === currentSessionId);
  const forkFrom = useSessionStore((s) => s.forkFrom);
  const switchBranch = useSessionStore((s) => s.switchBranch);
  const setLabel = useSessionStore((s) => s.setLabel);
  const sendPrompt = useSessionStore((s) => s.sendPrompt);

  const [summaryOpen, setSummaryOpen] = useState(false);
  const [bashOpen, setBashOpen] = useState(true);
  const [openAttachmentIdx, setOpenAttachmentIdx] = useState<number | null>(null);
  const [previewImage, setPreviewImage] = useState<PreviewImageData | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const { t } = useI18n();

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  if (entry.kind === "bashExecution") {
    const isErr = entry.cancelled || (entry.exitCode !== undefined && entry.exitCode !== 0);
    return (
      <div className="my-4 rounded-2xl border-[0.5px] border-bd-strong bg-surface overflow-hidden">
        <div className="flex items-center justify-between gap-2 px-3.5 py-2 border-b-[0.5px] border-bd-subtle bg-sidebar/60">
          <div className="flex items-center gap-2 min-w-0">
            <Terminal className="w-3.5 h-3.5 text-accent shrink-0" />
            <span
              className={`rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold shrink-0 ${
                entry.excludeFromContext
                  ? "bg-hover text-tx-muted"
                  : "bg-accent-subtle text-accent"
              }`}
              title={
                entry.excludeFromContext
                  ? t("bash.excludedCtx")
                  : t("bash.includedCtx")
              }
            >
              {entry.excludeFromContext ? "!!" : "!"}
            </span>
            <code className="text-xs font-mono text-tx-primary truncate">{entry.command}</code>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {entry.excludeFromContext && (
              <span className="text-[10px] text-tx-muted">{t("bash.excludedBadge")}</span>
            )}
            <span
              className={`text-[10px] font-mono px-1.5 py-0.5 rounded-md ${
                isErr ? "bg-danger-bg text-danger" : "bg-success/15 text-success"
              }`}
            >
              {entry.cancelled
                ? t("bash.cancelled")
                : entry.exitCode !== undefined
                  ? `exit ${entry.exitCode}`
                  : "done"}
            </span>
            <button
              type="button"
              onClick={() => setBashOpen((v) => !v)}
              className="p-1 rounded-md text-tx-muted hover:bg-hover hover:text-tx-primary"
            >
              {bashOpen ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )}
            </button>
          </div>
        </div>
        {bashOpen && (
          <pre className="max-h-72 overflow-auto p-3 font-mono text-[11.5px] leading-relaxed text-tx-secondary whitespace-pre-wrap break-words">
            {entry.output}
          </pre>
        )}
      </div>
    );
  }

  if (entry.kind === "compaction" || entry.kind === "branchSummary") {
    const isCompaction = entry.kind === "compaction";
    return (
      <div className="my-5">
        <div className="flex items-center gap-3">
          <div className="h-[0.5px] flex-1 bg-bd-strong" />
          <button
            type="button"
            onClick={() => setSummaryOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-full border-[0.5px] border-bd-strong bg-surface px-3 py-1 text-[11px] text-tx-secondary hover:bg-hover transition-colors"
          >
            {isCompaction ? (
              <Scissors className="w-3 h-3 text-accent" />
            ) : (
              <GitBranch className="w-3 h-3 text-accent" />
            )}
            <span>
              {isCompaction
                ? t("msg.compacted", { k: Math.round(entry.tokensBefore / 1000) })
                : t("msg.branchSummary")}
            </span>
            {summaryOpen ? (
              <ChevronDown className="w-3 h-3" />
            ) : (
              <ChevronRight className="w-3 h-3" />
            )}
          </button>
          <div className="h-[0.5px] flex-1 bg-bd-strong" />
        </div>
        {summaryOpen && (
          <div className="mt-2 rounded-2xl border-[0.5px] border-bd-strong bg-surface p-3.5 text-xs">
            <MarkdownRenderer content={entry.summary} />
          </div>
        )}
      </div>
    );
  }

  const { message, label } = entry;
  const isPending = entry.id.startsWith("pending-");

  if (message.role === "toolResult") {
    return null;
  }

  const plainText = (() => {
    if (message.role === "user") {
      return message.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n");
    }
    return message.content
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n\n");
  })();

  const copyText =
    message.role === "user" ? stripAttachedFilesXml(plainText) : plainText;

  const handleCopy = () => {
    void safeCopyText(copyText).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1500);
    });
  };

  const handleLabel = async () => {
    if (isPending) return;
    const next = await appPrompt({
      title: t("msg.labelPrompt"),
      defaultValue: label || "",
    });
    if (next === null) return;
    try {
      await setLabel(entry.id, next.trim() || null);
    } catch (err) {
      console.error("Failed to update label:", err);
    }
  };

  const handleRetry = () => {
    if (message.role !== "user" || isPending) return;
    const retryImages = message.content
      .filter((part): part is { type: "image"; data: string; mimeType: string } => part.type === "image")
      .map((part) => ({ data: part.data, mimeType: part.mimeType }));
    void sendPrompt(plainText, retryImages, "normal").catch((err) => {
      console.error("Failed to retry prompt:", err);
    });
  };

  const isUserMessage = message.role === "user";

  // DSH 28px circle icon actions
  const isToolProcessMessage =
    message.role === "assistant" &&
    message.content.some((part) => part.type === "toolCall");
  const ActionBar = isToolProcessMessage ? null : (
    <div
      className={`${
        isUserMessage && showRetry
          ? "opacity-100"
          : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
      } transition-opacity flex items-center gap-0.5 text-tx-tertiary`}
    >
      {copyText && (
        <Tooltip content={t("msg.copy")}>
          <button
            type="button"
            onClick={handleCopy}
            className="grid place-items-center h-7 w-7 rounded-full hover:bg-hover hover:text-tx-primary transition-colors"
            aria-label={t("msg.copy")}
          >
            {copied ? <Check className="w-[14px] h-[14px] text-success" /> : <Copy className="w-[14px] h-[14px]" />}
          </button>
        </Tooltip>
      )}
      {isUserMessage ? (
        showRetry && !isPending && (
          <Tooltip content={t("app.retry")}>
            <button
              type="button"
              onClick={handleRetry}
              className="grid place-items-center h-7 w-7 rounded-full hover:bg-hover hover:text-tx-primary transition-colors"
              aria-label={t("app.retry")}
            >
              <RotateCcw className="w-[14px] h-[14px]" />
            </button>
          </Tooltip>
        )
      ) : (
        !isPending && !readOnly && (
          <>
            <Tooltip content={t("msg.label")}>
              <button
                type="button"
                onClick={handleLabel}
                className="grid place-items-center h-7 w-7 rounded-full hover:bg-hover hover:text-tx-primary transition-colors"
                aria-label={t("msg.label")}
              >
                <Bookmark className="w-[14px] h-[14px]" />
              </button>
            </Tooltip>
            <Tooltip content={t("msg.fork")}>
              <button
                type="button"
                onClick={() => forkFrom(entry.id)}
                className="grid place-items-center h-7 w-7 rounded-full hover:bg-hover hover:text-tx-primary transition-colors"
                aria-label={t("msg.fork")}
              >
                <GitFork className="w-[14px] h-[14px]" />
              </button>
            </Tooltip>
            {!isRunning && (
              <Tooltip content={t("msg.jump")}>
                <button
                  type="button"
                  onClick={() => switchBranch(entry.id, false)}
                  className="grid place-items-center h-7 w-7 rounded-full hover:bg-hover hover:text-tx-primary transition-colors"
                  aria-label={t("msg.jump")}
                >
                  <ArrowRight className="w-[14px] h-[14px]" />
                </button>
              </Tooltip>
            )}
          </>
        )
      )}
    </div>
  );

  // User bubble: color comes from --dsw-bg-user-bubble (tokens.css).
  if (message.role === "user") {
    if (entry.source) {
      const title =
        entry.source.kind === "agentMessage"
          ? t("subagent.notice.agentMessageTitle", { name: entry.source.senderName })
          : t("subagent.notice.settledTitle", {
              name: entry.source.senderName,
              status: entry.source.stopReason,
            });
      const canInspect = entry.source.kind === "subagentSettled";
      const childId =
        entry.source.kind === "subagentSettled" ? entry.source.senderSessionId : undefined;
      return (
        <SubagentNoticeBubble
          title={title}
          body={plainText}
          canInspect={canInspect}
          childId={childId}
          sessionId={currentSessionId}
        />
      );
    }
    const goalCont = parseGoalContinuation(plainText);
    if (goalCont) {
      return (
        <div className="my-3 flex items-center gap-3">
          <div className="h-[0.5px] flex-1 bg-bd-subtle" />
          <span className="inline-flex items-center gap-1.5 rounded-full border-[0.5px] border-bd-subtle bg-surface px-3 py-0.5 text-[11px] text-tx-muted tabular-nums">
            {t("goal.continueDivider", {
              round: goalCont.round,
              max: goalCont.max,
            })}
          </span>
          <div className="h-[0.5px] flex-1 bg-bd-subtle" />
        </div>
      );
    }

    return (
      <div data-turn-id={entry.id} className="group my-4 flex flex-col items-end">
        {label && (
          <span className="mb-1 inline-flex items-center gap-1 rounded-full bg-accent-subtle px-2 py-0.5 text-[10px] text-accent">
            <Bookmark className="w-2.5 h-2.5" />
            {label}
          </span>
        )}
        <div className="max-w-[85%] rounded-[var(--ui-radius-composer)] bg-user-bubble px-4 py-2.5 text-[14px] leading-[22px] text-tx-primary">
          {message.content.map((part, idx) => {
            if (part.type !== "text") {
              return (
                <Tooltip key={idx} content={t("composer.previewImage")}>
                  <button
                    type="button"
                    onClick={() =>
                      setPreviewImage({ data: part.data, mimeType: part.mimeType })
                    }
                    aria-label={t("composer.previewImage")}
                    className="mt-2 block cursor-zoom-in"
                  >
                    <img
                      src={`data:${part.mimeType};base64,${part.data}`}
                      alt="attachment"
                      className="max-h-60 rounded-xl border-[0.5px] border-bd-strong"
                    />
                  </button>
                </Tooltip>
              );
            }
            const parsed = splitAttachedFiles(part.text);
            return (
              <div key={idx}>
                {parsed.prompt && (
                  <div className="whitespace-pre-wrap break-words">{parsed.prompt}</div>
                )}
                {parsed.files.length > 0 && (
                  <div className="mt-2 flex flex-col gap-1.5 border-t-[0.5px] border-bd-subtle pt-2">
                    <div className="flex flex-wrap gap-1.5">
                      {parsed.files.map((af, fIdx) => (
                        <button
                          key={fIdx}
                          type="button"
                          onClick={() =>
                            setOpenAttachmentIdx((prev) => (prev === fIdx ? null : fIdx))
                          }
                          className="inline-flex items-center gap-1 rounded-lg border-[0.5px] border-bd-strong bg-surface/80 px-2 py-0.5 text-[11px] font-mono text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer"
                        >
                          <Paperclip className="w-3 h-3 text-accent shrink-0" />
                          <span>{af.path}</span>
                          {af.note && <span className="text-tx-muted">({af.note})</span>}
                        </button>
                      ))}
                    </div>
                    {openAttachmentIdx !== null &&
                      parsed.files[openAttachmentIdx] &&
                      parsed.files[openAttachmentIdx].body && (
                        <pre className="max-h-56 overflow-auto rounded-xl border-[0.5px] border-bd-subtle bg-surface/90 p-2.5 text-[11px] font-mono text-tx-secondary whitespace-pre-wrap break-words">
                          {parsed.files[openAttachmentIdx].body}
                        </pre>
                      )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="mt-0.5">{ActionBar}</div>
        <ImagePreviewModal
          image={previewImage}
          onClose={() => setPreviewImage(null)}
        />
      </div>
    );
  }

  // Group consecutive ToolCall parts into one DSH ToolCallGroup
  const renderedParts = (() => {
    const nodes: React.ReactNode[] = [];
    let toolBuf: ToolCardProps[] = [];

    // Key by the first call id: the old index-based suffix changed whenever a
    // later text part arrived, remounting the group and losing expand state.
    const flush = (_suffix?: string) => {
      if (toolBuf.length === 0) return;
      nodes.push(<ToolCallGroup key={`grp-${toolBuf[0].toolCallId}`} calls={toolBuf} />);
      toolBuf = [];
    };

    message.content.forEach((part, idx) => {
      const planned = compactProcess ? undefined : processPlan?.get(idx);
      if (planned !== undefined) {
        // Part belongs to a merged segment: render the row at its first part only.
        flush(String(idx));
        if (planned) {
          nodes.push(
            <ProcessSegmentRow
              key={planned.key}
              segment={planned}
              toolResultMap={toolResultMap}
              latestAssistantId={latestAssistantId}
              runActiveOverride={runActiveOverride}
            />
          );
        }
        return;
      }
      if (part.type === "toolCall") {
        if (compactProcess) return;
        toolBuf.push(
          toolCardPropsFor(
            part,
            toolResultMap[part.id],
            liveTools[part.id],
            activeRunInThisSession,
            activeRunInThisSession && isLatestAssistant,
            t("tool.interrupted")
          )
        );
      } else {
        flush(String(idx));
        if (part.type === "thinking") {
          if (!hideThinking && !compactProcess) {
            nodes.push(
              <ThinkingBlock
                key={`th-${idx}`}
                thinking={part.thinking}
                durationMs={thinkingDurations?.[idx]}
              />
            );
          }
        } else if (part.type === "text") {
          nodes.push(<MarkdownRenderer key={`tx-${idx}`} content={part.text} />);
        }
      }
    });
    flush("end");
    return nodes;
  })();

  const isAborted = message.stopReason === "aborted";
  const showAbortedBadge = isAborted && !suppressAbortedNote;

  if (
    isAborted &&
    suppressAbortedNote &&
    renderedParts.length === 0 &&
    !label &&
    !turnDiffSummary
  ) {
    return null;
  }

  return (
    <div
      className={`group flex flex-col gap-1.5 ${
        isLatestAssistant || turnDiffSummary ? "mt-2 mb-1" : "mt-1.5 mb-0.5"
      }`}
    >
      {label && (
        <span className="self-start inline-flex items-center gap-1 rounded-full bg-accent-subtle px-2 py-0.5 text-[10px] text-accent">
          <Bookmark className="w-2.5 h-2.5" />
          {label}
        </span>
      )}

      {/* Local boundary: one bad ToolCard/Markdown subtree must not take down the whole app. */}
      <ErrorBoundary compact>{renderedParts}</ErrorBoundary>

      {showAbortedBadge && (
        <div className="inline-flex items-center gap-1.5 self-start rounded-full border-[0.5px] border-bd-subtle bg-surface/75 px-2.5 py-0.5 text-[11px] leading-4 text-tx-muted select-none">
          <span className="h-1.5 w-1.5 shrink-0 rounded-[1px] bg-tx-muted/75" />
          <span>{t("msg.aborted")}</span>
        </div>
      )}

      {turnDiffSummary && <TurnDiffSummaryBar summary={turnDiffSummary} readOnly={readOnly} />}

      {turnDiffSummary && ActionBar ? (
        <div className="mt-0.5 flex flex-wrap items-center justify-between gap-2 min-h-[28px]">
          {ActionBar}
        </div>
      ) : !isPending && ActionBar ? (
        <div className="pointer-events-none relative h-[34px]">
          <div className="pointer-events-auto absolute right-0 top-0 z-10 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity duration-150 flex items-center rounded-full border-[0.5px] border-bd-subtle bg-elevated/95 px-1 py-0.5 dsw-shadow-card">
            {ActionBar}
          </div>
        </div>
      ) : null}
    </div>
  );
});

MessageBubble.displayName = "MessageBubble";

const TurnDiffSummaryBar: React.FC<{ summary: TurnDiffSummary; readOnly: boolean }> = ({
  summary,
  readOnly,
}) => {
  const { t } = useI18n();
  const cwd = useWorkspaceStore((s) => s.cwd);
  const [expanded, setExpanded] = useState(false);

  const openChangesTab = () => {
    if (readOnly) return;
    useAppStore.getState().setActiveWorkbenchTab("changes");
    void useWorkspaceStore.getState().refreshGitDiff();
  };

  return (
    <div className="mt-1.5 w-full rounded-xl border-[0.5px] border-bd-subtle bg-surface/65 overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5">
        <button
          type="button"
          onClick={() => {
            if (summary.files.length > 0) {
              setExpanded((v) => !v);
            }
          }}
          aria-expanded={expanded}
          className={`flex min-w-0 items-center gap-1.5 text-left text-[12px] leading-5 ${
            summary.files.length > 0
              ? "cursor-pointer hover:text-tx-primary"
              : "cursor-default"
          }`}
        >
          <span className="text-tx-secondary truncate">
            {summary.fileCount === 1
              ? t("turn.fileChangedOne")
              : t("turn.filesChanged", { count: summary.fileCount })}
          </span>
          <span className="inline-flex items-center gap-1 font-mono text-[12px] font-medium tabular-nums shrink-0">
            {(summary.addedLines > 0 || summary.removedLines === 0) && (
              <span className="text-success">+{summary.addedLines}</span>
            )}
            {summary.removedLines > 0 && (
              <span className="text-danger">-{summary.removedLines}</span>
            )}
          </span>
          {summary.files.length > 0 && (
            <ChevronRight
              className={`h-3.5 w-3.5 shrink-0 text-tx-muted transition-transform duration-150 ${
                expanded ? "rotate-90" : ""
              }`}
              strokeWidth={1.75}
            />
          )}
        </button>

        {!readOnly && (
          <Tooltip content={t("turn.viewChanges")}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                openChangesTab();
              }}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border-[0.5px] border-bd-subtle bg-elevated/85 px-2.5 py-1 text-[12px] leading-none font-medium text-tx-secondary hover:bg-hover-solid hover:text-tx-primary hover:border-bd-strong transition-colors cursor-pointer"
            >
              <FileDiff className="h-3.5 w-3.5 text-tx-muted" strokeWidth={1.75} />
              <span>{t("turn.review")}</span>
            </button>
          </Tooltip>
        )}
      </div>

      {expanded && summary.files.length > 0 && (
        <div className="border-t-[0.5px] border-bd-subtle/80 px-2 py-1.5 space-y-0.5 bg-surface/40">
          {summary.files.map((file) => {
            const label = toRelativeDisplayPath(file.path, cwd) || file.path;
            return (
              <button
                key={file.path}
                type="button"
                disabled={readOnly}
                onClick={openChangesTab}
                className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-[11.5px] ${
                  readOnly
                    ? "cursor-default"
                    : "cursor-pointer hover:bg-hover/70"
                }`}
              >
                <span className="truncate font-mono text-tx-secondary">{label}</span>
                <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] font-medium tabular-nums">
                  {(file.addedLines > 0 || file.removedLines === 0) && (
                    <span className="text-success">+{file.addedLines}</span>
                  )}
                  {file.removedLines > 0 && (
                    <span className="text-danger">-{file.removedLines}</span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

interface ParsedAttachedFile {
  path: string;
  note?: string;
  body: string;
}

function splitAttachedFiles(raw: string): { prompt: string; files: ParsedAttachedFile[] } {
  const marker = "\n\n<attached_files>\n";
  const endMarker = "\n</attached_files>";
  const start = raw.indexOf(marker);
  const end = raw.lastIndexOf(endMarker);
  if (start < 0 || end <= start) {
    return { prompt: raw, files: [] };
  }

  const prompt = raw.slice(0, start);
  const inner = raw.slice(start + marker.length, end);
  const files: ParsedAttachedFile[] = [];

  const selfClosingRe = /<file\s+path="([^"]+)"(?:\s+(?:kind|note)="([^"]+)")?[^>]*\/>/g;
  const blockRe = /<file\s+path="([^"]+)"(?:\s+truncated="true")?>\n([\s\S]*?)\n<\/file>/g;

  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(inner)) !== null) {
    files.push({ path: unescapeAttr(m[1]), body: m[2] });
  }
  while ((m = selfClosingRe.exec(inner)) !== null) {
    files.push({
      path: unescapeAttr(m[1]),
      note: m[2] ? unescapeAttr(m[2]) : undefined,
      body: "",
    });
  }

  if (files.length === 0) {
    return { prompt: raw, files: [] };
  }
  return { prompt, files };
}

function unescapeAttr(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

function parseGoalContinuation(raw: string): { round: string; max: string } | null {
  const m = /<goal_continue\s+round="([^"]+)"\s+max="([^"]+)"/.exec(raw);
  if (!m) return null;
  return { round: m[1], max: m[2] };
}
