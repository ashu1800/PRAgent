import { openSharedImage } from "@/lib/viewTransition";
import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Bookmark,
  ChevronDown,
  ChevronRight,
  Scissors,
  GitBranch,
  GitFork,
  ArrowRight,
  Terminal,
  Paperclip,
  RotateCcw,
  Bot,
  Pencil,
  ZoomIn,
  Undo2,
  Zap,
  Loader2,
  History,
  Trash2,
  RefreshCw,
  MoreHorizontal,
  SquarePen,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import type {
  DisplayEntry,
  ImageAttachment,
  ToolResultContentPart,
  ToolResultDetails,
} from "@/types/ipc";
import {
  RewindConfirmModal,
  RevisionHistoryModal,
  TurnUsageBadge,
  type RewindRequest,
  type TurnUsageSummary,
} from "./MessageActionsExtras";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolCallGroup } from "@/components/tools/ToolCallGroup";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ToolCard, type ToolCardProps } from "@/components/tools/ToolCard";
import type { EntryProcessPlan } from "@/lib/processSegments";
import { useCommandTarget } from "./commandTarget";
import { ProcessSegmentRow, toolCardPropsFor } from "./ProcessSegmentRow";
import { useConfigStore } from "@/stores/useConfigStore";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionLive, useSessionStore } from "@/stores/useSessionStore";
import { useSubagentStore } from "@/stores/useSubagentStore";
import { launchSendFlight } from "@/lib/sendFlight";
import { useI18n } from "@/lib/i18n";
import { appPrompt } from "@/components/ui/AppDialog";
import { appToast } from "@/lib/toast";
import { focusComposer } from "@/lib/composerDraft";
import { getRevisionChain, recordRevision } from "@/lib/revisionHistory";
import { ImagePreviewModal, type PreviewImageData } from "@/components/ui/ImagePreviewModal";
import { Tooltip } from "@/components/ui/Tooltip";
import { UserFileReferenceButton } from "@/components/ui/UserFileReference";
import { handleMenuKeyDown, openMenuOnArrow } from "@/lib/floatingMenu";
import { CopyCheckIcon, useCopiedState } from "@/components/ui/CopyFeedback";
import { copyWithFeedback } from "@/lib/actionFeedback";
import { toImageDataUrl } from "@/lib/imageData";
import { copyImageOnContextMenu } from "@/lib/imageClipboard";
import { isBackgroundJobNotice, stripAttachedFilesXml } from "@/lib/agentHelpers";
import {
  groupUserMessageContent,
  parseUserTextSegments,
  type UserImageItem,
} from "@/lib/userMessageLayout";


export interface PairedToolResult {
  entryId: string;
  isError: boolean;
  content: ToolResultContentPart[];
  details?: ToolResultDetails;
}

interface MessageBubbleProps {
  revealMatch?: boolean;
  entry: DisplayEntry;
  toolResultMap: Record<string, PairedToolResult>;
  isLatestAssistant?: boolean;
  compactProcess?: boolean;
  showRetry?: boolean;
  /** Cross-message merge plan for this entry's thinking/tool-call parts. */
  processPlan?: EntryProcessPlan;
  /** Segment key of the active trailing process row when the turn ends on a merged segment. */
  trailingProcessSegmentKey?: string | null;
  liveThinkingActive?: boolean;
  liveThinkingStartedAt?: number;
  latestAssistantId?: string;
  /** Hide actions that act on the main session (label/fork/jump); copy stays. */
  readOnly?: boolean;
  /** Run state of the session this entry belongs to (e.g. a subagent); disables main-session live tools. */
  runActiveOverride?: boolean;
  /** Suppress redundant stopped badge when the turn summary header already conveys aborted status. */
  suppressAbortedNote?: boolean;
  /** Accumulated usage breakdown for this completed turn (`TurnUsageBadge`). */
  turnUsage?: TurnUsageSummary | null;
  /** Primary user boundary id of this turn (enables Rerun / Delete turn on assistant reply). */
  turnUserEntryId?: string;
  turnUserText?: string;
  turnUserImages?: ImageAttachment[];
}

function formatMessageClock(ts?: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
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
  const openSubagentInspector = useSubagentStore((s) => s.openSubagentInspector);
  const { t } = useI18n();

  return (
    <div className="my-2 rounded-xl border border-bd-divider bg-elevated/75 px-3 py-2 text-xs dsw-shadow-card">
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
                  useSubagentStore.getState().subagentTrees[sessionId]?.rootSessionId ?? sessionId,
                  childId
                )
              }
              className="rounded-md border border-bd-subtle bg-surface px-2 py-0.5 text-[11px] font-medium text-tx-secondary hover:border-accent/40 hover:text-accent transition-colors cursor-pointer"
            >
              {t("tool.subagent.inspect")}
            </button>
          )}
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-[11px] text-tx-muted hover:text-tx-secondary cursor-pointer"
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

const MESSAGE_FOLD_HEIGHT_PX = 320;

/** Wraps tall user messages with a 320px fade clamp + Show more/less toggle (`message-fold`). */
const FoldableUserBubble: React.FC<{
  revealMatch?: boolean;
  isImageOnly: boolean;
  pendingFlight?: boolean;
  media?: React.ReactNode;
  children: React.ReactNode;
}> = ({ isImageOnly, pendingFlight = false, media, children, revealMatch }) => {
  const messageFoldEnabled = useAppStore((s) => s.experience.messageFoldEnabled);
  const { t } = useI18n();
  const bubbleRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const el = bubbleRef.current;
    if (!el || !pendingFlight) return;
    // The launch hides the bubble for two frames while the list settles its scroll; the
    // cleanup restores it if this entry is replaced before the flight lands.
    return launchSendFlight(el);
  }, [pendingFlight]);

  useLayoutEffect(() => {
    const el = bubbleRef.current;
    const content = contentRef.current;
    if (!el || !content || !messageFoldEnabled) {
      setOverflowing(false);
      return;
    }
    const measure = () => {
      const borderHeight = el.offsetHeight - el.clientHeight;
      setOverflowing(content.offsetHeight + borderHeight > MESSAGE_FOLD_HEIGHT_PX);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    // 折叠后外框高度不变，观察内层才能感知附件收起。运行状态切换不会再重测历史气泡。
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, [messageFoldEnabled]);

  useLayoutEffect(() => {
    if (revealMatch) setExpanded(true);
  }, [revealMatch]);
  const folded = messageFoldEnabled && overflowing && !expanded;
  useLayoutEffect(() => {
    const bubble = bubbleRef.current;
    const content = contentRef.current;
    if (!folded || !bubble || !content) return;
    const controls = content.querySelectorAll<HTMLElement>("a[href], button, pre, [tabindex]");
    if (controls.length === 0) return;
    const sync = () => {
      const bottom = bubble.getBoundingClientRect().bottom - bubble.clientTop;
      for (const control of controls) {
        control.inert = control.getBoundingClientRect().top >= bottom;
      }
    };
    sync();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    observer?.observe(content);
    return () => {
      observer?.disconnect();
      for (const control of controls) control.inert = false;
    };
  }, [folded, children]);

  return (
    <div className="flex w-full flex-col items-end">
      <div className="flex w-full flex-col items-end gap-2.5">
        {media}
        <div
          ref={bubbleRef}
          data-user-bubble
          style={{ maxHeight: messageFoldEnabled && !expanded ? MESSAGE_FOLD_HEIGHT_PX : undefined }}
          className={`${isImageOnly ? "w-fit " : ""}max-w-[85%] rounded-[var(--ui-radius-user-bubble)] bg-user-bubble text-[length:var(--dsw-font-size-base)] leading-[calc(var(--dsw-font-size-base)+8px)] text-tx-primary ${
            folded ? "dsh-message-fold-collapsed" : messageFoldEnabled && !expanded ? "overflow-clip" : ""
          }`}
        >
          <div ref={contentRef} className={`flex flex-col ${isImageOnly ? "p-2 gap-2" : "px-3.5 py-2.5 gap-2.5"}`}>
            {children}
          </div>
        </div>
      </div>
      {messageFoldEnabled && overflowing && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] font-medium text-tx-tertiary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
        >
          <span>{expanded ? t("chat.messageCollapse") : t("chat.messageExpand")}</span>
          <ChevronDown className={`w-3 h-3 transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${expanded ? "rotate-180" : ""}`} />
        </button>
      )}
    </div>
  );
};

function QueuedSteerActions({ itemId }: { itemId: string }) {
  const { t } = useI18n();
  const [pending, setPending] = useState<"restore" | "interrupt" | null>(null);
  const canInterrupt = useSessionStore((s) => {
    const session = s.current;
    return Boolean(session && !session.worktreeUnavailable && s.isRunning && s.runStates[session.sessionId]?.runId);
  });

  async function apply(action: "restore" | "interrupt") {
    const state = useSessionStore.getState();
    const sessionId = state.current?.sessionId;
    if (pending || !sessionId || !state.steeringQueue.some((item) => item.id === itemId)) return;
    setPending(action);
    try {
      // 用原队列 ID 启动，保留附件并避免把同一条插话再追加一次。
      const ok = action === "interrupt"
        ? await state.sendRecovered(itemId, true)
        : await state.restoreQueued("steer", itemId);
      const current = useSessionStore.getState();
      if (!ok) appToast.warning(t("queue.unavailable"));
      else if (action === "restore" && current.current?.sessionId === sessionId && !current.pendingUserQuestion &&
        useAppStore.getState().activeMainView === "chat") focusComposer();
    } catch {
      appToast.error(t("queue.actionFailed"));
    } finally {
      setPending(null);
    }
  }

  return (
    <>
      <Tooltip content={t("queue.cancelRestore")}>
        <button
          type="button"
          aria-label={t("queue.cancelRestore")}
          disabled={pending !== null}
          onClick={() => void apply("restore")}
          className="grid place-items-center h-7 w-7 rounded-full hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer disabled:opacity-50"
        >
          <Undo2 className="size-3.5" aria-hidden="true" />
        </button>
      </Tooltip>
      <Tooltip content={t("queue.interruptAndStart")}>
        <button
          type="button"
          aria-label={t("queue.interruptAndStart")}
          aria-busy={pending === "interrupt"}
          disabled={!canInterrupt || pending !== null}
          onClick={() => void apply("interrupt")}
          className="grid place-items-center h-7 w-7 rounded-full text-accent-ink bg-accent-subtle enabled:hover:bg-accent-ink enabled:hover:text-canvas transition-colors cursor-pointer disabled:cursor-default disabled:opacity-50"
        >
          {pending === "interrupt"
            ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            : <Zap className="size-3.5" strokeWidth={2} aria-hidden="true" />}
        </button>
      </Tooltip>
    </>
  );
}

export const MessageBubble: React.FC<MessageBubbleProps> = memo(({
  entry,
  revealMatch,
  toolResultMap,
  isLatestAssistant = false,
  compactProcess = false,
  showRetry = false,
  processPlan,
  trailingProcessSegmentKey = null,
  liveThinkingActive = false,
  liveThinkingStartedAt,
  latestAssistantId,
  readOnly = false,
  runActiveOverride,
  suppressAbortedNote = false,
  turnUsage,
  turnUserEntryId,
  turnUserText,
  turnUserImages,
}) => {
  const hideThinking = useConfigStore(
    (s) => s.bundle?.effectiveSettings.hideThinkingBlock ?? false
  );
  const isRunning = useSessionStore((s) => s.isRunning);
  const runningSessionId = useSessionStore((s) => s.runningSessionId);
  const currentSessionId = useSessionStore((s) => s.current?.sessionId);
  const queuedSteer = useSessionStore((s) => !readOnly && entry.kind === "message" && entry.message.role === "user" &&
    s.steeringQueue.some((item) => item.id === entry.id));
  const thinkingDurations = useSessionStore((s) =>
    entry.kind === "message" ? s.thinkingDurationsByEntryId[entry.id] : undefined
  );
  const hasUnpairedToolCall =
    entry.kind === "message" &&
    entry.message.role === "assistant" &&
    entry.message.content.some((p) => p.type === "toolCall" && !toolResultMap[p.id]);
  const activeRunInThisSession =
    runActiveOverride ?? (isRunning && runningSessionId === currentSessionId);
  const liveTools = useSessionLive(
    (s) => s.liveTools,
    runActiveOverride === undefined && hasUnpairedToolCall && activeRunInThisSession
  );
  const canHostWait = isLatestAssistant || Boolean(latestAssistantId && trailingProcessSegmentKey && processPlan);
  const compacting = useSessionStore((s) => canHostWait && s.isCompacting);
  const canAwaitFollowupStream = useSessionLive((s) => {
    if (!s.waitingForModel) {
      return false;
    }
    const parts = s.streaming?.parts;
    if (!parts || parts.length === 0) return true;
    const hasToolCall = parts.some((q) => q?.type === "toolCall");
    return !parts.some((p, pIdx) => {
      if (!p) return false;
      if (p.type === "text" && p.text) return true;
      if (
        p.type === "thinking" &&
        !hideThinking &&
        (p.thinking?.trim() || pIdx === parts.length - 1)
      ) {
        return !hasToolCall;
      }
      return false;
    });
  }, canHostWait && runActiveOverride === undefined && activeRunInThisSession && !compacting);
  const awaitingFollowup = isLatestAssistant && canAwaitFollowupStream;
  const forkFrom = useSessionStore((s) => s.forkFrom);
  const switchBranch = useSessionStore((s) => s.switchBranch);
  const setLabel = useSessionStore((s) => s.setLabel);
  const retryPrompt = useSessionStore((s) => s.retryPrompt);

  const [summaryOpen, setSummaryOpen] = useState(false);
  const [bashOpen, setBashOpen] = useState(true);
  const bashButton = useCommandTarget(entry.kind === "bashExecution" ? entry.id : undefined, setBashOpen);
  const [openAttachmentKey, setOpenAttachmentKey] = useState<string | null>(null);
  const [previewGallery, setPreviewGallery] = useState<{
    images: PreviewImageData[];
    index: number;
  } | null>(null);
  const { copied, markCopied } = useCopiedState();
  const [inlineEditing, setInlineEditing] = useState(false);
  const [inlineDraft, setInlineDraft] = useState("");
  const [rewindReq, setRewindReq] = useState<RewindRequest | null>(null);
  const [rewinding, setRewinding] = useState(false);
  const [revisionsOpen, setRevisionsOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const currentSessionPath = useSessionStore((s) => s.current?.sessionPath ?? "");
  const { t } = useI18n();

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (moreMenuRef.current && !moreMenuRef.current.contains(target)) {
        setMoreOpen(false);
      }
    };
    moreMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [moreOpen]);

  const closeMoreMenu = () => {
    moreTriggerRef.current?.focus({ preventScroll: true });
    setMoreOpen(false);
  };

  if (entry.kind === "bashExecution") {
    const isErr = entry.cancelled || (entry.exitCode !== undefined && entry.exitCode !== 0);
    return (
      <div className="my-4 rounded-2xl border border-bd-subtle bg-surface overflow-hidden">
        <div className="flex items-center justify-between gap-2 px-3.5 py-2 border-b border-bd-divider bg-sidebar/60">
          <div className="flex items-center gap-2 min-w-0">
            <Terminal className="w-3.5 h-3.5 text-accent shrink-0" />
            <span
              className={`rounded-md px-1.5 py-0.5 font-mono text-[11px] font-semibold shrink-0 ${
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
              <span className="text-[11px] text-tx-muted">{t("bash.excludedBadge")}</span>
            )}
            <span
              className={`text-[11px] font-mono px-1.5 py-0.5 rounded-md ${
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
              ref={bashButton}
              aria-label={t("turn.locateCommand", { command: entry.command })}
              aria-expanded={bashOpen}
              data-result-id={entry.id}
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
            className="inline-flex items-center gap-1.5 rounded-full border border-bd-subtle bg-surface px-3 py-1 text-[11px] text-tx-secondary hover:bg-hover transition-colors"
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
          <div className="mt-2 rounded-2xl border border-bd-subtle bg-surface p-3.5 text-xs">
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
    void copyWithFeedback(copyText).then((ok) => {
      if (ok) markCopied();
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
      appToast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRetry = () => {
    if (message.role !== "user" || isPending) return;
    // Reuse the persisted prompt: appending it again would duplicate the turn both
    // in the transcript and in the model context.
    void retryPrompt(entry.id).catch((err) => {
      appToast.error(err instanceof Error ? err.message : String(err));
    });
  };

  const isUserMessage = message.role === "user";
  const msgClock = formatMessageClock(message.timestamp);
  const userImagesForDraft = isUserMessage
    ? message.content.flatMap((part) =>
        part.type === "image" ? [{ data: part.data, mimeType: part.mimeType }] : []
      )
    : [];
  const canMutateTurn =
    !isPending &&
    !readOnly &&
    !isRunning &&
    Boolean(currentSessionId) &&
    !entry.source &&
    !parseGoalContinuation(plainText) &&
    !isBackgroundJobNotice(plainText);
  const revisionCount = useMemo(
    () => (isUserMessage && currentSessionPath ? getRevisionChain(currentSessionPath).length : 0),
    [isUserMessage, currentSessionPath]
  );

  // DSH message actions bar (hover-revealed pill buttons + timestamps + revisions + rewind)
  const isToolProcessMessage =
    message.role === "assistant" &&
    message.content.some((part) => part.type === "toolCall");
  const hasMoreMenuItems = !isUserMessage && !isPending && !readOnly;
  const ActionBar = isToolProcessMessage ? null : (
    <div
      className={`${
        moreOpen
          ? "opacity-100"
          : isUserMessage && (showRetry || queuedSteer)
            ? "opacity-100"
            : isLatestAssistant && !isUserMessage
              ? "opacity-70 group-hover:opacity-100 group-focus-within:opacity-100"
              : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
      } transition-opacity flex items-center gap-0.5 text-tx-tertiary`}
    >
      {isUserMessage && msgClock && (
        <span className="mr-1 font-mono text-[11px] text-tx-muted tabular-nums select-none">
          {msgClock}
        </span>
      )}
      {copyText && (
        <Tooltip content={t(copied ? "code.copied" : "msg.copy")}>
          <button
            type="button"
            onClick={handleCopy}
            className="grid place-items-center h-7 w-7 rounded-full hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
            data-copy-state={copied ? "copied" : "idle"}
            aria-label={t(copied ? "code.copied" : "msg.copy")}
          >
            <CopyCheckIcon copied={copied} size={14} />
          </button>
        </Tooltip>
      )}
      {isUserMessage ? (
        <>
          {queuedSteer && <QueuedSteerActions itemId={entry.id} />}
          {canMutateTurn && (
            <>
              <Tooltip content={t("msg.editReplayHint")}>
                <button
                  type="button"
                  aria-label={t("msg.editReplay")}
                  className="grid place-items-center h-7 w-7 rounded-full hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
                  onClick={() =>
                    void forkFrom(entry.id, { text: copyText, images: userImagesForDraft }).catch((err) =>
                      appToast.error(err instanceof Error ? err.message : String(err))
                    )
                  }
                >
                  <Pencil className="size-3.5" />
                </button>
              </Tooltip>
              <Tooltip content={t("chat.action.retract")}>
                <button
                  type="button"
                  aria-label={t("chat.action.retract")}
                  className="grid place-items-center h-7 w-7 rounded-full hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
                  disabled={rewinding}
                  onClick={() => {
                    const state = useSessionStore.getState();
                    if (!currentSessionId || state.current?.sessionId !== currentSessionId || state.isRunning || rewinding) return;
                    setRewinding(true);
                    void forkFrom(entry.id, { text: copyText, images: userImagesForDraft })
                      .then((nextSession) => {
                        if (!nextSession || nextSession.sessionPath === currentSessionPath) return;
                        recordRevision({
                          sessionId: nextSession.sessionId,
                          sessionPath: nextSession.sessionPath,
                          title: copyText.slice(0, 60) || "Retracted prompt",
                          parentSessionPath: currentSessionPath,
                          parentEntryId: entry.id,
                          kind: "retract",
                          createdAt: Date.now(),
                        });
                      })
                      .catch((err) => appToast.error(err instanceof Error ? err.message : String(err)))
                      .finally(() => setRewinding(false));
                  }}
                >
                  <Undo2 className="size-3.5" />
                </button>
              </Tooltip>
              <Tooltip content={t("chat.action.edit")}>
                <button
                  type="button"
                  aria-label={t("chat.action.edit")}
                  className="grid place-items-center h-7 w-7 rounded-full hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
                  onClick={() => {
                    setInlineDraft(copyText);
                    setInlineEditing(true);
                  }}
                >
                  <SquarePen className="size-3.5" />
                </button>
              </Tooltip>
            </>
          )}
          {revisionCount > 1 && (
            <Tooltip content={t("chat.action.revisions")}>
              <button
                type="button"
                aria-label={t("chat.action.revisions")}
                className="inline-flex items-center gap-0.5 h-7 rounded-full px-1.5 hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer text-[11px] font-mono"
                onClick={() => setRevisionsOpen(true)}
              >
                <History className="size-3.5" />
                <span>{revisionCount}</span>
              </button>
            </Tooltip>
          )}
          {showRetry && !isPending && (
            <Tooltip content={t("app.retry")}>
              <button
                type="button"
                onClick={handleRetry}
                className="grid place-items-center h-7 w-7 rounded-full hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
                aria-label={t("app.retry")}
              >
                <RotateCcw className="w-[14px] h-[14px]" />
              </button>
            </Tooltip>
          )}
        </>
      ) : (
        !isPending && !readOnly && (
          <>
            {!isRunning && currentSessionId && turnUserEntryId && (
              <Tooltip content={t("chat.action.rerun")}>
                <button
                  type="button"
                  aria-label={t("chat.action.rerun")}
                  className="grid place-items-center h-7 w-7 rounded-full hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
                  onClick={() =>
                    setRewindReq({
                      mode: "rerun",
                      sessionId: currentSessionId,
                      sessionPath: currentSessionPath,
                      entryId: turnUserEntryId,
                      title: (turnUserText || copyText).slice(0, 60) || "Rerun turn",
                      draftText: turnUserText ?? "",
                      draftImages: turnUserImages ?? [],
                    })
                  }
                >
                  <RefreshCw className="w-[13.5px] h-[13.5px]" />
                </button>
              </Tooltip>
            )}
            {hasMoreMenuItems && (
              <div ref={moreMenuRef} className="relative">
                <Tooltip content={t("msg.moreActions")} disabled={moreOpen}>
                  <button
                    type="button"
                    ref={moreTriggerRef}
                    onKeyDown={openMenuOnArrow}
                    aria-label={t("msg.moreActions")}
                    aria-haspopup="menu"
                    aria-expanded={moreOpen}
                    onClick={() => setMoreOpen((v) => !v)}
                    className={`grid place-items-center h-7 w-7 rounded-full transition-colors cursor-pointer ${
                      moreOpen ? "bg-hover text-tx-primary" : "hover:bg-hover hover:text-tx-primary"
                    }`}
                  >
                    <MoreHorizontal className="w-[14px] h-[14px]" />
                  </button>
                </Tooltip>
                {moreOpen && (
                  <div
                    role="menu"
                    aria-label={t("msg.moreActions")}
                    onKeyDown={(event) => {
                      if (moreTriggerRef.current) handleMenuKeyDown(event, moreTriggerRef.current, () => setMoreOpen(false));
                    }}
                    className="dsw-composer-menu pragent-animate-popover absolute bottom-full left-0 z-30 mb-1.5 text-xs"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        closeMoreMenu();
                        void handleLabel();
                      }}
                      className="dsw-composer-menu-item cursor-pointer"
                    >
                      <span className="dsw-composer-menu-main">
                        <span className="dsw-composer-menu-icon">
                          <Bookmark className="w-3.5 h-3.5" />
                        </span>
                        <span className="truncate">{t("msg.label")}</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        closeMoreMenu();
                        void forkFrom(entry.id).catch((err) =>
                          appToast.error(err instanceof Error ? err.message : String(err))
                        );
                      }}
                      className="dsw-composer-menu-item cursor-pointer"
                    >
                      <span className="dsw-composer-menu-main">
                        <span className="dsw-composer-menu-icon">
                          <GitFork className="w-3.5 h-3.5" />
                        </span>
                        <span className="truncate">{t("msg.fork")}</span>
                      </span>
                    </button>
                    {!isRunning && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          closeMoreMenu();
                          void switchBranch(entry.id, false).catch((err) =>
                            appToast.error(err instanceof Error ? err.message : String(err))
                          );
                        }}
                        className="dsw-composer-menu-item cursor-pointer"
                      >
                        <span className="dsw-composer-menu-main">
                          <span className="dsw-composer-menu-icon">
                            <ArrowRight className="w-3.5 h-3.5" />
                          </span>
                          <span className="truncate">{t("msg.jump")}</span>
                        </span>
                      </button>
                    )}
                    {!isRunning && currentSessionId && turnUserEntryId && (
                      <>
                        <div className="dsw-composer-menu-sep" role="separator" />
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            closeMoreMenu();
                            setRewindReq({
                              mode: "delete",
                              sessionId: currentSessionId,
                              sessionPath: currentSessionPath,
                              entryId: turnUserEntryId,
                              title: (turnUserText || copyText).slice(0, 60) || "Delete turn",
                            });
                          }}
                          className="dsw-composer-menu-item text-danger hover:bg-danger-bg hover:text-danger cursor-pointer"
                        >
                          <span className="dsw-composer-menu-main">
                            <span className="dsw-composer-menu-icon !bg-danger-bg !text-danger">
                              <Trash2 className="w-3.5 h-3.5" />
                            </span>
                            <span className="truncate">{t("chat.action.deleteTurn")}</span>
                          </span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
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
          <span className="inline-flex items-center gap-1.5 rounded-full border border-bd-divider bg-surface px-3 py-0.5 text-[11px] text-tx-muted tabular-nums">
            {t("goal.continueDivider", {
              round: goalCont.round,
              max: goalCont.max,
            })}
          </span>
          <div className="h-[0.5px] flex-1 bg-bd-subtle" />
        </div>
      );
    }
    if (isBackgroundJobNotice(plainText)) {
      return null;
    }

    const userGroups = groupUserMessageContent(message.content);
    const isImageOnlyUserMsg =
      userGroups.length === 1 && userGroups[0].kind === "images";
    const hasMixedMedia =
      userGroups.some((group) => group.kind === "images") &&
      userGroups.some((group) => group.kind === "text");
    const imageGroups = userGroups.filter(
      (group): group is { kind: "images"; images: UserImageItem[] } => group.kind === "images"
    );
    const renderTextGroup = (group: (typeof userGroups)[number]) => {
      if (group.kind !== "text") return null;
      const { prompt, files, sourceIndex } = group.block;
      const activeAttachment = openAttachmentKey?.startsWith(`${sourceIndex}:`)
        ? files[Number(openAttachmentKey.slice(`${sourceIndex}:`.length))]
        : undefined;
      return (
        <div key={`txt-${sourceIndex}`} className="flex flex-col gap-2">
          {prompt && <UserRichText text={prompt} />}
          {files.length > 0 && (
            <div
              className={`flex flex-col gap-1.5 ${
                prompt ? "border-t border-bd-divider pt-2" : ""
              }`}
            >
              <div className="flex flex-wrap gap-1.5">
                {files.map((af, fIdx) => {
                  const key = `${sourceIndex}:${fIdx}`;
                  return (
                    <button
                      key={fIdx}
                      type="button"
                      onClick={() =>
                        setOpenAttachmentKey((prev) => (prev === key ? null : key))
                      }
                      className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-lg border border-bd-subtle bg-surface/80 px-2 py-0.5 text-left text-[11px] font-mono text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer"
                    >
                      <Paperclip className="w-3 h-3 text-accent shrink-0" />
                      <span className="min-w-0 [overflow-wrap:anywhere]">{af.path}</span>
                      {af.note && <span className="min-w-0 text-tx-muted [overflow-wrap:anywhere]">({af.note})</span>}
                    </button>
                  );
                })}
              </div>
              {activeAttachment && activeAttachment.body && (
                <pre className="max-h-56 overflow-auto rounded-xl border border-bd-divider bg-surface/90 p-2.5 text-[11px] font-mono text-tx-secondary whitespace-pre-wrap break-words">
                  {activeAttachment.body}
                </pre>
              )}
            </div>
          )}
        </div>
      );
    };
    const imageNodes = imageGroups.map((group, gIdx) => (
      <UserImageGallery
        key={`imgs-${gIdx}-${group.images[0]?.sourceIndex ?? gIdx}`}
        images={group.images}
        previewLabel={t("composer.previewImage")}
        onPreview={(images, index) => setPreviewGallery({ images, index })}
      />
    ));
    const textNodes = userGroups.map((group) => renderTextGroup(group));

    return (
      <div className="group mt-4 mb-1 flex flex-col items-end">
        {label && (
          <span className="mb-1 inline-flex items-center gap-1 rounded-full bg-accent-subtle px-2 py-0.5 text-[11px] text-accent">
            <Bookmark className="w-2.5 h-2.5" />
            {label}
          </span>
        )}
        {inlineEditing ? (
          <div className="dsh-claude-message-editor w-full max-w-[85%] rounded-[14px] border border-accent/65 bg-composer p-3 dsw-shadow-composer">
            <textarea
              autoFocus
              rows={Math.min(10, Math.max(2, inlineDraft.split("\n").length))}
              value={inlineDraft}
              onChange={(e) => setInlineDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setInlineEditing(false);
                } else if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if (!inlineDraft.trim() || !currentSessionId) return;
                  setInlineEditing(false);
                  setRewindReq({
                    mode: "edit",
                    sessionId: currentSessionId,
                    sessionPath: currentSessionPath,
                    entryId: entry.id,
                    title: inlineDraft.trim().slice(0, 60),
                    draftText: inlineDraft.trim(),
                    draftImages: userImagesForDraft,
                  });
                }
              }}
              className="w-full resize-y bg-transparent text-[length:var(--dsw-font-size-base)] leading-[calc(var(--dsw-font-size-base)+8px)] text-tx-primary outline-none"
            />
            <div className="mt-2 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setInlineEditing(false)}
                className="h-7 rounded-lg border border-bd-strong px-2.5 text-[11.5px] text-tx-secondary hover:bg-hover cursor-pointer"
              >
                {t("chat.action.cancelEdit")}
              </button>
              <button
                type="button"
                disabled={!inlineDraft.trim()}
                onClick={() => {
                  if (!inlineDraft.trim() || !currentSessionId) return;
                  setInlineEditing(false);
                  setRewindReq({
                    mode: "edit",
                    sessionId: currentSessionId,
                    sessionPath: currentSessionPath,
                    entryId: entry.id,
                    title: inlineDraft.trim().slice(0, 60),
                    draftText: inlineDraft.trim(),
                    draftImages: userImagesForDraft,
                  });
                }}
                className="h-7 rounded-lg bg-brand px-3 text-[11.5px] font-medium text-brand-fg hover:opacity-90 disabled:opacity-40 cursor-pointer"
              >
                {t("chat.action.saveEdit")}
              </button>
            </div>
          </div>
        ) : (
          <FoldableUserBubble
            revealMatch={revealMatch}
            isImageOnly={isImageOnlyUserMsg}
            pendingFlight={entry.id.startsWith("pending-")}
            media={hasMixedMedia ? imageNodes : undefined}
          >
            {hasMixedMedia ? textNodes : [...imageNodes, ...textNodes]}
          </FoldableUserBubble>
        )}
        <div className="mt-0.5">{ActionBar}</div>
        <ImagePreviewModal
          gallery={
            previewGallery
              ? {
                  items: previewGallery.images,
                  index: previewGallery.index,
                  onIndexChange: (index) =>
                    setPreviewGallery((prev) => (prev ? { ...prev, index } : prev)),
                }
              : null
          }
          onClose={() => setPreviewGallery(null)}
        />
        <RewindConfirmModal request={rewindReq} onClose={() => setRewindReq(null)} />
        <RevisionHistoryModal
          open={revisionsOpen}
          sessionPath={currentSessionPath}
          onClose={() => setRevisionsOpen(false)}
        />
      </div>
    );
  }

  // Group consecutive ToolCall parts into one DSH ToolCallGroup
  const renderedParts = (() => {
    const nodes: React.ReactNode[] = [];
    let toolBuf: ToolCardProps[] = [];
    let tailSegmentIdx = -1;
    if (awaitingFollowup && !compactProcess && processPlan) {
      let sawTrailingText = false;
      for (let i = message.content.length - 1; i >= 0; i -= 1) {
        const part = message.content[i];
        if (part.type === "text" && part.text.trim()) {
          sawTrailingText = true;
          break;
        }
        const planned = processPlan.get(i);
        if (planned) {
          if (!sawTrailingText) tailSegmentIdx = i;
          break;
        }
      }
    }

    // Key by the first call id: the old index-based suffix changed whenever a
    // later text part arrived, remounting the group and losing expand state.
    const flush = (isEnd = false) => {
      if (toolBuf.length === 0) return;
      nodes.push(
        <ToolCallGroup
          key={`grp-${toolBuf[0].toolCallId}`}
          calls={toolBuf}
          awaitingFollowup={awaitingFollowup && isEnd}
        />
      );
      toolBuf = [];
    };

    message.content.forEach((part, idx) => {
      const planned = compactProcess ? undefined : processPlan?.get(idx);
      if (planned !== undefined) {
        // Part belongs to a merged segment: render the row at its first part only.
        flush(false);
        if (planned) {
          const isTrailingMergedSegment =
            trailingProcessSegmentKey !== null
              ? planned.key === trailingProcessSegmentKey
              : idx === tailSegmentIdx;
          // A multi-entry ProcessSegment mounts on refs[0].entryId while latestAssistantId points
          // to the absorbed trailing entry; match any ref inside the segment so awaiting spinner stays visible.
          const segmentHostsLatest =
            isLatestAssistant ||
            (latestAssistantId !== undefined &&
              planned.refs.some((r) => r.entryId === latestAssistantId));
          nodes.push(
            <ProcessSegmentRow
              key={planned.key}
              segment={planned}
              toolResultMap={toolResultMap}
              latestAssistantId={latestAssistantId}
              runActiveOverride={runActiveOverride}
              awaitingFollowup={canAwaitFollowupStream && segmentHostsLatest && isTrailingMergedSegment}
              liveThinkingActive={liveThinkingActive && isTrailingMergedSegment}
              liveThinkingStartedAt={isTrailingMergedSegment ? liveThinkingStartedAt : undefined}
            />
          );
        }
        return;
      }
      if (part.type === "toolCall") {
        if (compactProcess && part.name === "ask_user") {
          nodes.push(<ToolCard key={part.id} {...toolCardPropsFor(
            part, toolResultMap[part.id], undefined, false, false, t("tool.interrupted")
          )} />);
          return;
        }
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
        flush(false);
        if (part.type === "thinking") {
          if (!hideThinking && part.thinking.trim()) {
            nodes.push(
              <ThinkingBlock
                key={`th-${idx}`}
                thinkingKey={`${entry.id}-${idx}`}
                thinking={part.thinking}
                durationMs={thinkingDurations?.[idx]}
              />
            );
          }
        } else if (part.type === "text" && part.text.trim()) {
          nodes.push(<MarkdownRenderer key={`tx-${idx}`} content={part.text} enableLocalFileMenu />);
        }
      }
    });
    flush(true);
    return nodes;
  })();

  const isAborted = message.stopReason === "aborted";
  const showAbortedBadge = isAborted && !suppressAbortedNote;
  const hasProse = message.content.some((part) => part.type === "text" && part.text.trim().length > 0);

  if (
    message.role === "assistant" &&
    renderedParts.length === 0 &&
    !showAbortedBadge &&
    !label &&
    !turnUsage
  ) {
    return null;
  }

  if (
    isAborted &&
    suppressAbortedNote &&
    renderedParts.length === 0 &&
    !label
  ) {
    return null;
  }

  return (
    <div
      className={`group flex flex-col gap-1.5 ${
        isLatestAssistant ? "mt-2 mb-1" : "mt-1.5 mb-0.5"
      }`}
    >
      {label && (
        <span className="pragent-bookmark-pill self-start inline-flex items-center gap-1 rounded-full bg-accent-subtle px-2 py-0.5 text-[11px] text-accent">
          <Bookmark className="w-2.5 h-2.5" />
          {label}
        </span>
      )}

      {/* Local boundary: one bad ToolCard/Markdown subtree must not take down the whole app. */}
      <ErrorBoundary compact>{renderedParts}</ErrorBoundary>

      {showAbortedBadge && (
        <div className="inline-flex items-center gap-1.5 self-start rounded-full border border-bd-divider bg-surface/75 px-2.5 py-0.5 text-[11px] leading-4 text-tx-muted select-none">
          <span className="h-1.5 w-1.5 shrink-0 rounded-[1px] bg-tx-muted/75" />
          <span>{t("msg.aborted")}</span>
        </div>
      )}

      {!isPending && (ActionBar || turnUsage) ? (
        <div className="mt-0.5 flex min-h-[28px] items-center justify-between gap-2">
          <div>{ActionBar}</div>
          <div className="ml-auto flex items-center gap-2">
            {hasProse && !isAborted && (
              <span aria-hidden="true" className="pragent-reply-colophon select-none" />
            )}
            {turnUsage && <TurnUsageBadge usage={turnUsage} />}
            {msgClock && (
              <span className="inline-flex items-center gap-2 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity font-mono text-[11px] text-tx-muted tabular-nums select-none">
                {turnUsage && <span aria-hidden="true" className="size-[2px] rounded-full bg-tx-muted/60" />}
                <span>{msgClock}</span>
              </span>
            )}
          </div>
        </div>
      ) : null}
      <RewindConfirmModal request={rewindReq} onClose={() => setRewindReq(null)} />
      <RevisionHistoryModal
        open={revisionsOpen}
        sessionPath={currentSessionPath}
        onClose={() => setRevisionsOpen(false)}
      />
    </div>
  );
});

MessageBubble.displayName = "MessageBubble";

const UserRichText: React.FC<{ text: string }> = memo(({ text }) => {
  const segments = useMemo(() => parseUserTextSegments(text), [text]);
  return (
    <div className="whitespace-pre-wrap break-words">
      {segments.map((seg, idx) =>
        seg.type === "file" ? (
          <UserFileReferenceButton key={idx} path={seg.path} label={seg.label} />
        ) : seg.type === "link" ? (
          <a
            key={idx}
            href={seg.href}
            title={seg.href}
            rel="noreferrer"
            onClick={(e) => {
              e.preventDefault();
              openUrl(seg.href).catch(() => {});
            }}
            className="text-accent-ink underline decoration-accent-ink/45 underline-offset-2 hover:text-accent hover:decoration-accent transition-colors cursor-pointer break-all"
          >
            {seg.label}
          </a>
        ) : seg.type === "code" ? (
          <code key={idx} className="rounded-[5px] bg-[color-mix(in_srgb,var(--ui-text-primary)_6.5%,transparent)] px-1.5 py-[1px] font-mono text-[0.9em] text-tx-primary">
            {seg.text}
          </code>
        ) : seg.text
      )}
    </div>
  );
});

UserRichText.displayName = "UserRichText";

const UserImageGallery: React.FC<{
  images: UserImageItem[];
  previewLabel: string;
  onPreview: (images: PreviewImageData[], index: number) => void;
}> = memo(({ images, previewLabel, onPreview }) => {
  const single = images.length === 1;
  const previewImages = useMemo<PreviewImageData[]>(() =>
    images.map((im) => ({ data: im.data, mimeType: im.mimeType })),
    [images]
  );
  return (
    <div
      data-user-image-gallery
      className={single ? "flex flex-col items-start" : "flex flex-wrap gap-2"}
    >
      {images.map((im, idx) => (
        <Tooltip key={im.sourceIndex} content={previewLabel}>
          <button
            type="button"
            onClick={(event) => openSharedImage(event.currentTarget, () => onPreview(previewImages, idx))}
            onContextMenu={copyImageOnContextMenu}
            aria-label={previewLabel}
            className="group/img relative block w-fit max-w-full overflow-hidden rounded-xl border border-bd-subtle bg-surface/50 dsw-shadow-card cursor-zoom-in transition-[border-color,box-shadow] hover:border-accent/60"
          >
            <img
              src={toImageDataUrl(im)}
              alt="attachment"
              className={
                single
                  ? "block max-h-64 max-w-[min(100%,340px)] object-contain transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover/img:scale-[1.015]"
                  : "block h-24 w-24 sm:h-28 sm:w-28 object-cover transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover/img:scale-[1.03]"
              }
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute bottom-1.5 right-1.5 grid h-6 w-6 place-items-center rounded-full border border-white/15 bg-black/50 text-white backdrop-blur-md opacity-0 transition-opacity group-hover/img:opacity-100"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </span>
          </button>
        </Tooltip>
      ))}
    </div>
  );
});

UserImageGallery.displayName = "UserImageGallery";

function parseGoalContinuation(raw: string): { round: string; max: string } | null {
  const m = /<goal_continue\s+round="([^"]+)"\s+max="([^"]+)"/.exec(raw);
  if (!m) return null;
  return { round: m[1], max: m[2] };
}
