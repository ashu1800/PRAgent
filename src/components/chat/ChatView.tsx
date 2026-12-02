import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  FolderOpen,
  FolderClosed,
  ChevronDown,
  AlertTriangle,
  RefreshCw,
  RotateCcw,
  Compass,
  SlidersHorizontal,
  Keyboard,
  Search,
  Upload,
  Loader2,
} from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import { appendFilesToComposer } from "@/lib/imageAttachments";
import { appToast } from "@/lib/toast";
import { isInternalContinuationPrompt } from "@/lib/agentHelpers";
import { groupEntriesIntoTurns, isUserTurnBoundary, windowTurnGroups } from "@/lib/chatTurns";
import { wheelTargetsNestedScroller } from "@/lib/scroll";
import {
  adjustBottomSpacerForAutoCollapse,
  bottomScrollTop,
  planScrollCorrection,
  trimBottomSpacerOnIdleScroll,
  type ScrollSnapshot,
} from "@/lib/scrollAnchor";
import {
  nextSlideFrom,
  resolveSlideGrowthPx,
  shouldSlide,
  slideDurationMs,
  slideOffsetAt,
  smoothGrowthGapMs,
} from "@/lib/streamSlide";
import { isCollapseBusy, isUserLayoutIntent } from "@/lib/layoutIntent";
import { isMotionReduced } from "@/lib/motion";
import { useShallow } from "zustand/react/shallow";
import { taskReminderKey } from "@/lib/taskReminders";
import {
  countMergedStreamProcessPrefix,
  hasTrailingProcessToolCall,
} from "@/lib/processSegments";
import type { PairedToolResult } from "./MessageBubble";
import { TaskTurn, type TurnUsage } from "./TaskTurn";
import { ThinkingBlock } from "./ThinkingBlock";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { ToolCallGroup } from "@/components/tools/ToolCallGroup";
import { Composer } from "./Composer";
import { QueueBanner } from "./QueueBanner";
import { TurnNavigator } from "./TurnNavigator";
import { PlanReviewCard } from "./PlanReviewCard";
import { ToolApprovalCard } from "./ToolApprovalCard";
import { UserQuestionCard } from "./UserQuestionCard";
import { GoalBanner } from "./GoalBanner";
import { TaskDock } from "@/components/timeline/TaskDock";
import { Tooltip } from "@/components/ui/Tooltip";
import { BrandLogo } from "@/components/ui/BrandLogo";
import type { ToolCardProps } from "@/components/tools/ToolCard";

// Keep the initial mount bounded for very long sessions; older entries are one click away.
const MAX_RENDERED_ENTRIES = 300;

interface ChatViewProps {
  isHeroPhase: boolean;
}

const EMPTY_STREAM_PARTS: readonly ({ type: string; thinking?: string; text?: string; id?: string; name?: string; arguments?: Record<string, unknown> } | undefined)[] = [];

function findActiveThinkingIndex(
  parts: readonly ({ type: string; thinking?: string; text?: string } | null | undefined)[] | undefined
): number {
  if (!parts) return -1;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const p = parts[i];
    if (!p) continue;
    if (p.type === "thinking") {
      if (p.thinking?.trim()) return i;
      continue;
    }
    if (p.type === "text") {
      if (p.text && p.text.length > 0) return -1;
      continue;
    }
    return -1;
  }
  return -1;
}

// Isolated so a per-frame smoothed-text update re-renders only this leaf, not StreamingTurnSection.
const StreamText = memo<{ text: string; idx: number }>(({ text, idx }) => (
  <div data-stream-answer={idx}>
    <MarkdownRenderer key={`st-tx-${idx}`} content={text} streaming />
  </div>
));
StreamText.displayName = "StreamText";

const StreamingWaitElapsed: React.FC<{ startedAt: number }> = memo(({ startedAt }) => {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  const sec = Math.max(0, (nowMs - startedAt) / 1000);
  const formatted =
    sec < 60
      ? `${sec.toFixed(1)}s`
      : `${Math.floor(sec / 60)}m${String(Math.floor(sec % 60)).padStart(2, "0")}s`;
  return <span className="font-mono text-[11px] text-tx-muted tabular-nums">{formatted}</span>;
});
StreamingWaitElapsed.displayName = "StreamingWaitElapsed";

const StreamingTurnSection: React.FC<{
  hideThinking: boolean;
  skipPartsCount?: number;
  suppressTrailingWait?: boolean;
}> = memo(
  ({ hideThinking, skipPartsCount = 0, suppressTrailingWait = false }) => {
    const { t } = useI18n();
    const parts = useSessionStore(useShallow((s) => s.streaming?.parts ?? EMPTY_STREAM_PARTS));
    const thinkingStartedAt = useSessionStore((s) => s.streaming?.thinkingStartedAt);
    const thinkingDurationMs = useSessionStore((s) => s.streaming?.thinkingDurationMs);
    const liveTools = useSessionStore((s) => s.liveTools);
    const waitingForModel = useSessionStore((s) => s.waitingForModel);
    const runStartedAt = useSessionStore((s) => s.runStartedAt);
    const showInitialWaitRow = useSessionStore((s) => {
      if (suppressTrailingWait) return false;
      if (!(s.isRunning && s.runningSessionId === s.current?.sessionId)) return false;
      if (
        s.isCompacting ||
        Boolean(s.retryInfo) ||
        Boolean(s.liveInlineBash) ||
        Boolean(s.pendingToolApproval) ||
        Boolean(s.pendingPlanReview) ||
        Boolean(s.pendingUserQuestion)
      ) {
        return false;
      }
      const entries = s.current?.linearEntries;
      if (entries && entries.length > 0) {
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const e = entries[i];
          if (!e) continue;
          if (e.kind === "message" && e.message.role === "toolResult") continue;
          if (e.kind === "message" && e.message.role === "assistant") {
            if (e.message.content.some((p) => p.type === "toolCall")) return false;
            break;
          }
          break;
        }
      }
      return true;
    });
    const activeThinkingIdx = findActiveThinkingIndex(parts);

    const out: React.ReactNode[] = [];
    let toolBuf: ToolCardProps[] = [];

    const flushTools = (isTail = false) => {
      if (toolBuf.length === 0) return;
      const hasRunning = toolBuf.some(
        (c) => c.status === "running" || c.status === "streamingArgs"
      );
      out.push(
        <ToolCallGroup
          key={`st-grp-${toolBuf[0].toolCallId}`}
          calls={toolBuf}
          awaitingFollowup={isTail && waitingForModel && !hasRunning}
        />
      );
      toolBuf = [];
    };

    parts.forEach((part, idx) => {
      if (idx < skipPartsCount || !part) return;
      if (part.type === "thinking") {
        if (hideThinking || !part.thinking?.trim()) {
          return;
        }
        flushTools(false);
        // The live block renders in place, at the position it was produced in the turn, so it
        // scrolls with the conversation instead of being pinned above the composer.
        const isLive = idx === activeThinkingIdx;
        out.push(
          <ThinkingBlock
            key={`st-th-${idx}`}
            thinking={part.thinking}
            startedAt={isLive ? thinkingStartedAt?.[idx] : undefined}
            durationMs={thinkingDurationMs?.[idx]}
            isStreaming={isLive}
          />
        );
        return;
      }
      if (part.type === "toolCall" && part.id && part.name) {
        const lt = liveTools[part.id];
        toolBuf.push({
          toolCallId: part.id,
          toolName: part.name,
          argumentsObj: lt?.arguments || part.arguments || {},
          status: lt?.status || "streamingArgs",
          startedAt: lt?.startedAt,
          durationMs: lt?.durationMs,
          liveOutput: lt?.output,
          resultContent: lt?.resultContent,
          details: lt?.details,
        });
      } else if (part.type === "text" && part.text) {
        flushTools(false);
        out.push(<StreamText key={`st-tx-${idx}`} text={part.text} idx={idx} />);
      }
    });
    flushTools(true);

    // Merged waiting operation row: lives directly inside the streaming turn slot so
    // initial/between-step waiting never mounts/unmounts a separate jumping bar below.
    if (out.length === 0 && showInitialWaitRow) {
      out.push(
        <div
          key="st-wait"
          data-streaming-wait-row="true"
          className="my-0.5 flex min-h-[24px] items-center gap-1.5 py-0.5 text-[13px] leading-[24px] text-tx-primary"
        >
          <Loader2 className="w-3.5 h-3.5 animate-spin text-accent shrink-0" />
          <span>{t("session.status.waitingModel")}</span>
          {runStartedAt !== null && <StreamingWaitElapsed startedAt={runStartedAt} />}
        </div>
      );
    }

    // Sticking to the bottom is handled once, by ChatView's ResizeObserver.
    if (out.length === 0) return null;

    return (
      <div data-stream-turn="true" className="my-4 flex min-w-0 flex-col gap-1.5">
        {out}
      </div>
    );
  }
);

StreamingTurnSection.displayName = "StreamingTurnSection";

const ANCHOR_HORIZON_PX = 180;

/**
 * Finds the best visible reading anchor inside a turn or streaming section.
 * Prefers the deepest non-collapsing block near the upper reading zone
 * (`<= 180px` below `containerTop`) so automatic collapses above or near the
 * top edge compensate `scrollTop` instead of moving the answer text below.
 */
function findVisibleBlock(root: HTMLElement, containerTop: number): HTMLElement | null {
  let lastWithinHorizon: HTMLElement | null = null;
  let firstVisible: HTMLElement | null = null;
  for (const child of Array.from(root.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (child.classList.contains("dsh-collapse")) continue;
    const rect = child.getBoundingClientRect();
    if (rect.height < 1 || rect.bottom <= containerTop + 1) continue;
    if (!firstVisible) firstVisible = child;
    if (rect.top - containerTop <= ANCHOR_HORIZON_PX) {
      lastWithinHorizon = child;
    }
  }
  const chosen = lastWithinHorizon ?? firstVisible;
  if (!chosen) return null;
  if (chosen.getBoundingClientRect().top < containerTop - 1) {
    return findVisibleBlock(chosen, containerTop) ?? chosen;
  }
  return chosen;
}

function pickReadingAnchor(content: HTMLElement | null, containerTop: number): HTMLElement | null {
  if (!content) return null;
  const sections = content.querySelectorAll<HTMLElement>("[data-turn-id], [data-stream-turn]");
  let chosenSection: HTMLElement | null = null;
  let firstVisibleSection: HTMLElement | null = null;
  for (const section of sections) {
    const rect = section.getBoundingClientRect();
    if (rect.height < 1 || rect.bottom <= containerTop + 1) continue;
    if (!firstVisibleSection) firstVisibleSection = section;
    if (rect.top - containerTop <= ANCHOR_HORIZON_PX) {
      chosenSection = section;
    }
  }
  const targetSection = chosenSection ?? firstVisibleSection;
  return targetSection ? findVisibleBlock(targetSection, containerTop) ?? targetSection : null;
}

const UPWARD_SCROLL_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);

export const ChatView: React.FC<ChatViewProps> = ({ isHeroPhase }) => {
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const searchTarget = useAppStore((s) => s.sessionSearchTarget);
  const linearEntries = useSessionStore((s) => s.current?.linearEntries);
  const loadWarnings = useSessionStore((s) => s.current?.loadWarnings);
  const hasUnknownToolOutcomes = useSessionStore((s) => s.current?.hasUnknownToolOutcomes);
  const worktreeUnavailable = useSessionStore((s) => Boolean(s.current?.worktreeUnavailable));
  const worktreeBranch = useSessionStore((s) => s.current?.worktree?.branch);
  const createNewSession = useSessionStore((s) => s.createNewSession);
  const sessionCwd = useSessionStore((s) => s.current?.cwd);
  const isRunningInSession = useSessionStore((s) =>
    Boolean(s.isRunning && s.runningSessionId === s.current?.sessionId)
  );
  const projectCwd = useWorkspaceStore((s) => s.projectCwd);
  const recentCwds = useAppStore((s) => s.recentCwds);
  const hideThinking = useConfigStore(
    (s) => s.bundle?.effectiveSettings.hideThinkingBlock ?? false
  );
  const answerAnchorEnabled = useConfigStore(
    (s) => s.bundle?.effectiveSettings.answerAnchor ?? false
  );
  // The answer row the reader may be carried to: the newest part is prose and the
  // part before it is not, so this fires once per answer row and goes back to -1
  // as soon as a thinking or tool part starts streaming.
  const streamAnswerPart = useSessionStore((s) => {
    const parts = s.streaming?.parts;
    if (!parts || parts.length === 0) return -1;
    const last = parts.length - 1;
    const part = parts[last];
    if (!part || part.type !== "text" || !part.text?.trim()) return -1;
    const before = last > 0 ? parts[last - 1] : undefined;
    if (before && before.type === "text") return -1;
    return last;
  });
  const streamingEntryId = useSessionStore((s) => s.streaming?.entryId ?? null);
  const { t } = useI18n();

  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const spacerRef = useRef<HTMLDivElement>(null);
  const bottomSpacerPxRef = useRef(0);
  const lastContentHeightRef = useRef<number | null>(null);
  const recentAutoRunUntilRef = useRef(0);
  const prevTurnCountForSpacerRef = useRef<number | null>(null);
  // The sticky footer sits inside the scroller, so its growth (streaming thinking, queue
  // banner, multi-line drafts) also pushes the bottom down and must re-pin like content does.
  const footerRef = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number | null>(null);
  const jumpRafRef = useRef<number | null>(null);
  const wsMenuRef = useRef<HTMLDivElement>(null);
  const [autoStick, setAutoStick] = useState(true);
  const autoStickRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const lastFloorRef = useRef(0);
  // Layout metrics before the current DOM mutation, used to keep the viewport stable.
  const scrollSnapshotRef = useRef<ScrollSnapshot | null>(null);
  // Top-most visible block: the pixel anchor that must not move while the user reads history.
  const scrollAnchorRef = useRef<HTMLElement | null>(null);
  // Set while the smooth "back to bottom" animation owns the scroll position.
  const smoothToBottomRef = useRef(false);
  const suppressAutoStickUntilRef = useRef(0);
  // Streaming glide: the content is pushed back down by each pinned growth and
  // drawn back to rest on the compositor via WAAPI, so the text walks instead of jumping.
  const slideAnimRef = useRef<{
    anim: Animation;
    from: number;
    duration: number;
  } | null>(null);
  const lastGrowthAtRef = useRef<number | null>(null);
  const smoothedGapRef = useRef<number | null>(null);
  // Answer-start hold: the answer's first line keeps this screen position while
  // the rest of the answer grows below it.
  const answerHoldRef = useRef<HTMLElement | null>(null);
  const anchoredAnswerKeyRef = useRef<string | null>(null);
  // The scroll position this code wrote last, so programmatic writes are never
  // mistaken for reader scroll-up gestures.
  const writtenScrollTopRef = useRef<number | null>(null);
  const [wsMenuOpen, setWsMenuOpen] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const dragDepthRef = useRef(0);
  useEffect(() => {
    if (!isDragOver) return;
    const clearDrag = () => {
      dragDepthRef.current = 0;
      setIsDragOver(false);
    };
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("drop", clearDrag);
    return () => {
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("drop", clearDrag);
    };
  }, [isDragOver]);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [showAllEntries, setShowAllEntries] = useState(false);
  // Set by a deliberate scroll-up; cleared only once the user is back at the bottom.
  const userScrolledUpRef = useRef(false);
  // Turn to scroll to once the "show earlier" expansion has rendered.
  const pendingJumpRef = useRef<string | null>(null);

  const stopSlide = useCallback(() => {
    const slide = slideAnimRef.current;
    if (!slide) return;
    slideAnimRef.current = null;
    slide.anim.cancel();
  }, []);

  const resetBottomSpacer = useCallback(() => {
    bottomSpacerPxRef.current = 0;
    if (spacerRef.current) {
      spacerRef.current.style.height = "0px";
    }
  }, []);

  useEffect(() => {
    autoStickRef.current = true;
    const el = scrollRef.current;
    lastScrollTopRef.current = el?.scrollTop ?? 0;
    lastFloorRef.current = el ? Math.max(0, el.scrollHeight - el.clientHeight) : 0;
    // A previous session's metrics would misfire on the next layout pass.
    scrollSnapshotRef.current = null;
    scrollAnchorRef.current = null;
    writtenScrollTopRef.current = null;
    suppressAutoStickUntilRef.current = 0;
    answerHoldRef.current = null;
    anchoredAnswerKeyRef.current = null;
    lastGrowthAtRef.current = null;
    smoothedGapRef.current = null;
    lastContentHeightRef.current = null;
    recentAutoRunUntilRef.current = 0;
    prevTurnCountForSpacerRef.current = null;
    resetBottomSpacer();
    stopSlide();
    if (jumpRafRef.current !== null) {
      cancelAnimationFrame(jumpRafRef.current);
      jumpRafRef.current = null;
    }
    setAutoStick(true);
    setActiveTurnId(null);
    setWsMenuOpen(false);
    setShowAllEntries(false);
    userScrolledUpRef.current = false;
    pendingJumpRef.current = null;
  }, [sessionId, isHeroPhase, stopSlide, resetBottomSpacer]);

  useLayoutEffect(() => {
    if (isRunningInSession) {
      recentAutoRunUntilRef.current = performance.now() + 700;
      return;
    }
    recentAutoRunUntilRef.current = performance.now() + 700;
    stopSlide();
    lastGrowthAtRef.current = null;
    smoothedGapRef.current = null;
    answerHoldRef.current = null;
    anchoredAnswerKeyRef.current = null;
  }, [isRunningInSession, stopSlide]);

  useEffect(() => {
    if (!wsMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wsMenuRef.current && !wsMenuRef.current.contains(e.target as Node)) {
        setWsMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setWsMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [wsMenuOpen]);

  const toolResultMap = useMemo(() => {
    const map: Record<string, PairedToolResult> = {};
    for (const entry of linearEntries ?? []) {
      if (entry.kind === "message" && entry.message.role === "toolResult") {
        map[entry.message.toolCallId] = {
          isError: entry.message.isError,
          content: entry.message.content,
          details: entry.message.details,
        };
      }
    }
    return map;
  }, [linearEntries]);

  const { entries, lastAssistantIdx, turnUsageByEntryId } = useMemo(() => {
    const list = linearEntries || [];
    let lastIdx = -1;
    const usageMap: Record<string, TurnUsage> = {};

    let turnAssistantId: string | null = null;
    let turnModel = "";
    let turnIn = 0;
    let turnCacheRead = 0;
    let turnOut = 0;
    let turnHasUsage = false;

    const flushTurn = () => {
      if (turnAssistantId && turnHasUsage) {
        usageMap[turnAssistantId] = {
          model: turnModel,
          input: turnIn,
          cacheRead: turnCacheRead,
          output: turnOut,
        };
      }
      turnAssistantId = null;
      turnModel = "";
      turnIn = 0;
      turnCacheRead = 0;
      turnOut = 0;
      turnHasUsage = false;
    };

    for (let i = 0; i < list.length; i += 1) {
      const e = list[i];
      if (e.kind !== "message") continue;
      if (e.message.role === "user") {
        const textJoined = e.message.content
          .filter((p): p is { type: "text"; text: string } => p.type === "text")
          .map((p) => p.text)
          .join("\n");
        if (!isInternalContinuationPrompt(textJoined)) {
          flushTurn();
        }
      } else if (e.message.role === "assistant") {
        lastIdx = i;
        turnAssistantId = e.id;
        if (e.message.model) turnModel = e.message.model;
        if (e.message.usage) {
          turnHasUsage = true;
          turnIn += e.message.usage.input;
          turnCacheRead += e.message.usage.cacheRead;
          turnOut += e.message.usage.output;
        }
      }
    }

    if (!isRunningInSession) {
      flushTurn();
    }

    return { entries: list, lastAssistantIdx: lastIdx, turnUsageByEntryId: usageMap };
  }, [linearEntries, isRunningInSession]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
      }
      if (jumpRafRef.current !== null) {
        cancelAnimationFrame(jumpRafRef.current);
      }
    };
  }, []);

  const latestAssistantId = entries[lastAssistantIdx]?.id;
  const latestUserTurnId = useMemo(() => {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (!isUserTurnBoundary(entry)) continue;
      return entry.id;
    }
    return null;
  }, [entries]);
  // Window by whole turns (never cut a turn in half, keep turn keys stable) and
  // memoize so scroll-driven re-renders don't regroup every entry.
  // ponytail: a single turn larger than the cap still renders whole; split it if that shows up.
  const allTurnGroups = useMemo(() => groupEntriesIntoTurns(entries), [entries]);
  const { visible: visibleTurnGroups, hiddenEntryCount } = useMemo(
    () =>
      showAllEntries
        ? { visible: allTurnGroups, hiddenEntryCount: 0 }
        : windowTurnGroups(allTurnGroups, MAX_RENDERED_ENTRIES),
    [allTurnGroups, showAllEntries]
  );
  const groupToolCalls = useAppStore((s) => s.groupToolCalls);
  const lastTurnEntries =
    groupToolCalls && isRunningInSession && visibleTurnGroups.length > 0
      ? visibleTurnGroups[visibleTurnGroups.length - 1].entries
      : undefined;
  const mergedLiveProcessParts = useSessionStore(
    useShallow((s) => {
      if (!lastTurnEntries || !s.streaming?.parts?.length) {
        return EMPTY_STREAM_PARTS;
      }
      const streamParts = s.streaming.parts;
      const activeIdx = findActiveThinkingIndex(streamParts);
      const count = countMergedStreamProcessPrefix(
        lastTurnEntries,
        streamParts,
        !hideThinking,
        activeIdx
      );
      return count > 0 ? streamParts.slice(0, count) : EMPTY_STREAM_PARTS;
    })
  );

  const releaseAutoStick = useCallback(() => {
    autoStickRef.current = false;
    userScrolledUpRef.current = true;
    answerHoldRef.current = null;
    stopSlide();
    setAutoStick(false);
  }, [stopSlide]);

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (el.scrollHeight <= el.clientHeight) return;
    // A wheel tick that a nested scroller can consume (streaming thinking area, code blocks,
    // tool output) scrolls that element only: overscroll containment keeps the chat still.
    // Releasing auto-stick here would leave the chat parked while new content keeps growing
    // underneath the composer, so only a tick aimed at the conversation itself counts.
    if (wheelTargetsNestedScroller(e.target, el, e.deltaY)) return;
    if (e.deltaY > 0) {
      reclaimIdleBottomSpacer(el, true);
      return;
    }
    // Only a real scroll-up counts; on short (non-scrollable) chats a wheel
    // tick must not drop auto-stick and flash the "jump to bottom" button.
    if (e.deltaY >= 0) return;
    // The wheel interrupts the smooth "back to bottom" animation.
    smoothToBottomRef.current = false;
    releaseAutoStick();
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (el.scrollHeight <= el.clientHeight) return;
    const rect = el.getBoundingClientRect();
    const onScrollbar = e.clientX >= rect.left + el.clientWidth;
    if (!onScrollbar && e.button !== 1) return;
    // Grabbing the scrollbar or middle-click autoscrolling ends the glide immediately
    // so content never slides beneath the pointer (D95).
    smoothToBottomRef.current = false;
    stopSlide();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const target = e.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
    ) {
      return;
    }
    const upward = UPWARD_SCROLL_KEYS.has(e.key) || (e.key === " " && e.shiftKey);
    if (!upward) return;
    const el = e.currentTarget;
    if (el.scrollHeight <= el.clientHeight) return;
    smoothToBottomRef.current = false;
    releaseAutoStick();
  };

  /** Current offset of the running WAAPI compositor glide, without reading computed styles. */
  const currentSlideOffset = useCallback((): number => {
    const slide = slideAnimRef.current;
    if (!slide) return 0;
    const startTime = slide.anim.startTime;
    if (startTime === null || startTime === undefined) return slide.from;
    const timelineNow =
      typeof document !== "undefined" && document.timeline?.currentTime != null
        ? Number(document.timeline.currentTime)
        : performance.now();
    const elapsed = timelineNow - Number(startTime);
    if (elapsed >= slide.duration) return 0;
    return slideOffsetAt(slide.from, elapsed, slide.duration);
  }, []);

  /**
   * Draw this commit's growth as a compositor glide (borrowed from `dsh-claude-style` D95):
   * `scrollTop` stays pinned at the end, and the column is translated down by the
   * actual scroll jump and glided back to rest on the GPU compositor.
   */
  const startSlide = useCallback(
    (movedPx: number) => {
      const content = contentRef.current;
      if (!content || typeof content.animate !== "function") return;
      const carried = currentSlideOffset();
      stopSlide();
      const now = performance.now();
      const rawGap = lastGrowthAtRef.current === null ? null : now - lastGrowthAtRef.current;
      lastGrowthAtRef.current = now;
      smoothedGapRef.current = smoothGrowthGapMs(smoothedGapRef.current, rawGap);
      const duration = slideDurationMs(smoothedGapRef.current);
      const from = nextSlideFrom(carried, movedPx);
      if (from <= 0.5) return;
      const anim = content.animate(
        [
          { transform: `translateY(${from.toFixed(2)}px)` },
          { transform: "translateY(0px)" },
        ],
        {
          duration,
          // Equivalent to cubic ease-out `1 - (1 - t)^3` used by `slideOffsetAt`.
          easing: "cubic-bezier(0.215, 0.61, 0.355, 1)",
        }
      );
      const state = { anim, from, duration };
      anim.onfinish = () => {
        if (slideAnimRef.current === state) slideAnimRef.current = null;
      };
      slideAnimRef.current = state;
    },
    [currentSlideOffset, stopSlide]
  );

  /**
   * Current layout metrics, including the on-screen offset of the reading anchor.
   *
   * The anchor's rect includes the glide's transform, so the offset is taken off
   * again: every measurement here is a layout position, never a painted one.
   */
  const captureScrollSnapshot = useCallback((): ScrollSnapshot | null => {
    const el = scrollRef.current;
    if (!el) return null;
    if (autoStickRef.current) {
      return {
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        anchorTop: null,
      };
    }
    if (!scrollAnchorRef.current || !el.contains(scrollAnchorRef.current)) {
      scrollAnchorRef.current = pickReadingAnchor(contentRef.current, el.getBoundingClientRect().top);
    }
    const anchor = scrollAnchorRef.current;
    const slideOffset = currentSlideOffset();
    let anchorTop: number | null = null;
    if (anchor && el.contains(anchor)) {
      anchorTop =
        anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - slideOffset;
    }
    return {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      anchorTop,
    };
  }, [currentSlideOffset]);

  const reclaimIdleBottomSpacer = useCallback(
    (el: HTMLDivElement, movedDown: boolean): boolean => {
      if (
        isRunningInSession ||
        isCollapseBusy() ||
        performance.now() < recentAutoRunUntilRef.current ||
        bottomSpacerPxRef.current <= 0 ||
        !contentRef.current
      ) {
        return false;
      }
      const contentHeight = contentRef.current.getBoundingClientRect().height;
      const trimmed = trimBottomSpacerOnIdleScroll({
        currentSpacerPx: bottomSpacerPxRef.current,
        contentHeight,
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
        movedDown,
      });
      if (trimmed.nextSpacerPx === bottomSpacerPxRef.current) {
        return false;
      }
      bottomSpacerPxRef.current = trimmed.nextSpacerPx;
      if (spacerRef.current) {
        spacerRef.current.style.height = `${trimmed.nextSpacerPx}px`;
      }
      if (trimmed.nextScrollTop !== null && Math.abs(el.scrollTop - trimmed.nextScrollTop) >= 1) {
        el.scrollTop = trimmed.nextScrollTop;
        writtenScrollTopRef.current = trimmed.nextScrollTop;
      }
      scrollSnapshotRef.current = captureScrollSnapshot();
      return trimmed.nextScrollTop !== null;
    },
    [captureScrollSnapshot, isRunningInSession]
  );

  /**
   * Reconciles the scroll position with the layout the DOM just produced.
   *
   * Must run *after* React's mutation and *before* paint (useLayoutEffect) so the
   * correction lands in the same frame: following the stream pins to the bottom,
   * the answer-start hold keeps the answer's first line where the reader found it,
   * and reading history keeps the anchor pixel-stable when blocks above collapse.
   */
  const reconcileScroll = useCallback(
    (mode: "auto" | "bottom" = "auto") => {
      const el = scrollRef.current;
      if (!el) return;
      const contentHeight = contentRef.current
        ? contentRef.current.getBoundingClientRect().height
        : 0;
      const syncContentHeight = () => {
        if (contentRef.current) {
          lastContentHeightRef.current = contentHeight;
        }
      };

      if (smoothToBottomRef.current) {
        const pending = captureScrollSnapshot();
        if (pending) scrollSnapshotRef.current = pending;
        syncContentHeight();
        return;
      }
      // A deliberate jump (smooth scroll / turn anchor) owns the position; do not fight it.
      if (performance.now() < suppressAutoStickUntilRef.current) {
        const pending = captureScrollSnapshot();
        if (pending) scrollSnapshotRef.current = pending;
        syncContentHeight();
        return;
      }
      const next = captureScrollSnapshot();
      if (!next) return;
      // An explicit expand/fold owns the layout: the clicked row stays, the content
      // opens underneath it. Only automatic collapses are compensated.
      if (mode === "auto" && isUserLayoutIntent()) {
        scrollSnapshotRef.current = next;
        lastScrollTopRef.current = el.scrollTop;
        lastFloorRef.current = Math.max(0, next.scrollHeight - next.clientHeight);
        syncContentHeight();
        return;
      }

      if (
        answerAnchorEnabled &&
        streamAnswerPart >= 0 &&
        streamingEntryId &&
        autoStickRef.current &&
        !userScrolledUpRef.current
      ) {
        const key = `${streamingEntryId}:${streamAnswerPart}`;
        if (anchoredAnswerKeyRef.current !== key) {
          const answerNode = contentRef.current?.querySelector<HTMLElement>(
            `[data-stream-answer="${streamAnswerPart}"]`
          );
          if (answerNode) {
            anchoredAnswerKeyRef.current = key;
            answerHoldRef.current = answerNode;
          }
        }
      }

      const settle = (scrollTop: number, anchorTop: number | null) => {
        writtenScrollTopRef.current = scrollTop;
        lastScrollTopRef.current = scrollTop;
        lastFloorRef.current = Math.max(0, next.scrollHeight - next.clientHeight);
        syncContentHeight();
        // Derived, not re-measured: a write followed by a read here would force a
        // second layout pass in the same frame.
        scrollSnapshotRef.current = {
          scrollTop,
          scrollHeight: next.scrollHeight,
          clientHeight: next.clientHeight,
          anchorTop: anchorTop === null ? null : anchorTop - (scrollTop - next.scrollTop),
        };
      };

      // Answer-start hold: the reader's reading position is the answer's first line.
      const hold = answerHoldRef.current;
      if (mode === "auto" && hold && el.contains(hold)) {
        const holdTop =
          hold.getBoundingClientRect().top - el.getBoundingClientRect().top - currentSlideOffset();
        // Clamped like any scroll target: an answer shorter than the viewport lands
        // at the bottom, which is exactly the tail-following it replaced.
        const target = Math.max(
          0,
          Math.min(el.scrollTop + holdTop, Math.max(0, next.scrollHeight - next.clientHeight))
        );
        if (Math.abs(target - el.scrollTop) >= 1) el.scrollTop = target;
        settle(el.scrollTop, holdTop);
        return;
      }
      if (hold) answerHoldRef.current = null;

      const prev = scrollSnapshotRef.current;
      let clampedRestoreTarget: number | null = null;
      if (mode === "auto" && prev && lastContentHeightRef.current !== null && contentRef.current) {
        const prevSpacer = bottomSpacerPxRef.current;
        const absorbCollapse =
          isRunningInSession ||
          isCollapseBusy() ||
          performance.now() < recentAutoRunUntilRef.current;
        const spacerAdj = adjustBottomSpacerForAutoCollapse({
          currentSpacerPx: prevSpacer,
          prevContentHeight: lastContentHeightRef.current,
          nextContentHeight: contentHeight,
          prevScrollHeight: prev.scrollHeight,
          nextScrollHeight: next.scrollHeight,
          clientHeight: next.clientHeight,
          autoStick: autoStickRef.current,
          absorbCollapse,
        });
        if (spacerAdj.nextSpacerPx !== prevSpacer) {
          bottomSpacerPxRef.current = spacerAdj.nextSpacerPx;
          if (spacerRef.current) {
            spacerRef.current.style.height = `${spacerAdj.nextSpacerPx}px`;
          }
          next.scrollHeight = spacerAdj.nextEffectiveScrollHeight;
          // If Chromium clamped `el.scrollTop` downward during commit before `useLayoutEffect`
          // restored the height via `spacerRef`, restore `prev.scrollTop` before paint.
          if (spacerAdj.nextSpacerPx > prevSpacer && el.scrollTop < prev.scrollTop - 0.5) {
            clampedRestoreTarget = Math.min(
              prev.scrollTop,
              Math.max(0, next.scrollHeight - next.clientHeight)
            );
          }
        }
      }

      // Same-frame idempotency: skip redundant layout writes and animation restarts when
      // ResizeObserver / MutationObserver / useLayoutEffect observe identical metrics.
      if (
        mode === "auto" &&
        prev &&
        clampedRestoreTarget === null &&
        !answerHoldRef.current &&
        prev.scrollHeight === next.scrollHeight &&
        prev.clientHeight === next.clientHeight &&
        Math.abs(prev.scrollTop - next.scrollTop) < 0.5 &&
        prev.anchorTop === next.anchorTop
      ) {
        syncContentHeight();
        return;
      }
      let target: number | null = clampedRestoreTarget;
      let sticking = false;
      if (target !== null) {
        sticking = autoStickRef.current;
      } else if (mode === "bottom") {
        target = bottomScrollTop(next);
        sticking = true;
      } else if (prev) {
        const plan = planScrollCorrection(prev, next, { autoStick: autoStickRef.current });
        if (plan.kind !== "hold") target = plan.top;
        sticking = plan.kind === "stick";
      }
      const grew = prev ? next.scrollHeight - prev.scrollHeight : 0;
      const scrollTopBefore = el.scrollTop;
      if (target !== null && Math.abs(target - el.scrollTop) >= 1) {
        el.scrollTop = target;
      }
      const moved = el.scrollTop - scrollTopBefore;
      const slidePx = resolveSlideGrowthPx({
        movedPx: moved,
        grewPx: grew,
        restoredClamp: clampedRestoreTarget !== null,
      });

      if (mode === "bottom" || grew < -0.5 || (moved < -0.5 && clampedRestoreTarget === null)) {
        stopSlide();
      } else if (
        sticking &&
        shouldSlide({
          following: autoStickRef.current,
          streaming: isRunningInSession,
          reducedMotion: isMotionReduced(),
          holding: false,
          userIntent: isUserLayoutIntent(),
          collapseBusy: isCollapseBusy(),
          grewPx: slidePx,
        })
      ) {
        startSlide(slidePx);
      }

      settle(el.scrollTop, next.anchorTop);
    },
    [
      answerAnchorEnabled,
      captureScrollSnapshot,
      currentSlideOffset,
      isRunningInSession,
      startSlide,
      stopSlide,
      streamAnswerPart,
      streamingEntryId,
    ]
  );

  const handleScroll = () => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = scrollRef.current;
      if (!el) return;
      const prevTop = lastScrollTopRef.current;
      const prevFloor = lastFloorRef.current;
      const movedUp = el.scrollTop < prevTop - 1;
      const movedDown = el.scrollTop > prevTop + 0.5;
      let wasProgrammatic =
        writtenScrollTopRef.current !== null &&
        Math.abs(el.scrollTop - writtenScrollTopRef.current) < 1.5;
      writtenScrollTopRef.current = null;
      const suppressed = performance.now() < suppressAutoStickUntilRef.current;

      // In an idle session, manual scrolling reclaims any leftover bottom spacer without
      // jumping so scrolling down or clicking "scroll to bottom" never enters blank air.
      if (!wasProgrammatic && !suppressed && !smoothToBottomRef.current) {
        if (reclaimIdleBottomSpacer(el, movedDown)) {
          wasProgrammatic = true;
        }
      }

      const floor = Math.max(0, el.scrollHeight - el.clientHeight);
      const distance = floor - el.scrollTop;
      lastScrollTopRef.current = el.scrollTop;
      lastFloorRef.current = floor;

      // Shrink-clamping by the browser when content collapses near the bottom is not
      // a user scroll-up; any other upward scroll (wheel, scrollbar drag, touch, key) is.
      const shrankToClamp = floor < prevFloor - 0.5 && el.scrollTop >= floor - 1.5;
      if (!wasProgrammatic && !shrankToClamp && movedUp && !suppressed && !smoothToBottomRef.current) {
        userScrolledUpRef.current = true;
        answerHoldRef.current = null;
        stopSlide();
      }

      if (smoothToBottomRef.current && (distance < 4 || el.scrollTop <= 0)) {
        smoothToBottomRef.current = false;
      }
      // After a deliberate scroll-up, re-stick only when the reader genuinely
      // scrolled back to the bottom (not when a collapse brought the floor up to them).
      const reachedBottomByReader =
        distance < 4 && (el.scrollTop > prevTop + 0.5 || floor >= prevFloor - 0.5);
      const stick = smoothToBottomRef.current
        ? true
        : suppressed
          ? false
          : userScrolledUpRef.current
            ? reachedBottomByReader
            : distance < 64 || (autoStickRef.current && !movedUp);
      if (stick) userScrolledUpRef.current = false;
      autoStickRef.current = stick;
      setAutoStick(stick);

      // At the bottom, the latest turn is what the user is looking at even
      // though its top may be far below the viewport's top threshold.
      if (!suppressed && distance < 64) {
        if (!wasProgrammatic && !shrankToClamp) {
          scrollSnapshotRef.current = captureScrollSnapshot();
        }
        setActiveTurnId(latestUserTurnId);
        if (shrankToClamp) {
          reconcileScroll("auto");
        }
        return;
      }

      // Track nearest visible turn for TurnNavigator highlight, and remember the
      // top-most visible block (including inside the live streaming turn) so any
      // collapse above it leaves the reading position pixel-stable.
      const turnEls = el.querySelectorAll<HTMLElement>("[data-turn-id]");
      const containerTop = el.getBoundingClientRect().top;
      let bestId: string | null = null;
      for (const node of turnEls) {
        const rect = node.getBoundingClientRect();
        if (rect.top - containerTop <= 180) {
          bestId = node.dataset.turnId || null;
        }
      }
      const anchor = pickReadingAnchor(contentRef.current, containerTop);
      if (anchor) scrollAnchorRef.current = anchor;
      // The reader scrolled: their position is the new baseline for the next layout pass.
      if (!wasProgrammatic && !shrankToClamp) {
        scrollSnapshotRef.current = captureScrollSnapshot();
      }
      if (bestId) setActiveTurnId(bestId);
      if (!suppressed && shrankToClamp) {
        reconcileScroll("auto");
      }
    });
  };

  // Session switch / first paint / new user turn: land on the newest message. A new
  // user turn while the reader is up in history must not yank them back to the bottom,
  // and `reconcileScroll` identity updates or optimistic-ID swaps mid-turn stay in `"auto"`
  // mode so automatic collapse spacer absorption stays intact.
  const landedSessionRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (isHeroPhase || !scrollRef.current) {
      landedSessionRef.current = null;
      return;
    }
    const curSessionKey = sessionId ?? "__default__";
    const isInitialSessionLanding = landedSessionRef.current !== curSessionKey;
    const turnCount = allTurnGroups.length;
    const prevCount = prevTurnCountForSpacerRef.current;
    const isNewUserPromptTurn = prevCount !== null && turnCount > prevCount;
    if (prevCount === null || turnCount !== prevCount) {
      prevTurnCountForSpacerRef.current = turnCount;
    }
    if (isInitialSessionLanding) {
      landedSessionRef.current = curSessionKey;
    }
    if (isNewUserPromptTurn) {
      resetBottomSpacer();
    }
    if (isInitialSessionLanding || isNewUserPromptTurn) {
      reconcileScroll(autoStickRef.current ? "bottom" : "auto");
    } else {
      reconcileScroll("auto");
    }
    if (latestUserTurnId) setActiveTurnId(latestUserTurnId);
  }, [
    isHeroPhase,
    sessionId,
    latestUserTurnId,
    allTurnGroups.length,
    reconcileScroll,
    resetBottomSpacer,
  ]);

  // Correct after every commit: streaming text, collapsing thinking blocks and
  // tool groups all change the layout and must not drag the viewport around.
  useLayoutEffect(() => {
    if (isHeroPhase) return;
    reconcileScroll();
  });

  // Layout changes that arrive outside a ChatView commit go through the same
  // reconciliation. This is the common case: a thinking block collapsing or a
  // tool group folding is local state in a child, so ChatView never re-renders
  // and only a size observer can catch the height change before paint.
  useEffect(() => {
    if (isHeroPhase) return;
    if (typeof ResizeObserver === "undefined") return;
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => reconcileScroll());
    observer.observe(el);
    if (content) observer.observe(content);
    if (footerRef.current) observer.observe(footerRef.current);

    // `contentRef` is a flex child, so its own box does not grow with its
    // children; observe the children (turns + live section) instead.
    const observed = new WeakSet<Element>();
    const syncObserved = () => {
      if (!content) return;
      for (const child of Array.from(content.children)) {
        if (observed.has(child)) continue;
        observed.add(child);
        observer.observe(child);
      }
    };
    syncObserved();
    const mutations = new MutationObserver(() => {
      syncObserved();
      reconcileScroll();
    });
    if (content) mutations.observe(content, { childList: true });

    return () => {
      observer.disconnect();
      mutations.disconnect();
    };
  }, [isHeroPhase, sessionId, reconcileScroll]);

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    suppressAutoStickUntilRef.current = 0;
    autoStickRef.current = true;
    userScrolledUpRef.current = false;
    answerHoldRef.current = null;
    if (!isRunningInSession && !isCollapseBusy()) {
      resetBottomSpacer();
    }
    setAutoStick(true);
    const target = el.scrollHeight - el.clientHeight;
    if (Math.abs(target - el.scrollTop) < 4 || isMotionReduced()) {
      smoothToBottomRef.current = false;
      reconcileScroll("bottom");
      return;
    }
    smoothToBottomRef.current = true;
    el.scrollTo({ top: target, behavior: "smooth" });
    window.setTimeout(() => {
      if (!smoothToBottomRef.current) return;
      smoothToBottomRef.current = false;
      if (autoStickRef.current) reconcileScroll("bottom");
    }, 450);
  };

  const scrollTurnIntoView = (target: HTMLElement, entryId: string) => {
    if (jumpRafRef.current !== null) {
      cancelAnimationFrame(jumpRafRef.current);
      jumpRafRef.current = null;
    }
    suppressAutoStickUntilRef.current = performance.now() + 800;
    releaseAutoStick();
    target.scrollIntoView({ behavior: "auto", block: "start" });
    scrollAnchorRef.current = findVisibleBlock(target, scrollRef.current?.getBoundingClientRect().top ?? 0) ?? target;
    setActiveTurnId(entryId);
    // Re-align once on the next frame in case offscreen `content-visibility: auto`
    // children expanded and shifted the container's scroll height.
    jumpRafRef.current = requestAnimationFrame(() => {
      jumpRafRef.current = null;
      const scroller = scrollRef.current;
      if (!scroller) return;
      const fresh = scroller.querySelector<HTMLElement>(
        `[data-turn-id="${CSS.escape(entryId)}"]`
      );
      if (!fresh) return;
      const delta = fresh.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      if (Math.abs(delta) > 24) {
        fresh.scrollIntoView({ behavior: "auto", block: "start" });
      }
    });
  };

  const handleJumpTurn = (entryId: string) => {
    const target = scrollRef.current?.querySelector<HTMLElement>(
      `[data-turn-id="${CSS.escape(entryId)}"]`
    );
    if (target) {
      scrollTurnIntoView(target, entryId);
    } else if (!showAllEntries) {
      // Target is outside the rendered window: expand, then jump after render.
      suppressAutoStickUntilRef.current = performance.now() + 800;
      releaseAutoStick();
      pendingJumpRef.current = entryId;
      setShowAllEntries(true);
    }
  };

  useLayoutEffect(() => {
    const entryId = pendingJumpRef.current;
    if (!entryId) return;
    pendingJumpRef.current = null;
    const target = scrollRef.current?.querySelector<HTMLElement>(
      `[data-turn-id="${CSS.escape(entryId)}"]`
    );
    if (target) {
      scrollTurnIntoView(target, entryId);
    }
  }, [visibleTurnGroups]);

  useEffect(() => {
    if (!searchTarget) return;
    // Wait for the session reset and its initial bottom scroll before jumping.
    const frame = requestAnimationFrame(() => {
      if (useAppStore.getState().sessionSearchTarget !== searchTarget) return;
      useAppStore.setState({ sessionSearchTarget: null });
      if (isHeroPhase || searchTarget.sessionId !== sessionId) return;
      const turn = allTurnGroups.find((group) =>
        group.entries.some((entry) => entry.id === searchTarget.entryId)
      );
      if (turn) handleJumpTurn(turn.id);
    });
    return () => cancelAnimationFrame(frame);
  }, [searchTarget, sessionId, isHeroPhase, allTurnGroups, showAllEntries]);

  const handleOpenFolder = async (folder?: string) => {
    try {
      const target = folder || (await api.workspacePickDirectory());
      if (!target) return;
      setWsMenuOpen(false);
      await createNewSession(target);
    } catch (err) {
      console.error("Failed to open workspace folder:", err);
    }
  };

  const hasFileDrag = (e: React.DragEvent) =>
    !worktreeUnavailable && Array.from(e.dataTransfer?.types ?? []).includes("Files");

  const dropZoneHandlers = {
    onDragEnter: (e: React.DragEvent) => {
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setIsDragOver(true);
    },
    onDragOver: (e: React.DragEvent) => {
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setIsDragOver(false);
    },
    onDrop: (e: React.DragEvent) => {
      dragDepthRef.current = 0;
      setIsDragOver(false);
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      if (e.dataTransfer.files.length === 0) return;
      appendFilesToComposer(e.dataTransfer.files, {
        t,
        allowFileReferences: true,
        onError: (msg) => appToast.error(msg),
      });
    },
  };

  const dragOverlay = isDragOver ? <ChatDropOverlay /> : null;

  const worktreeNotice = worktreeUnavailable ? (
    <p role="alert" className="mb-3 break-words rounded-xl border border-warning/35 bg-warning-bg px-3 py-2 text-xs text-tx-primary">
      {t("worktree.unavailable", { path: sessionCwd ?? "" })}
    </p>
  ) : null;

  if (isHeroPhase) {
    const wsName = projectCwd ? projectCwd.split(/[\\/]/).filter(Boolean).pop() || projectCwd : undefined;
    return (
      <div
        {...dropZoneHandlers}
        className="ui-hero-grid relative flex flex-1 min-h-0 min-w-0 flex-col items-center justify-center px-6 pb-10"
      >
        {dragOverlay}
        <div className="w-full max-w-[752px] min-w-0 flex flex-col gap-3">
          {/* Headline */}
          <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-3 font-sans text-[28px] leading-[36px] font-medium tracking-tight text-tx-primary mb-2">
            <BrandLogo
              variant="glyph"
              size={30}
              className="text-tx-primary transition-transform duration-300 hover:-rotate-6"
            />
            <span>{t("hero.headline")}</span>
          </div>

          {/* Workspace Chip Row */}
          <div className="relative pl-4 flex items-center" ref={wsMenuRef}>
            <button
              type="button"
              onClick={() => (recentCwds.length > 0 ? setWsMenuOpen((v) => !v) : handleOpenFolder())}
              className={`inline-flex items-center gap-1.5 h-7 px-2 rounded-lg text-[13px] font-medium text-tx-primary transition-colors ${
                wsMenuOpen ? "bg-hover" : "hover:bg-hover"
              }`}
            >
              {wsName ? (
                <FolderOpen className="w-4 h-4 text-accent shrink-0" />
              ) : (
                <FolderClosed className="w-4 h-4 text-tx-primary shrink-0" />
              )}
              <span className="truncate max-w-[300px]">
                {wsName || t("hero.chooseWorkspace")}
              </span>
              <ChevronDown className="w-3 h-3 text-tx-muted shrink-0" />
            </button>

            {wsMenuOpen && (
              <div className="pragent-animate-popover absolute left-4 top-full mt-1 w-80 rounded-2xl bg-elevated dsw-shadow-popover p-1.5 z-30 text-xs">
                <button
                  type="button"
                  onClick={() => handleOpenFolder()}
                  className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-accent hover:bg-hover font-medium"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  <span>{t("hero.browseFolder")}</span>
                </button>
                {recentCwds.length > 0 && (
                  <div className="mt-1 pt-1 border-t-[0.5px] border-bd-subtle space-y-0.5">
                    <div className="px-2.5 py-1 text-[10px] text-tx-muted">{t("hero.recent")}</div>
                    {recentCwds.map((rc) => (
                      <button
                        key={rc}
                        type="button"
                        onClick={() => handleOpenFolder(rc)}
                        className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-tx-secondary hover:bg-hover hover:text-tx-primary text-left"
                      >
                        <FolderOpen className="w-3.5 h-3.5 shrink-0 text-tx-muted" />
                        <span className="truncate font-mono text-[11px]">{rc}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {worktreeBranch && !worktreeUnavailable && <p title={sessionCwd} className="truncate text-xs text-tx-secondary">{t("worktree.label")} · <code>{worktreeBranch}</code></p>}
          {worktreeNotice}
          <GoalBanner />
          <QueueBanner />
          {!worktreeUnavailable && <Composer onPickWorkspace={() => handleOpenFolder()} />}
          <HeroQuickActions />
        </div>
      </div>
    );
  }

  return (
    <div {...dropZoneHandlers} className="relative flex-1 min-h-0 min-w-0 flex flex-col">
      {dragOverlay}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onPointerDown={handlePointerDown}
        onKeyDown={handleKeyDown}
        className="relative flex-1 min-w-0 overflow-y-auto flex flex-col px-4 xl:pl-3 [overflow-anchor:none]"
      >
        {/* Left-edge DSH TurnNavigator rail */}
        {sessionId && (
          <TurnNavigator
            entries={entries}
            activeTurnId={activeTurnId}
            onSelectTurn={handleJumpTurn}
          />
        )}

        {/* Clip vertical compositor slide overflow so `translateY(+N)` never inflates scrollHeight */}
        <div className="flex-1 min-w-0 flex flex-col [overflow-y:clip]">
          <div
            ref={contentRef}
            className={`mx-auto w-full min-w-0 max-w-[740px] xl:max-w-[780px] xl:pl-10 pt-4 pb-6 ${
              isRunningInSession && autoStick && !isMotionReduced() ? "will-change-transform" : ""
            }`}
          >
          {worktreeNotice}
          {hasUnknownToolOutcomes && (
            <p role="status" className="mx-auto mb-3 w-full max-w-[772px] rounded-lg border border-warning/35 bg-warning-bg px-3 py-2 text-xs text-tx-primary">
              {t("chat.unknownToolOutcomes")}
            </p>
          )}
          {loadWarnings && loadWarnings.length > 0 && (
            <div className="mb-3 rounded-xl border-[0.5px] border-warning/35 bg-warning-bg px-3 py-2 text-[11px] text-warning">
              <div className="font-medium">
                {t("chat.loadWarning", { count: loadWarnings.length })}
              </div>
              <div className="mt-0.5 break-all text-tx-muted">{loadWarnings[0]}</div>
            </div>
          )}
          {hiddenEntryCount > 0 && (
            <div className="mb-3 flex justify-center">
              <button
                type="button"
                onClick={() => setShowAllEntries(true)}
                className="rounded-full border-[0.5px] border-bd-strong bg-surface px-3 py-1 text-[11px] text-tx-muted hover:text-tx-primary"
              >
                {t("chat.showEarlier", { count: hiddenEntryCount })}
              </button>
            </div>
          )}
          {visibleTurnGroups.map((turn, turnIndex) => {
            const isLast = turnIndex === visibleTurnGroups.length - 1;
            return (
              <TaskTurn
                key={turn.id}
                entries={turn.entries}
                toolResultMap={toolResultMap}
                usageByEntryId={turnUsageByEntryId}
                latestAssistantId={isLast ? latestAssistantId : undefined}
                running={isRunningInSession && isLast}
                isLatestTurn={isLast}
                liveProcessParts={isLast && isRunningInSession ? mergedLiveProcessParts : undefined}
              />
            );
          })}

          <StreamingTurnSection
            hideThinking={hideThinking}
            skipPartsCount={mergedLiveProcessParts.length}
            suppressTrailingWait={Boolean(
              lastTurnEntries &&
                (mergedLiveProcessParts.length > 0 || hasTrailingProcessToolCall(lastTurnEntries))
            )}
          />

          <ChatStatusBanners />
          </div>
          <div
            ref={spacerRef}
            aria-hidden="true"
            data-bottom-spacer="true"
            style={{ height: 0 }}
            className="shrink-0 pointer-events-none"
          />
        </div>

        {/* Sticky Docked Composer */}
        <div ref={footerRef} className="sticky bottom-0 z-10 mt-auto min-w-0 dsw-composer-mask pt-7 pb-2.5">
          <div className="relative mx-auto w-full min-w-0 max-w-[772px]">
            <ScrollToBottomPill visible={!autoStick} isRunning={isRunningInSession} onClick={scrollToBottom} />
            <GoalBanner />
            <QueueBanner />
            <TaskDock />
            <UserQuestionCard />
            {!worktreeUnavailable && <Composer />}
          </div>
        </div>
      </div>
    </div>
  );
};

const ChatStatusBanners: React.FC = memo(() => {
  const { t } = useI18n();
  const liveInlineBash = useSessionStore((s) => s.liveInlineBash);
  const isCompacting = useSessionStore((s) => s.isCompacting);
  const retryInfo = useSessionStore((s) => s.retryInfo);
  const modelFallback = useSessionStore((s) =>
    s.current ? s.runStates[s.current.sessionId]?.modelFallback : null
  );
  const lastRunId = useSessionStore((s) =>
    s.current ? s.runStates[s.current.sessionId]?.runId : null
  );
  const lastError = useSessionStore((s) => s.lastError);
  const clearError = useSessionStore((s) => s.clearError);
  const isRunning = useSessionStore((s) => s.isRunning);

  const handleRetryLastPrompt = () => {
    const state = useSessionStore.getState();
    const list = state.current?.linearEntries ?? [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const entry = list[i];
      if (!isUserTurnBoundary(entry) || entry.kind !== "message") continue;
      const text = entry.message.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n");
      const images = entry.message.content
        .filter((p): p is { type: "image"; data: string; mimeType: string } => p.type === "image")
        .map((p) => ({ data: p.data, mimeType: p.mimeType }));
      clearError();
      void state.sendPrompt(text, images, "normal").catch((err) => {
        console.error("Failed to retry prompt:", err);
      });
      return;
    }
  };

  return (
    <>
      {liveInlineBash && (
        <div className="my-4 rounded-2xl border-[0.5px] border-bd-strong bg-surface overflow-hidden">
          <div className="flex items-center justify-between gap-2 px-3.5 py-2 border-b-[0.5px] border-bd-subtle bg-sidebar/60">
            <div className="flex items-center gap-2 min-w-0">
              <RefreshCw className="w-3.5 h-3.5 animate-spin text-accent shrink-0" />
              <span className="rounded-md bg-accent-subtle px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent shrink-0">
                {liveInlineBash.excludeFromContext ? "!!" : "!"}
              </span>
              <code className="text-xs font-mono text-tx-primary truncate">
                {liveInlineBash.command}
              </code>
            </div>
            <span className="text-[10px] text-tx-muted shrink-0">{t("bash.running")}</span>
          </div>
          {liveInlineBash.output && (
            <pre className="max-h-72 overflow-auto p-3 font-mono text-[11.5px] leading-relaxed text-tx-secondary whitespace-pre-wrap break-words">
              {liveInlineBash.output}
            </pre>
          )}
        </div>
      )}

      <PlanReviewCard />
      <ToolApprovalCard />

      {isCompacting && (
        <div className="my-3 inline-flex items-center gap-2 rounded-xl bg-surface px-3 py-2 text-xs text-tx-secondary">
          <RefreshCw className="w-3.5 h-3.5 animate-spin text-accent" />
          <span>{t("chat.compacting")}</span>
        </div>
      )}

      {retryInfo && (
        <div className="my-2 flex items-center gap-2 rounded-xl bg-warning-bg px-3 py-2 text-xs text-warning">
          <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
          <span>{t("chat.retrying", retryInfo)}</span>
        </div>
      )}

      {modelFallback && (
        <p role="status" className="my-2 break-words rounded-xl bg-warning-bg px-3 py-2 text-xs text-warning">
          {t("chat.modelFallback", {
            from: `${modelFallback.from.provider}/${modelFallback.from.modelId}`,
            to: `${modelFallback.to.provider}/${modelFallback.to.modelId}`,
          })}
        </p>
      )}

      {lastError && (
        <div
          tabIndex={-1}
          data-task-reminder={lastRunId ? taskReminderKey({ kind: "failure", id: lastRunId }) : undefined}
          className="pragent-animate-popover my-2 flex items-center justify-between gap-2 rounded-xl bg-danger-bg px-3 py-2 text-xs text-danger"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span className="break-words">{lastError}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {!isRunning && (
              <button
                type="button"
                onClick={handleRetryLastPrompt}
                className="inline-flex items-center gap-1 rounded-md bg-danger/15 px-2 py-0.5 text-[11px] font-medium hover:bg-danger/25 transition-colors cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>{t("app.retry")}</span>
              </button>
            )}
            <button
              type="button"
              onClick={clearError}
              className="text-[11px] underline cursor-pointer"
            >
              {t("chat.dismiss")}
            </button>
          </div>
        </div>
      )}
    </>
  );
});
ChatStatusBanners.displayName = "ChatStatusBanners";

const ScrollToBottomPill: React.FC<{
  visible: boolean;
  isRunning: boolean;
  onClick: () => void;
}> = memo(({ visible, isRunning, onClick }) => {
  const { t } = useI18n();
  const hasAction = useSessionStore((s) =>
    Boolean(s.pendingUserQuestion || s.pendingToolApproval || s.pendingPlanReview)
  );
  const label = hasAction
    ? t("chat.actionToBottom")
    : isRunning
      ? t("chat.streamingToBottom")
      : t("chat.scrollToBottom");

  return (
    <div
      className={`pointer-events-none absolute -top-10 right-2 z-20 transition-all duration-150 ${
        visible ? "opacity-100 translate-y-0" : "opacity-0 translate-y-1.5 invisible"
      }`}
    >
      <Tooltip content={label}>
        <button
          type="button"
          onClick={onClick}
          tabIndex={visible ? 0 : -1}
          aria-hidden={!visible}
          aria-label={visible ? t("chat.scrollToBottom") : undefined}
          className={`pointer-events-auto flex items-center gap-1.5 rounded-full bg-elevated dsw-shadow-popover transition-colors cursor-pointer ${
            hasAction
              ? "h-8 border border-warning/40 px-2.5 text-[11px] font-medium text-warning hover:bg-hover-solid"
              : isRunning
                ? "h-8 border border-bd-subtle px-2.5 text-[11px] font-medium text-tx-secondary hover:bg-hover-solid hover:text-tx-primary"
                : "h-8 w-8 justify-center text-tx-primary hover:bg-hover-solid"
          } ${visible ? "" : "pointer-events-none"}`}
        >
          {hasAction && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-warning animate-pulse" />}
          {!hasAction && isRunning && (
            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent animate-pulse" />
          )}
          {(hasAction || isRunning) && <span>{label}</span>}
          <ArrowDown className={`w-3.5 h-3.5 ${hasAction ? "text-warning" : "text-accent"}`} />
        </button>
      </Tooltip>
    </div>
  );
});
ScrollToBottomPill.displayName = "ScrollToBottomPill";

const ChatDropOverlay: React.FC = () => {
  const { t } = useI18n();
  return (
    <div className="pragent-animate-popover pointer-events-none absolute inset-3 z-40 flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-accent/60 bg-canvas/85 backdrop-blur-sm">
      <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-accent-subtle text-accent mb-3">
        <Upload className="h-6 w-6" />
      </div>
      <div className="text-sm font-medium text-tx-primary">{t("dropzone.title")}</div>
      <div className="mt-1 text-xs text-tx-muted">{t("dropzone.subtitle")}</div>
    </div>
  );
};

const HeroQuickActions: React.FC = memo(() => {
  const { t } = useI18n();
  const planMode = useSessionStore((s) => s.current?.planMode ?? s.draftPlanMode);
  const chipCls =
    "inline-flex items-center gap-1.5 rounded-full border-[0.5px] border-bd-subtle bg-elevated/80 px-3 py-1 text-[11px] font-medium text-tx-secondary transition-colors hover:border-bd-strong hover:bg-hover hover:text-tx-primary cursor-pointer";

  return (
    <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
      <button
        type="button"
        onClick={() => useSessionStore.getState().togglePlanMode()}
        aria-pressed={planMode}
        className={`${chipCls} ${planMode ? "border-accent/50 bg-accent-subtle text-accent hover:bg-accent/20" : ""}`}
      >
        <Compass className="h-3.5 w-3.5 shrink-0" />
        <span>{t("hero.quickPlan")}</span>
      </button>
      <button
        type="button"
        onClick={() => useAppStore.getState().openSettings("models")}
        className={chipCls}
      >
        <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
        <span>{t("hero.quickSettings")}</span>
      </button>
      <button
        type="button"
        onClick={() => useAppStore.getState().setCommandPaletteOpen(true)}
        className={chipCls}
      >
        <Search className="h-3.5 w-3.5 shrink-0" />
        <span>{t("palette.trigger")}</span>
        <kbd className="rounded bg-hover px-1 py-px font-mono text-[10px] text-tx-muted">Ctrl+K</kbd>
      </button>
      <button
        type="button"
        onClick={() => useAppStore.getState().setShortcutsOpen(true)}
        className={chipCls}
      >
        <Keyboard className="h-3.5 w-3.5 shrink-0" />
        <span>{t("hero.quickShortcuts")}</span>
      </button>
    </div>
  );
});
HeroQuickActions.displayName = "HeroQuickActions";
