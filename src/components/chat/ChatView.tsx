import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  GitBranch,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { useSessionLive, useSessionStore } from "@/stores/useSessionStore";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useGitChangeTotals } from "@/hooks/useGitChangeTotals";
import { useWaitingWorkLabel } from "@/hooks/useWaitingWork";


import { useI18n } from "@/lib/i18n";


import { indexChat, visibleUsage } from "@/lib/chatIndex";
import { locateSearchEntry, type SearchLanding } from "@/lib/searchLanding";
import { useTurnSearch } from "@/hooks/useTurnSearch";
import { windowTurnGroups, withSteeringTurns } from "@/lib/chatTurns";
import { sessionRecovery } from "@/lib/sessionRecovery";
import { focusComposer } from "@/lib/composerDraft";
import { wheelTargetsNestedScroller } from "@/lib/scroll";
import {
  adjustBottomSpacerForAutoCollapse,
  BOTTOM_SLACK_PX,
  bottomScrollTop,
  hasHiddenConversationTail,
  hasHiddenTail,
  planScrollCorrection,
  trimBottomSpacerOnIdleScroll,
  type ScrollSnapshot,
} from "@/lib/scrollAnchor";
import {
  nextSlideFrom,
  pixelAlignedSlide,
  resolveSlideGrowthPx,
  shouldSlide,
  slideDurationMs,
  smoothGrowthGapMs,
} from "@/lib/streamSlide";
import { isCollapseBusy, isUserLayoutIntent } from "@/lib/layoutIntent";
import { isMotionReduced } from "@/lib/motion";
import { useReducedEffects } from "@/lib/useMotionEnabled";
import { cancelSendFlight, isSendFlightLocked } from "@/lib/sendFlight";
import { useChatReveal } from "@/lib/useChatReveal";
import type { AssistantContentPart, DisplayEntry } from "@/types/ipc";
import type { SessionLiveState } from "@/stores/sessionRunState";
import { taskReminderKey } from "@/lib/taskReminders";
import {
  countMergedStreamProcessPrefix,
  findActiveThinkingIndex,
  hasTrailingProcessToolCall,
} from "@/lib/processSegments";
import { TaskTurn } from "./TaskTurn";
import { ThinkingBlock } from "./ThinkingBlock";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { ToolCallGroup } from "@/components/tools/ToolCallGroup";
import { ProcessActionIcon } from "@/components/tools/ProcessActionIcon";
import { Composer } from "./Composer";
import { QueueBanner } from "./QueueBanner";
import { ActivityRail } from "./ActivityRail";
import { AuroraWaveBackdrop } from "./AuroraWaveBackdrop";
import { TurnNavigator } from "./TurnNavigator";
import { ChatWidthResizeHandles } from "./ChatWidthResizeHandles";

import { StickyRunningStatus } from "./StickyRunningStatus";
import { GoalBanner } from "./GoalBanner";
import { CompactionStatusCard } from "./CompactionStatusCard";
import { TodoDock } from "@/components/todo/TodoDock";
import { PluginPanels } from "@/components/plugins/PluginPanels";
import { Tooltip } from "@/components/ui/Tooltip";
import type { ToolCardProps } from "@/components/tools/ToolCard";

const PlanReviewCard = React.lazy(() => import("./PlanReviewCard").then((m) => ({ default: m.PlanReviewCard })));
const ToolApprovalCard = React.lazy(() => import("./ToolApprovalCard").then((m) => ({ default: m.ToolApprovalCard })));
const UserQuestionCard = React.lazy(() => import("./UserQuestionCard").then((m) => ({ default: m.UserQuestionCard })));

// Keep the initial mount bounded for very long sessions; older entries are one click away.
const MAX_RENDERED_ENTRIES = 300;
const SESSION_SWITCH_TURNS = 12;
const LONG_SESSION_ENTRIES = 1200;
const FIND_HIGHLIGHT = "pragent-conversation-match";
const FIND_LINE_CONTEXT = 48;
const TURN_LANDING_INSET = 20;

type TurnJump = { entryId: string; query?: string; offset?: number; landing?: SearchLanding; sidebar?: boolean };

// 仅保留最近阅读的轮次和像素偏移，不持有消息内容或 DOM。
const readingPositions = new Map<string, { entryId: string; offset: number }>();
function rememberReading(sessionId: string | undefined, entryId: string, offset: number) {
  if (!sessionId) return;
  readingPositions.delete(sessionId);
  if (readingPositions.size >= 64) readingPositions.delete(readingPositions.keys().next().value!);
  readingPositions.set(sessionId, { entryId, offset });
}

// 只在选中的轮次读取渲染文字，兼顾 Markdown 和被高亮器拆开的行内代码。
function findRenderedMatch(turn: HTMLElement, query: string): Range | null {
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const bodies = turn.matches(".dsh-thinking-scroll") ? [turn] : turn.querySelectorAll<HTMLElement>("[data-user-bubble], .prose-dsh, .pragent-tool-stream, [data-match-excerpt]");
  for (const body of bodies) {
    if (body.closest('.dsh-collapse[data-open="false"]')) continue;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => node.parentElement?.closest('button, [aria-hidden="true"], .katex-mathml')
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    const nodes: Text[] = [];
    let text = "";
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      nodes.push(node);
      text += node.data;
    }
    const match = pattern.exec(text);
    if (!match) continue;
    const range = document.createRange();
    const end = match.index + match[0].length;
    let offset = 0;
    for (const node of nodes) {
      const next = offset + node.length;
      if (match.index >= offset && match.index < next) range.setStart(node, match.index - offset);
      if (end <= next) {
        range.setEnd(node, end - offset);
        break;
      }
      offset = next;
    }
    const rect = range.getClientRects()[0];
    if (!rect) continue;
    if (body.classList.contains("dsh-message-fold-collapsed") && rect.top >= body.getBoundingClientRect().bottom) continue;
    return range;
  }
  return null;
}


interface ChatViewProps {
  dropZoneHandlers: React.DOMAttributes<HTMLDivElement>;
  dragOverlay: React.ReactNode;
  worktreeNotice: React.ReactNode;
}

const EMPTY_STREAM_PARTS: readonly AssistantContentPart[] = [];

// 只把过程结构传给 TaskTurn。正在增长的思考文本和工具参数由过程行直接订阅。
function mergedProcessSelector(entries: DisplayEntry[], includeThinking: boolean) {
  let previous: { parts: readonly AssistantContentPart[]; activeIndex: number; startedAt?: number } = {
    parts: EMPTY_STREAM_PARTS, activeIndex: -1,
  };
  let lastStream: SessionLiveState["streaming"] | undefined;
  return ({ streaming }: SessionLiveState) => {
    if (streaming === lastStream) return previous;
    lastStream = streaming;
    const parts = streaming?.parts ?? EMPTY_STREAM_PARTS;
    const active = includeThinking ? findActiveThinkingIndex(parts) : -1;
    const count = countMergedStreamProcessPrefix(entries, parts, includeThinking, active);
    const activeIndex = active < count ? active : -1;
    const startedAt = activeIndex >= 0 ? streaming?.thinkingStartedAt[activeIndex] : undefined;
    if (count === previous.parts.length && activeIndex === previous.activeIndex &&
        startedAt === previous.startedAt && previous.parts.every((part, i) => {
          const next = parts[i];
          return part === next || i === activeIndex ||
            (part?.type === "toolCall" && next?.type === "toolCall" && part.id === next.id && part.name === next.name);
        })) return previous;
    previous = { parts: count ? parts.slice(0, count) : EMPTY_STREAM_PARTS, activeIndex, startedAt };
    return previous;
  };
}

// Isolated so a per-frame smoothed-text update re-renders only this leaf, not StreamingTurnSection.
const StreamText = memo<{ text: string; idx: number; revealPending: boolean }>(({ text, idx, revealPending }) => (
  <div data-stream-answer={idx}>
    <MarkdownRenderer key={`st-tx-${idx}`} content={text} streaming revealPending={revealPending} enableLocalFileMenu />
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
    const stream = useSessionLive((s) =>
      s.streaming && s.streaming.parts.length > skipPartsCount ? s.streaming : null
    );
    const parts = stream?.parts ?? EMPTY_STREAM_PARTS;
    const thinkingStartedAt = stream?.thinkingStartedAt;
    const thinkingDurationMs = stream?.thinkingDurationMs;
    const liveTools = useSessionLive((s) => s.liveTools, parts.some((p, i) => i >= skipPartsCount && p?.type === "toolCall"));
    const waitingForModel = useSessionLive((s) => s.waitingForModel);
    const inlineBash = useSessionLive((s) => Boolean(s.liveInlineBash));
    const runStartedAt = useSessionStore((s) => s.runStartedAt);
    const sessionId = useSessionStore((s) => s.current?.sessionId);
    // A run parked on background jobs/subagents is not waiting for the model.
    const waitingWorkLabel = useWaitingWorkLabel(sessionId);
    const showInitialWaitRow = useSessionStore((s) => {
      if (suppressTrailingWait) return false;
      if (!(s.isRunning && s.runningSessionId === s.current?.sessionId)) return false;
      if (
        s.isCompacting ||
        Boolean(s.retryInfo) ||
        inlineBash ||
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
        const isLive = idx === activeThinkingIdx;
        if (hideThinking || !part.thinking?.trim()) {
          return;
        }
        flushTools(false);
        // The live block renders in place, at the position it was produced in the turn, so it
        // scrolls with the conversation instead of being pinned above the composer.
        out.push(
          <ThinkingBlock
            key={`st-th-${idx}`}
            thinking={part.thinking ?? ""}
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
      } else if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
        flushTools(false);
        // Once another process part follows, this text is complete. Stop its
        // reveal cursor immediately so a tool boundary cannot leave a tail
        // waiting for the quiet-period fallback.
        out.push(
          <StreamText
            key={`st-tx-${idx}`}
            text={part.text}
            idx={idx}
            revealPending={idx === parts.length - 1}
          />
        );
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
          <ProcessActionIcon kind="thinking" active />
          <span>{waitingWorkLabel ?? t("session.status.waitingModel")}</span>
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

// 最新轮变成历史轮时保持组件和 key 不变，保留展开状态及收起动画。
const ChatTurn = memo(function ChatTurn({
  onMergeChange, hideThinking, ...turn
}: React.ComponentProps<typeof TaskTurn> & { onMergeChange?: () => void; hideThinking: boolean }) {
  const mergeProcess = Boolean(onMergeChange);
  const selectProcess = useMemo(
    () => mergedProcessSelector(turn.entries, !hideThinking),
    [turn.entries, hideThinking]
  );
  const merged = useSessionLive(selectProcess, mergeProcess);
  // 预览整块挂载或被工具替换时，在浏览器收紧滚动范围的同一帧补偿高度。
  useLayoutEffect(() => {
    onMergeChange?.();
  }, [merged.activeIndex, onMergeChange]);
  return (
    <>
      <TaskTurn
        {...turn}
        liveProcessParts={merged.parts}
        liveHasActiveThinking={merged.activeIndex >= 0}
        liveThinkingStartedAt={merged.startedAt}
      />
      {turn.isLatestTurn && (
        <StreamingTurnSection
          hideThinking={hideThinking}
          skipPartsCount={merged.parts.length}
          suppressTrailingWait={mergeProcess && (merged.parts.length > 0 || hasTrailingProcessToolCall(turn.entries))}
        />
      )}
    </>
  );
});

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

export const ChatView: React.FC<ChatViewProps> = ({ dropZoneHandlers, dragOverlay, worktreeNotice }) => {
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const searchTarget = useAppStore((s) => s.sessionSearchTarget);
  const reducedEffects = useReducedEffects();
  const chatRevealEnabled = useAppStore((s) => s.activeMainView === "chat" && s.experience.chatRevealEnabled);
  const aurora = useAppStore((s) => s.experience.palettePreset === "aurora");
  const linearEntries = useSessionStore((s) => s.current?.linearEntries);
  const steeringQueue = useSessionStore((s) => s.steeringQueue);
  const worktreeUnavailable = useSessionStore((s) => Boolean(s.current?.worktreeUnavailable));
  const hasPendingQuestion = useSessionStore((s) => Boolean(s.pendingUserQuestion));
  const [questionQueueHost, setQuestionQueueHost] = useState<HTMLDivElement | null>(null);
  const isRunningInSession = useSessionStore((s) =>
    Boolean(s.isRunning && s.runningSessionId === s.current?.sessionId)
  );
  const hideThinking = useConfigStore(
    (s) => s.bundle?.effectiveSettings.hideThinkingBlock ?? false
  );
  const answerAnchorEnabled = useConfigStore(
    (s) => s.bundle?.effectiveSettings.answerAnchor ?? false
  );
  // The answer row the reader may be carried to: the newest part is prose and the
  // part before it is not, so this fires once per answer row and goes back to -1
  // as soon as a thinking or tool part starts streaming.
  const streamAnswerPart = useSessionLive((s) => {
    const parts = s.streaming?.parts;
    if (!parts || parts.length === 0) return -1;
    const last = parts.length - 1;
    const part = parts[last];
    if (!part || part.type !== "text" || !part.text?.trim()) return -1;
    const before = last > 0 ? parts[last - 1] : undefined;
    if (before && before.type === "text") return -1;
    return last;
  }, answerAnchorEnabled);
  const streamingEntryId = useSessionLive((s) => s.streaming?.entryId ?? null, answerAnchorEnabled);
  const { t } = useI18n();

  const chatRootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // 首页转场期间运行已开始，正文容器要等画布切换后才挂载。
  useChatReveal(contentRef, chatRevealEnabled && !reducedEffects, isRunningInSession);
  const spacerRef = useRef<HTMLDivElement>(null);
  const bottomSpacerPxRef = useRef(0);
  const currentTurnRef = useRef<HTMLDivElement>(null);
  const lastTailHeightRef = useRef<number | null>(null);
  const recentAutoRunUntilRef = useRef(0);
  const prevTurnCountForSpacerRef = useRef<number | null>(null);
  // The sticky footer sits inside the scroller, so its growth (streaming thinking, queue
  // banner, multi-line drafts) also pushes the bottom down and must re-pin like content does.
  const footerRef = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number | null>(null);
  const jumpRafRef = useRef<number | null>(null);
  const [autoStick, setAutoStick] = useState(true);
  const autoStickRef = useRef(true);
  // The "back to bottom" hint answers "is there conversation below what I can see?", which is a
  // question about the current position. It deliberately does not read `autoStick`: that flag
  // remembers that the reader once scrolled up and only clears on a deliberate gesture, so it
  // kept the hint on screen after a jump that clamped at the floor and while the reader was
  // parked inside the bottom slack.
  const [hasTailBelow, setHasTailBelow] = useState(false);
  const lastScrollTopRef = useRef(0);
  const lastFloorRef = useRef(0);
  // Layout metrics before the current DOM mutation, used to keep the viewport stable.
  const scrollSnapshotRef = useRef<ScrollSnapshot | null>(null);
  // Top-most visible block: the pixel anchor that must not move while the user reads history.
  const scrollAnchorRef = useRef<HTMLElement | null>(null);
  // 定时器只在平滑回底期间存在。切换会话或读者接手滚动时立即取消旧回调。
  const smoothToBottomRef = useRef<number | undefined>(undefined);
  const stopSmoothScroll = useCallback(() => {
    window.clearTimeout(smoothToBottomRef.current);
    smoothToBottomRef.current = undefined;
  }, []);
  const suppressAutoStickUntilRef = useRef(0);
  // Streaming glide: the content is pushed back down by each pinned growth and
  // drawn back to rest on the compositor via WAAPI, so the text walks instead of jumping.
  const slideAnimRef = useRef<{
    anim: Animation;
    offsetAt: (progress: number) => number;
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
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [history, setHistory] = useState<{ sessionId?: string; limit?: number; pageId?: string }>({ sessionId });
  const switching = history.sessionId !== sessionId;
  const pageId = switching ? undefined : history.pageId;
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findTerm, setFindTerm] = useState("");
  const [findMatchId, setFindMatchId] = useState<string | null>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const findOriginRef = useRef<HTMLElement | null>(null);
  const findComposingRef = useRef(false);
  const appliedFindTermRef = useRef("");
  const turnLandingRef = useRef<{ target: HTMLElement; timer: number | null; align: () => void } | null>(null);
  // Set by a deliberate scroll-up; cleared only once the user is back at the bottom.
  const userScrolledUpRef = useRef(false);
  // Turn to scroll to once the "show earlier" expansion has rendered.
  const [searchJump, setSearchJump] = useState<TurnJump | null>(null);
  const pendingJumpRef = useRef<TurnJump | null>(null);

  const clearTurnJump = useCallback(() => {
    if (jumpRafRef.current !== null) {
      cancelAnimationFrame(jumpRafRef.current);
      jumpRafRef.current = null;
    }
    pendingJumpRef.current = null;
    setSearchJump(null);
    const landing = turnLandingRef.current;
    if (!landing) return;
    landing.target.removeAttribute("data-turn-landing");
    landing.target.removeAttribute("data-turn-text-match");
    if (landing.timer !== null) window.clearTimeout(landing.timer);
    CSS.highlights?.delete(FIND_HIGHLIGHT);
    turnLandingRef.current = null;
  }, []);

  const stopSlide = useCallback(() => {
    const slide = slideAnimRef.current;
    if (!slide) return;
    slideAnimRef.current = null;
    slide.anim.cancel();
  }, []);

  useLayoutEffect(() => {
    const finishMotion = () => {
      if (!reducedEffects && !document.hidden) return;
      cancelSendFlight();
      stopSlide();
      const el = scrollRef.current;
      if (el && smoothToBottomRef.current !== undefined && autoStickRef.current) {
        el.scrollTo({ top: el.scrollHeight, behavior: "instant" });
      }
      stopSmoothScroll();
    };
    finishMotion();
    document.addEventListener("visibilitychange", finishMotion);
    return () => document.removeEventListener("visibilitychange", finishMotion);
  }, [reducedEffects, stopSlide, stopSmoothScroll]);

  const resetBottomSpacer = useCallback(() => {
    bottomSpacerPxRef.current = 0;
    if (spacerRef.current) {
      spacerRef.current.style.height = "0px";
    }
  }, []);

  useLayoutEffect(() => {
    if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    scrollRafRef.current = null;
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
    lastTailHeightRef.current = null;
    recentAutoRunUntilRef.current = 0;
    prevTurnCountForSpacerRef.current = null;
    resetBottomSpacer();
    stopSlide();
    stopSmoothScroll();
    clearTurnJump();
    setAutoStick(true);
    setHasTailBelow(false);
    setActiveTurnId(null);
    setFindOpen(false);
    setFindQuery("");
    setFindTerm("");
    setFindMatchId(null);
    findOriginRef.current = null;
    findComposingRef.current = false;
    appliedFindTermRef.current = "";
    userScrolledUpRef.current = false;
  }, [sessionId, stopSlide, resetBottomSpacer, stopSmoothScroll, clearTurnJump]);

  useLayoutEffect(() => {
    recentAutoRunUntilRef.current = performance.now() + 700;
    if (isRunningInSession) return;
    stopSlide();
    lastGrowthAtRef.current = null;
    smoothedGapRef.current = null;
    answerHoldRef.current = null;
    anchoredAnswerKeyRef.current = null;
  }, [isRunningInSession, stopSlide]);

  const previousIndex = useRef<ReturnType<typeof indexChat> | undefined>(undefined);
  const index = useMemo(() => indexChat(linearEntries ?? [], previousIndex.current), [linearEntries]);
  useLayoutEffect(() => { previousIndex.current = index; }, [index]);
  const { toolResultMap, latestAssistantId, latestUserTurnId, turns: committedTurns, count: entryCount } = index;
  const turnUsageByEntryId = useMemo(() => visibleUsage(index, isRunningInSession), [index, isRunningInSession]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
      }
      clearTurnJump();
      stopSmoothScroll();
    };
  }, [clearTurnJump, stopSmoothScroll]);


  // 插话出现时即贴底，但当前回复仍归最后一个已入库的轮次，直至模型接手插话。
  const streamTurn = committedTurns[committedTurns.length - 1];
  const allTurnGroups = useMemo(
    () => withSteeringTurns(committedTurns, steeringQueue),
    [committedTurns, steeringQueue]
  );
  // 只延后历史轮的挂载。始终读取当前会话，切换期间也不能显示上一会话的正文。
  const pendingLimit = switching && history.sessionId ? SESSION_SWITCH_TURNS : history.limit;
  const turnLimit = aurora && !isRunningInSession && !pageId ? pendingLimit : undefined;
  // 超长会话保留末页和用户正在阅读的一页。跳到早期轮次无需挂载中间的全部历史。
  const pendingCount = allTurnGroups.length - committedTurns.length;
  const { visibleTurnGroups, earlierId, laterId, tailId } = useMemo(() => {
    const maxTurns = entryCount > LONG_SESSION_ENTRIES ? SESSION_SWITCH_TURNS : turnLimit;
    const { visible: tail } = windowTurnGroups(allTurnGroups, MAX_RENDERED_ENTRIES + pendingCount,
      maxTurns === undefined ? undefined : maxTurns + pendingCount);
    const tailStart = allTurnGroups.length - tail.length;
    const target = pageId ? allTurnGroups.findIndex((turn) => turn.id === pageId) : -1;
    const start = target < 0 ? tailStart : Math.min(target, tailStart);
    const end = Math.min(start + SESSION_SWITCH_TURNS, tailStart);
    return {
      visibleTurnGroups: start === tailStart ? tail : allTurnGroups.slice(start, end).concat(tail),
      earlierId: start > 0 ? allTurnGroups[Math.max(0, start - SESSION_SWITCH_TURNS)].id : undefined,
      laterId: end < tailStart ? allTurnGroups[end].id : undefined,
      tailId: tail[0]?.id,
    };
  }, [allTurnGroups, entryCount, pageId, pendingCount, turnLimit]);
  // 切走或主动展开时取消补齐。达到正常窗口后解除轮数限制，后续新消息沿用条目上限。
  useEffect(() => {
    if (!switching && !history.limit) return;
    const applyLimit = (limit?: number) => setHistory((current) =>
      current.sessionId === sessionId && current.pageId ? current : { sessionId, limit });
    if (!turnLimit || !earlierId || visibleTurnGroups.length < turnLimit || entryCount > LONG_SESSION_ENTRIES) {
      applyLimit();
      return;
    }
    const frame = requestAnimationFrame(() => applyLimit(turnLimit + SESSION_SWITCH_TURNS));
    return () => cancelAnimationFrame(frame);
  }, [sessionId, switching, history.limit, turnLimit, earlierId, entryCount, visibleTurnGroups.length]);
  const groupToolCalls = useAppStore((s) => s.groupToolCalls);

  const releaseAutoStick = useCallback(() => {
    autoStickRef.current = false;
    userScrolledUpRef.current = true;
    answerHoldRef.current = null;
    stopSlide();
    setAutoStick(false);
  }, [stopSlide]);

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    // Ctrl + 滚轮（含触控板捏合）交给 WebView 缩放，不代表用户向上读历史。
    if (e.ctrlKey) return;
    const el = e.currentTarget;
    if (el.scrollHeight <= el.clientHeight) return;
    // A wheel tick that a nested scroller can consume (streaming thinking area, code blocks,
    // tool output) scrolls that element only. Keep auto-stick for that tick; once the nested
    // scroll reaches its edge, the next tick targets the conversation and releases it.
    if (wheelTargetsNestedScroller(e.target, el, e.deltaY)) return;
    if (e.deltaY > 0) {
      reclaimIdleBottomSpacer(el, true);
      syncScrollIndicators(el);
      return;
    }
    // Only a real scroll-up counts; on short (non-scrollable) chats a wheel
    // tick must not drop auto-stick and flash the "jump to bottom" button.
    if (e.deltaY >= 0) return;
    // The wheel interrupts the smooth "back to bottom" animation.
    stopSmoothScroll();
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
    stopSmoothScroll();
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
    stopSmoothScroll();
    releaseAutoStick();
  };

  /** Current offset of the running WAAPI compositor glide, without reading computed styles. */
  const currentSlideOffset = useCallback((): number => {
    const slide = slideAnimRef.current;
    if (!slide) return 0;
    const progress = slide.anim.effect?.getComputedTiming().progress;
    return slide.offsetAt(progress ?? (slide.anim.pending ? 0 : 1));
  }, []);

  /**
   * Whether real conversation content sits below the visible reading area above the docked
   * composer. Excludes bottom spacer air and the compositor glide transform so neither blank
   * space nor the streaming animation can make the "back to bottom" hint appear.
   */
  const hiddenBelowComposer = useCallback((el: HTMLDivElement, slack = BOTTOM_SLACK_PX): boolean => {
    const content = contentRef.current;
    const footer = footerRef.current;
    if (!content || !footer) return hasHiddenTail(el, slack);
    const contentBottom = content.getBoundingClientRect().bottom - currentSlideOffset();
    return hasHiddenConversationTail(contentBottom, footer.getBoundingClientRect().top, slack);
  }, [currentSlideOffset]);

  /** 刷新上缘渐隐和回到底部提示。平滑滚动时只更新渐隐，避免提示重新闪现。 */
  const syncScrollIndicators = useCallback((el: HTMLDivElement) => {
    chatRootRef.current?.toggleAttribute("data-chat-scrolled", el.scrollTop > 1);
    if (smoothToBottomRef.current) return;
    const hidden = hiddenBelowComposer(el);
    setHasTailBelow((prev) => (prev === hidden ? prev : hidden));
  }, [hiddenBelowComposer]);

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
      const duration = slideDurationMs(smoothedGapRef.current, aurora);
      const slide = pixelAlignedSlide(nextSlideFrom(carried, movedPx), window.devicePixelRatio);
      if (!slide) return;
      const anim = content.animate(
        [
          { transform: `translateY(${slide.from}px)`, easing: slide.easing },
          { transform: "translateY(0px)" },
        ],
        {
          duration,
          easing: aurora ? "cubic-bezier(.33333,1,.66667,1)" : "cubic-bezier(0.215, 0.61, 0.355, 1)",
        }
      );
      // 从测量剩余位移的这一帧开始，避免每次重启动画都多停一帧。
      if (aurora && document.timeline.currentTime !== null) anim.startTime = document.timeline.currentTime;
      const state = { anim, offsetAt: slide.offsetAt };
      anim.onfinish = () => {
        if (slideAnimRef.current === state) slideAnimRef.current = null;
      };
      slideAnimRef.current = state;
    },
    [aurora, currentSlideOffset, stopSlide]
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
    // 已滚到页首时直接以顶部为锚，避免离屏历史轮展开到实际高度后把读者带离页首。
    if (autoStickRef.current || (aurora && el.scrollTop === 0)) {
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
  }, [aurora, currentSlideOffset]);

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
      const footerHeightPx = footerRef.current ? footerRef.current.getBoundingClientRect().height : 0;
      const trimmed = trimBottomSpacerOnIdleScroll({
        currentSpacerPx: bottomSpacerPxRef.current,
        contentHeight,
        footerHeightPx,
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
  const applyScrollReconciliation = useCallback(
    (mode: "auto" | "bottom" = "auto") => {
      const el = scrollRef.current;
      if (!el) return;
      // 上轮过程可能直到本次发送才收起，历史轮还会从估高切换为实高。
      // 只补偿当前轮及其下方流式区域的变化。两端共用整栏位移，取差即可抵消。
      const contentBox = contentRef.current?.getBoundingClientRect();
      const turn = currentTurnRef.current;
      const tailHeight = contentBox && turn ? contentBox.bottom - turn.getBoundingClientRect().top : null;
      const prevTailHeight = lastTailHeightRef.current;
      lastTailHeightRef.current = tailHeight;

      // A deliberate jump or smooth scroll owns the position until it settles.
      if (smoothToBottomRef.current || performance.now() < suppressAutoStickUntilRef.current) {
        const pending = captureScrollSnapshot();
        if (pending) scrollSnapshotRef.current = pending;
        return;
      }
      const next = captureScrollSnapshot();
      if (!next) return;
      // An explicit expand/fold owns the layout: the clicked row stays, the content
      // opens underneath it. Only automatic collapses are compensated.
      if (mode === "auto" && isUserLayoutIntent()) {
        const floor = Math.max(0, next.scrollHeight - next.clientHeight);
        // 手动展开短记录也要停止自动贴底，否则末帧会把整行拉走。
        // 流式跟随和“回到底部”提示仍使用原有容差。
        if (autoStickRef.current && hiddenBelowComposer(el, isRunningInSession ? BOTTOM_SLACK_PX : 1)) {
          releaseAutoStick();
        }
        scrollSnapshotRef.current = next;
        lastScrollTopRef.current = el.scrollTop;
        lastFloorRef.current = floor;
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
      if (mode === "auto" && prev && prevTailHeight !== null && tailHeight !== null) {
        const prevSpacer = bottomSpacerPxRef.current;
        // 已有占位会在最终回复写入时被消耗，紧接着的过程折叠仍需补回这部分高度。
        // 没有占位时保持最终回复贴底，避免收尾时创建新留白。
        const absorbCollapse = isRunningInSession ||
          (prevSpacer > 0 && performance.now() < recentAutoRunUntilRef.current);
        const spacerAdj = adjustBottomSpacerForAutoCollapse({
          currentSpacerPx: prevSpacer,
          prevContentHeight: prevTailHeight,
          nextContentHeight: tailHeight,
          prevScrollHeight: prev.scrollHeight,
          nextScrollHeight: next.scrollHeight,
          clientHeight: next.clientHeight,
          footerHeightPx: footerRef.current ? footerRef.current.getBoundingClientRect().height : 0,
          autoStick: autoStickRef.current,
          absorbCollapse,
        });
        if (spacerAdj.nextSpacerPx !== prevSpacer) {
          bottomSpacerPxRef.current = spacerAdj.nextSpacerPx;
          if (spacerRef.current) {
            spacerRef.current.style.height = `${spacerAdj.nextSpacerPx}px`;
          }
          next.scrollHeight = spacerAdj.nextEffectiveScrollHeight;
          if (spacerAdj.nextSpacerPx > prevSpacer) {
            // 占位抵消了折叠高度，总高度不变时也要停止上一次增长的滑动。
            stopSlide();
            if (el.scrollTop < prev.scrollTop - 0.5) {
              clampedRestoreTarget = Math.min(
                prev.scrollTop,
                Math.max(0, next.scrollHeight - next.clientHeight)
              );
            }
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
        return;
      }
      let target: number | null = clampedRestoreTarget;
      let sticking = false;
      if (target !== null) {
        sticking = autoStickRef.current;
      } else if (mode === "bottom") {
        target = bottomScrollTop(next);
        sticking = true;
      } else if (autoStickRef.current && !userScrolledUpRef.current) {
        const floor = bottomScrollTop(next);
        if (!prev) {
          target = floor;
          sticking = true;
        } else {
          const plan = planScrollCorrection(prev, next, { autoStick: true });
          if (plan.kind !== "hold") {
            target = plan.top;
            sticking = plan.kind === "stick";
          } else if (floor - el.scrollTop > 1) {
            target = floor;
            sticking = true;
          }
        }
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
        grewPx: tailHeight !== null && prevTailHeight !== null ? Math.min(grew, tailHeight - prevTailHeight) : grew,
        restoredClamp: clampedRestoreTarget !== null,
      });

      if (mode === "bottom" || grew < -0.5 || (moved < -0.5 && clampedRestoreTarget === null)) {
        stopSlide();
      } else if (
        sticking &&
        !isSendFlightLocked() &&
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
      hiddenBelowComposer,
      isRunningInSession,
      releaseAutoStick,
      startSlide,
      stopSlide,
      streamAnswerPart,
      streamingEntryId,
    ]
  );

  /**
   * Corrects the scroll position, then re-derives the "back to bottom" hint from where the
   * reader actually ended up.
   *
   * Layout changes that never fire a scroll event (growth, collapses, a resized viewport) move
   * the floor, so the hint is refreshed on every pass. Reading it *after* the correction is
   * deliberate: reading it before would report the pre-correction distance and flash the hint
   * for a frame whenever content grew while the reader was following the stream.
   */
  const reconcileScroll = useCallback(
    (mode: "auto" | "bottom" = "auto") => {
      const el = scrollRef.current;
      if (!el) return;
      applyScrollReconciliation(mode);
      syncScrollIndicators(el);
    },
    [applyScrollReconciliation, syncScrollIndicators]
  );

  // The spacer exists to keep prose steady while thinking blocks collapse mid-run.
  // Once the run is over nothing grows into it, so it would just leave the last message
  // floating above a screen of dead air until the reader happens to scroll. Release it
  // automatically through the same idle-trim path used by manual scrolling, after
  // collapses settle and only while the reader is still pinned to the bottom.
  useEffect(() => {
    if (isRunningInSession) return;
    let cancelled = false;
    let attempts = 0;
    let timer: number | null = null;
    const attempt = () => {
      timer = null;
      if (cancelled) return;
      // Collapse animations own the layout for a beat; releasing early would fight them.
      if (isCollapseBusy() && attempts < 12) {
        attempts += 1;
        timer = window.setTimeout(attempt, 160);
        return;
      }
      // Someone reading history must never have the layout move under them.
      if (!autoStickRef.current || userScrolledUpRef.current) return;
      const el = scrollRef.current;
      if (el) reclaimIdleBottomSpacer(el, true);
    };
    timer = window.setTimeout(attempt, 760);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [isRunningInSession, reclaimIdleBottomSpacer]);

  const handleScroll = () => {
    // 极光正文逐帧换行时，思考块收起造成的滚动上限可能在下一帧前又增高。
    // 只在浏览器已将贴底位置向上夹紧时立即校正，避免误判为读者上滚。
    const scroller = scrollRef.current;
    if (
      aurora && scroller && autoStickRef.current && isCollapseBusy() &&
      scroller.scrollTop < lastScrollTopRef.current - 1 &&
      scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 1.5
    ) {
      reconcileScroll();
      return;
    }
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = scrollRef.current;
      if (!el) return;
      // WebView2 缩放时的亚像素取整会先触发 scroll、后通知 ResizeObserver。
      // 在滚动处理覆盖旧快照前，先按原来的贴底或阅读锚点校正新视口。
      const snapshot = scrollSnapshotRef.current;
      if (snapshot && snapshot.clientHeight !== el.clientHeight && Math.abs(snapshot.scrollTop - el.scrollTop) < 1.5) {
        reconcileScroll();
        return;
      }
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
      syncScrollIndicators(el);

      // Shrink-clamping by the browser when content collapses near the bottom is not
      // a user scroll-up; any other upward scroll (wheel, scrollbar drag, touch, key) is.
      const shrankToClamp = floor < prevFloor - 0.5 && el.scrollTop >= floor - 1.5;
      if (!wasProgrammatic && !shrankToClamp && movedUp && !suppressed && !smoothToBottomRef.current) {
        userScrolledUpRef.current = true;
        answerHoldRef.current = null;
        stopSlide();
      }

      if (smoothToBottomRef.current && distance < 4) {
        stopSmoothScroll();
        // Landed early: the position now decides whether the hint belongs on screen.
        syncScrollIndicators(el);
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
            : distance < BOTTOM_SLACK_PX || (autoStickRef.current && !movedUp);
      if (stick) userScrolledUpRef.current = false;
      autoStickRef.current = stick;
      setAutoStick(stick);

      // At the bottom, the latest turn is what the user is looking at even
      // though its top may be far below the viewport's top threshold.
      if (!suppressed && distance < BOTTOM_SLACK_PX) {
        if (!wasProgrammatic && !shrankToClamp) {
          scrollSnapshotRef.current = captureScrollSnapshot();
        }
        if (sessionId && stick) readingPositions.delete(sessionId);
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
      let turnOffset = 0;
      for (const node of turnEls) {
        const rect = node.getBoundingClientRect();
        if (rect.top - containerTop <= 180) {
          bestId = node.dataset.turnId || null;
          turnOffset = rect.top - containerTop;
        } else {
          break;
        }
      }
      // 跳转发出的 scroll 可能早于离屏轮次展开，不要拿占位高度重选阅读锚点。
      if (!aurora || !wasProgrammatic) {
        const anchor = pickReadingAnchor(contentRef.current, containerTop);
        if (anchor) scrollAnchorRef.current = anchor;
      }
      // The reader scrolled: their position is the new baseline for the next layout pass.
      if (!wasProgrammatic && !shrankToClamp) {
        scrollSnapshotRef.current = captureScrollSnapshot();
      }
      if (bestId && !(suppressed && wasProgrammatic)) {
        setActiveTurnId(bestId);
        if (!stick && !wasProgrammatic) rememberReading(sessionId, bestId, turnOffset);
      }
      if (!suppressed && shrankToClamp) {
        reconcileScroll("auto");
      }
    });
  };

  // Session switch / first paint / new user turn: land on the newest message. Sending a
  // message always returns to the bottom even when the reader was up in history.
  // `reconcileScroll` identity updates or optimistic-ID swaps mid-turn stay in `"auto"`
  // mode so automatic collapse spacer absorption stays intact.
  const landedSessionRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!scrollRef.current) {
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
      if (sessionId) readingPositions.delete(sessionId);
      resetBottomSpacer();
      suppressAutoStickUntilRef.current = 0;
      stopSmoothScroll();
      answerHoldRef.current = null;
      autoStickRef.current = true;
      userScrolledUpRef.current = false;
      setAutoStick(true);
      setHasTailBelow(false);
      reconcileScroll("bottom");
    } else if (isInitialSessionLanding) {
      reconcileScroll(autoStickRef.current ? "bottom" : "auto");
    } else {
      reconcileScroll("auto");
    }
    if (latestUserTurnId && (isInitialSessionLanding || isNewUserPromptTurn || autoStickRef.current)) {
      setActiveTurnId(latestUserTurnId);
    }
  }, [
    sessionId,
    latestUserTurnId,
    visibleTurnGroups,
    reconcileScroll,
    resetBottomSpacer,
    stopSmoothScroll,
  ]);

  // 轮次切换在上方同步校正；子树内容变化只在尺寸真正改变时校正。
  const reconcileRef = useRef(reconcileScroll);
  useLayoutEffect(() => {
    reconcileRef.current = reconcileScroll;
  }, [reconcileScroll]);

  // Layout changes that arrive outside a ChatView commit go through the same
  // reconciliation. This is the common case: a thinking block collapsing or a
  // tool group folding is local state in a child, so ChatView never re-renders
  // and only a size observer can catch the height change before paint.
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el) return;
    const observer = new ResizeObserver((changes) => {
      const dock = changes.find(({ target }) => target === footerRef.current);
      if (dock) {
        chatRootRef.current?.style.setProperty("--chat-dock-height", `${dock.borderBoxSize[0].blockSize}px`);
      }
      // 跳转后视口附近的历史轮会从占位变为实际高度，首帧的 rAF 可能早于这次布局。
      if (performance.now() < suppressAutoStickUntilRef.current) turnLandingRef.current?.align();
      reconcileRef.current();
    });
    observer.observe(el);
    if (content) observer.observe(content);
    if (footerRef.current) observer.observe(footerRef.current);

    // 只跟踪增删的直接子节点，不在 DOM 写入后的微任务中强制刷新布局。
    const mutations = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.removedNodes) if (node instanceof Element) observer.unobserve(node);
        for (const node of record.addedNodes) if (node instanceof Element) observer.observe(node);
      }
    });
    if (content) {
      for (const child of content.children) observer.observe(child);
      mutations.observe(content, { childList: true });
    }

    return () => {
      observer.disconnect();
      mutations.disconnect();
    };
  }, [sessionId]);

  const closeFind = () => {
    clearTurnJump();
    setFindOpen(false);
    setFindQuery("");
    setFindTerm("");
    setFindMatchId(null);
    appliedFindTermRef.current = "";
    findComposingRef.current = false;
    const origin = findOriginRef.current;
    findOriginRef.current = null;
    (origin?.isConnected && origin !== document.body ? origin : scrollRef.current)?.focus({ preventScroll: true });
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (sessionId) readingPositions.delete(sessionId);
    if (findOpen) closeFind();
    else clearTurnJump();
    if (document.activeElement?.closest(".pragent-dock-jump")) el.focus({ preventScroll: true });
    suppressAutoStickUntilRef.current = 0;
    autoStickRef.current = true;
    userScrolledUpRef.current = false;
    answerHoldRef.current = null;
    setActiveTurnId(latestUserTurnId);
    // The hint goes away because the reader acted on it; the position only catches up later.
    setHasTailBelow(false);
    if (!isCollapseBusy()) {
      resetBottomSpacer();
    }
    setAutoStick(true);
    stopSmoothScroll();
    const target = el.scrollHeight - el.clientHeight;
    if (Math.abs(target - el.scrollTop) < 4 || isMotionReduced()) {
      reconcileScroll("bottom");
      return;
    }
    el.scrollTo({ top: target, behavior: "smooth" });
    smoothToBottomRef.current = window.setTimeout(() => {
      smoothToBottomRef.current = undefined;
      if (autoStickRef.current) reconcileScroll("bottom");
      // The animation is over: from here the hint follows the position again.
      syncScrollIndicators(el);
    }, 450);
  };

  const scrollTurnIntoView = useCallback((target: HTMLElement, { entryId, query, offset: savedOffset, landing, sidebar }: TurnJump) => {
    const el = scrollRef.current;
    if (!el) return;
    const selector = landing?.thinkingKey ? `[data-thinking-key="${CSS.escape(landing.thinkingKey)}"]`
      : landing?.resultId ? `[data-tool-result="${CSS.escape(landing.resultId)}"]`
      : landing ? `[data-message-id="${CSS.escape(landing.sourceId)}"]` : null;
    let range: Range | null = null;
    target.setAttribute("data-turn-landing", query ? "find" : "jump");
    const timer = query && !sidebar ? null : window.setTimeout(clearTurnJump, 3000);
    setActiveTurnId(entryId);

    // 只滚动对话区域。命中文字时留一行上下文，否则让该轮提问作为落点。
    let landedTop = el.scrollTop;
    const align = () => {
      if (Math.abs(el.scrollTop - landedTop) > 1 || !target.isConnected) return;
      const box = el.getBoundingClientRect();
      const turnTop = target.getBoundingClientRect().top;
      const body = selector ? target.querySelector<HTMLElement>(selector) : target;
      if (query && body && (!range || range.collapsed)) {
        range = findRenderedMatch(body, query);
        if (range) {
          const stream = range.startContainer.parentElement?.closest<HTMLElement>(".pragent-tool-stream, .dsh-thinking-scroll");
          if (stream) stream.scrollTop += range.getBoundingClientRect().top - stream.getBoundingClientRect().top - 28;
          if ("highlights" in CSS) {
            CSS.highlights.set(FIND_HIGHLIGHT, new Highlight(range));
            target.setAttribute("data-turn-text-match", "");
          }
        }
      }
      // 过程栏和日志区各自滚动；先露出栏内命中，再计算外层会话的落点。
      const column = body?.closest<HTMLElement>(".dsh-process-column-body");
      if (body && column) {
        const hit = range?.getClientRects()[0] ?? body.getBoundingClientRect();
        const bounds = column.getBoundingClientRect();
        if (hit.top < bounds.top + 12 || hit.bottom > bounds.bottom - 12) {
          column.scrollTop += hit.top - bounds.top - 32;
        }
      }
      const line = range?.getClientRects()[0];
      const anchorTop = body?.getBoundingClientRect().top ?? turnTop;
      const landingTop = line && line.top - turnTop >= FIND_LINE_CONTEXT
        ? line.top - FIND_LINE_CONTEXT : anchorTop - (savedOffset ?? TURN_LANDING_INSET);
      const offset = landingTop - box.top;
      if (Math.abs(offset) >= 1) el.scrollTo({ top: el.scrollTop + offset, behavior: "instant" });
      if (!query && sessionId) {
        if (el.scrollHeight - el.clientHeight - el.scrollTop < 4) readingPositions.delete(sessionId);
        else rememberReading(sessionId, entryId, turnTop - box.top - (el.scrollTop - landedTop));
      }
      landedTop = el.scrollTop;
      writtenScrollTopRef.current = landedTop;
      // 离屏历史的实际高度可能在跳转保护期结束后才就绪，仍以用户选中的轮次为锚。
      scrollAnchorRef.current = aurora ? target : pickReadingAnchor(contentRef.current, box.top) ?? target;
      scrollSnapshotRef.current = captureScrollSnapshot();
      syncScrollIndicators(el);
    };
    turnLandingRef.current = { target, timer, align };
    align();
    // 展开早期历史的那一帧可能还在更新布局，重查一次落点。
    jumpRafRef.current = requestAnimationFrame(() => {
      jumpRafRef.current = null;
      align();
    });
  }, [aurora, captureScrollSnapshot, clearTurnJump, sessionId, syncScrollIndicators]);

  const { matches: findMatches, pending: searching, groups: searchGroups } = useTurnSearch(allTurnGroups, findTerm, findOpen, sessionId);

  // 避免流式输出或查找框输入导致导航重建整段历史的刻度。
  const handleJumpTurn = useCallback((entryId: string, query?: string, offset?: number, exactId?: string) => {
    clearTurnJump();
    stopSmoothScroll();
    suppressAutoStickUntilRef.current = performance.now() + 800;
    releaseAutoStick();
    const turn = query || exactId ? searchGroups.find((group) => group.id === entryId) : null;
    const landing = turn && locateSearchEntry(turn.entries, query ?? "", exactId);
    const jump: TurnJump = { entryId, query, offset, landing: landing ?? undefined, sidebar: !!exactId };
    const target = contentRef.current?.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(entryId)}"]`);
    if (target && !landing) {
      scrollTurnIntoView(target, jump);
    } else {
      pendingJumpRef.current = jump;
      if (landing) setSearchJump(jump);
      if (!target) setHistory({ sessionId, pageId: entryId });
    }
  }, [clearTurnJump, scrollTurnIntoView, searchGroups, sessionId, releaseAutoStick, stopSmoothScroll]);
  const findMatchSet = useMemo<ReadonlySet<string>>(() => new Set<string>(findMatches), [findMatches]);
  const findMatchIndex = findMatchId === null ? -1 : findMatches.indexOf(findMatchId);
  const selectTurn = useCallback((entryId: string) => {
    const isMatch = findMatchSet.has(entryId);
    setFindMatchId(isMatch ? entryId : null);
    handleJumpTurn(entryId, isMatch ? findTerm : undefined);
  }, [findMatchSet, findTerm, handleJumpTurn]);

  useLayoutEffect(() => {
    if (!findOpen || searching || appliedFindTermRef.current === findTerm) return;
    appliedFindTermRef.current = findTerm;
    const id = findMatches[findMatches.length - 1] ?? null;
    setFindMatchId(id);
    if (id) handleJumpTurn(id, findTerm);
    else clearTurnJump();
  }, [findOpen, searching, findTerm, findMatches, handleJumpTurn, clearTurnJump]);

  useEffect(() => {
    if (!sessionId) return;
    const onFindKey = (e: KeyboardEvent) => {
      if (useAppStore.getState().activeMainView !== "chat") return;
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        const activeEl = document.activeElement as HTMLElement | null;
        if (activeEl?.closest(".xterm") || document.querySelector('[aria-modal="true"]')) return;
        e.preventDefault();
        if (!activeEl?.closest(".pragent-find-bar")) findOriginRef.current = activeEl;
        setFindOpen(true);
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
      }
    };
    window.addEventListener("keydown", onFindKey);
    return () => window.removeEventListener("keydown", onFindKey);
  }, [sessionId]);

  const stepFindMatch = (delta: 1 | -1) => {
    const count = findMatches.length;
    if (!count) return;
    const base = findMatchIndex < 0 && delta < 0 ? 0 : findMatchIndex;
    const id = findMatches[(base + delta + count) % count];
    if (id) selectTurn(id);
  };

  useLayoutEffect(() => {
    const jump = pendingJumpRef.current;
    if (!jump || (jump.landing && jump !== searchJump)) return;
    const target = contentRef.current?.querySelector<HTMLElement>(
      `[data-turn-id="${CSS.escape(jump.entryId)}"]`
    );
    if (!target) return;
    pendingJumpRef.current = null;
    scrollTurnIntoView(target, jump);
  }, [visibleTurnGroups, scrollTurnIntoView, searchJump]);

  // 显式搜索跳转优先；历史被撤回时不使用失效的轮次锚点。
  const restoredSession = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (restoredSession.current === sessionId) return;
    restoredSession.current = sessionId;
    if (!sessionId || searchTarget) return;
    const saved = readingPositions.get(sessionId);
    if (!saved) return;
    if (!committedTurns.some((turn) => turn.id === saved.entryId)) {
      readingPositions.delete(sessionId);
      return;
    }
    handleJumpTurn(saved.entryId, undefined, saved.offset);
  }, [sessionId, searchTarget, committedTurns, handleJumpTurn]);

  useEffect(() => {
    if (!searchTarget) return;
    // Wait for the session reset and its initial bottom scroll before jumping.
    const frame = requestAnimationFrame(() => {
      if (useAppStore.getState().sessionSearchTarget !== searchTarget) return;
      useAppStore.setState({ sessionSearchTarget: null });
      if (searchTarget.sessionId !== sessionId) return;
      const turn = allTurnGroups.find((group) =>
        group.entries.some((entry) => entry.id === searchTarget.entryId)
      );
      if (turn) handleJumpTurn(turn.id, searchTarget.query, undefined, searchTarget.entryId);
    });
    return () => cancelAnimationFrame(frame);
  }, [searchTarget, sessionId, allTurnGroups, handleJumpTurn]);

  return (
    <div ref={chatRootRef} {...dropZoneHandlers} data-find-open={findOpen || undefined} className="pragent-chat-body relative flex-1 min-h-0 min-w-0 flex flex-col">
      {dragOverlay}
      {findOpen && (
        <div
          role="search"
          aria-label={t("chat.findPlaceholder")}
          onKeyDown={(e) => {
            if (e.key !== "Escape" || findComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
            e.preventDefault();
            e.stopPropagation();
            closeFind();
          }}
          className="pragent-find-bar pragent-search-field"
        >
          <Search aria-hidden="true" />
          <input
            ref={findInputRef}
            aria-label={t("chat.findPlaceholder")}
            type="text"
            value={findQuery}
            onChange={(e) => {
              const value = e.target.value;
              setFindQuery(value);
              if (!findComposingRef.current) setFindTerm(value.trim().toLowerCase());
            }}
            onCompositionStart={() => { findComposingRef.current = true; }}
            onCompositionEnd={(e) => {
              findComposingRef.current = false;
              setFindTerm(e.currentTarget.value.trim().toLowerCase());
            }}
            onKeyDown={(e) => {
              if (findComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                stepFindMatch(e.shiftKey ? -1 : 1);
              }
            }}
            placeholder={t("chat.findPlaceholder")}
          />
          <span
            role="status"
            className="pragent-find-count font-mono tabular-nums"
            data-found={findMatchIndex >= 0 || undefined}
            aria-label={findMatchIndex >= 0 ? t("chat.findMatchCount", { index: findMatchIndex + 1, total: findMatches.length }) : undefined}
          >
            {!findTerm ? "" : searching ? "…" : findMatches.length === 0 ? t("chat.findNoMatch")
              : findMatchIndex < 0 ? t("chat.findTotal", { total: findMatches.length })
              : `${findMatchIndex + 1}/${findMatches.length}`}
          </span>
          <button
            type="button"
            disabled={findMatches.length === 0}
            onClick={() => stepFindMatch(-1)}
            title={t("chat.findPrev")}
            aria-label={t("chat.findPrev")}
            className="pragent-dismiss disabled:opacity-40 disabled:cursor-default"
          >
            <ChevronUp className="size-[15px]" />
          </button>
          <button
            type="button"
            disabled={findMatches.length === 0}
            onClick={() => stepFindMatch(1)}
            title={t("chat.findNext")}
            aria-label={t("chat.findNext")}
            className="pragent-dismiss disabled:opacity-40 disabled:cursor-default"
          >
            <ChevronDown className="size-[15px]" />
          </button>
          <button
            type="button"
            onClick={closeFind}
            title={t("chat.findClose")}
            aria-label={t("chat.findClose")}
            className="pragent-dismiss"
          >
            <X className="size-[14px]" />
          </button>
        </div>
      )}
      {sessionId && <ActivityRail key={`activity:${sessionId}`} sessionId={sessionId} running={isRunningInSession} />}
      {sessionId && (
        <TurnNavigator
          key={sessionId}
          turns={committedTurns}
          activeTurnId={activeTurnId}
          findMatches={findMatchSet}
          onSelectTurn={selectTurn}
        />
      )}
      <ChatWidthResizeHandles
        containerRef={chatRootRef}
        scrollRef={scrollRef}
        contentRef={contentRef}
        footerRef={footerRef}
      />
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onPointerDown={handlePointerDown}
        onKeyDown={handleKeyDown}
        tabIndex={-1}
        className="pragent-chat-scroll relative flex flex-1 min-w-0 overflow-y-auto flex-col [overflow-anchor:none]"
      >

        {/* Clip vertical compositor slide overflow so `translateY(+N)` never inflates scrollHeight */}
        <div className="flex-1 min-w-0 flex flex-col [overflow-y:clip]">
          <div
            ref={contentRef}
            data-chat-content="true"
            onTransitionEnd={(event) => {
              // 收起末帧先补齐占位，避免下一帧读取到浏览器临时夹紧的滚动位置。
              if (isRunningInSession && event.propertyName === "grid-template-rows" &&
                  event.target instanceof HTMLElement && event.target.matches('.dsh-collapse[data-open="false"]')) {
                reconcileScroll();
              }
            }}
            className="mx-auto w-full min-w-0 max-w-[var(--dsh-chat-content-width)] pt-4 pb-6"
          >
          {worktreeNotice}
          {earlierId && (
            <div className="mb-3 flex justify-center">
              <button
                type="button"
                onClick={() => handleJumpTurn(earlierId)}
                className="rounded-full border border-bd-subtle bg-surface px-3 py-1 text-[11px] text-tx-muted hover:text-tx-primary"
              >
                {t("chat.earlierTurns")}
              </button>
            </div>
          )}
          {!streamTurn && <StreamingTurnSection hideThinking={hideThinking} />}
          {visibleTurnGroups.flatMap((turn) => {
            const isCurrent = turn === streamTurn;
            const row = (
              <ChatTurn
                key={turn.id}
                landing={searchJump?.entryId === turn.id ? searchJump.landing : undefined}
                entries={turn.entries}
                toolResultMap={toolResultMap}
                usageByEntryId={turnUsageByEntryId}
                latestAssistantId={isCurrent ? latestAssistantId : undefined}
                running={isRunningInSession && isCurrent}
                isLatestTurn={isCurrent}
                turnRef={isCurrent ? currentTurnRef : undefined}
                // 主动展开末轮时立即固定阅读位置，慢帧下动画可能晚于点击保护期才启动。
                onExpandProcess={isCurrent ? releaseAutoStick : undefined}
                onMergeChange={isCurrent && isRunningInSession && groupToolCalls ? reconcileScroll : undefined}
                hideThinking={hideThinking}
              />
            );
            if (!laterId || turn.id !== tailId) return row;
            return [
              <div key="history-gap" className="my-3 flex justify-center">
                <button
                  type="button"
                  onClick={() => handleJumpTurn(laterId)}
                  className="rounded-full border border-bd-subtle bg-surface px-3 py-1 text-[11px] text-tx-muted hover:text-tx-primary"
                >
                  {t("chat.laterTurns")}
                </button>
              </div>,
              row,
            ];
          })}

          <ChatStatusBanners key={sessionId} />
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
        <div ref={footerRef} className="sticky bottom-0 z-30 mt-auto min-w-0 dsw-composer-seat pt-[44px] pb-3.5">
          <AuroraWaveBackdrop />
          <div className="relative mx-auto w-full min-w-0 max-w-[var(--dsh-composer-card-max-width)]">
            <div className="pragent-dock-strip pointer-events-none absolute bottom-full inset-x-0 z-10 mb-[6px]">
              <div className="pragent-dock-actions">
                <ComposerGitBadge />
                <StickyRunningStatus visible={isRunningInSession && autoStick} />
                <ScrollToBottomPill visible={hasTailBelow} isRunning={isRunningInSession} onClick={scrollToBottom} />
              </div>
            </div>
            <div
              data-composer-context-tray="true"
              className="mb-2 overflow-hidden rounded-[var(--ui-radius-composer)] border border-bd-subtle bg-elevated/95 divide-y divide-bd-subtle/75 dsw-shadow-card transition-opacity duration-300 [&:has(>[data-plugin-panels-collapsed='true'])]:hidden empty:hidden [&:has(>*:only-child[data-fading='true'])]:opacity-0"
            >
              <PluginPanels
                placement="chat-dock"
                sessionId={sessionId}
                className="min-w-0"
                panelClassName="min-w-0"
                defaultHeight={40}
              />
              <TodoDock />
            </div>
            {worktreeUnavailable && <QueueBanner />}
            {hasPendingQuestion && !worktreeUnavailable && <div ref={setQuestionQueueHost} className="empty:hidden" />}
            {/* Keep the Composer mounted while a question is pending: steering/follow-up
                queueing and its recovery rely on the composer being usable mid-run. It stays
                visually hidden so a collapsed question bar never exposes it behind the card. */}
            <div className={hasPendingQuestion ? "pointer-events-none absolute inset-x-0 bottom-0 z-0 opacity-0" : undefined}>
              {worktreeUnavailable ? (
                <GoalBanner />
              ) : (
                <Composer
                  variant="inline"
                  topSlot={
                    <>
                      <GoalBanner attached />
                      <QueueBanner host={hasPendingQuestion ? questionQueueHost : null} />
                    </>
                  }
                />
              )}
            </div>
            <div className="relative z-10 empty:hidden">
              {hasPendingQuestion && <React.Suspense fallback={null}><UserQuestionCard /></React.Suspense>}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

const ChatStatusBanners: React.FC = memo(() => {
  const { t } = useI18n();
  const liveInlineBash = useSessionLive((s) => s.liveInlineBash);
  const isCompacting = useSessionStore((s) => s.isCompacting);
  const compactionStartedAt = useSessionStore((s) => s.compactionStartedAt);
  const compactionProgress = useSessionStore((s) => s.compactionProgress);
  const retryInfo = useSessionStore((s) => s.retryInfo);
  const reviewing = useSessionStore((s) => Boolean(s.pendingPlanReview));
  const approving = useSessionStore((s) => Boolean(s.pendingToolApproval));
  const lastRunId = useSessionStore((s) =>
    s.current ? s.runStates[s.current.sessionId]?.runId : null
  );
  const lastError = useSessionStore((s) => s.lastError);
  const session = useSessionStore((s) => s.current);
  const status = useSessionStore((s) => s.lastRunStatus);
  const busy = useSessionStore((s) => s.isRunning || !!(s.current && s.activeRunSessionIds[s.current.sessionId]));
  const errorKind = useSessionStore((s) => s.current && s.runStates[s.current.sessionId]?.lastErrorKind);
  const clearError = useSessionStore((s) => s.clearError);
  const [dismissed, setDismissed] = useState<DisplayEntry>();
  const tail = session?.linearEntries[session.linearEntries.length - 1];
  const blocked = busy || isCompacting || !!retryInfo;
  const recovery = useMemo(() => session && !blocked && (!dismissed || dismissed !== tail || lastError || status === "error")
    ? sessionRecovery(session, status) : null, [session, blocked, dismissed, tail, lastError, status]);
  const retryablePromptId = recovery && "retryId" in recovery ? recovery.retryId : undefined;
  const failed = !!lastError || recovery?.reason === "error";
  const warnings = session?.loadWarnings;
  const unknown = session?.hasUnknownToolOutcomes;
  const detail = lastError || (recovery && "detail" in recovery && recovery.detail);
  const handleRetryLastPrompt = () => {
    const state = useSessionStore.getState();
    if (!retryablePromptId || !state.current || state.current !== session || state.isRunning ||
        state.activeRunSessionIds[state.current.sessionId] || state.isCompacting || state.retryInfo) return;
    const latest = sessionRecovery(state.current, state.lastRunStatus);
    if (!latest || !("retryId" in latest) || latest.retryId !== retryablePromptId) return;
    if (failed) clearError();
    void state.retryPrompt(retryablePromptId).catch((err) => {
      console.error("Failed to retry prompt:", err);
    });
  };

  return (
    <>
      {liveInlineBash && (
        <div className="my-4 rounded-2xl border border-bd-subtle bg-surface overflow-hidden">
          <div className="flex items-center justify-between gap-2 px-3.5 py-2 border-b border-bd-divider bg-sidebar/60">
            <div className="flex items-center gap-2 min-w-0">
              <RefreshCw className="w-3.5 h-3.5 animate-spin text-accent shrink-0" />
              <span className="rounded-md bg-accent-subtle px-1.5 py-0.5 font-mono text-[11px] font-semibold text-accent shrink-0">
                {liveInlineBash.excludeFromContext ? "!!" : "!"}
              </span>
              <code className="text-xs font-mono text-tx-primary truncate">
                {liveInlineBash.command}
              </code>
            </div>
            <span className="text-[11px] text-tx-muted shrink-0">{t("bash.running")}</span>
          </div>
          {liveInlineBash.output && (
            <pre className="max-h-72 overflow-auto p-3 font-mono text-[11.5px] leading-relaxed text-tx-secondary whitespace-pre-wrap break-words">
              {liveInlineBash.output}
            </pre>
          )}
        </div>
      )}

      <React.Suspense fallback={null}>
        {reviewing && <PlanReviewCard />}
        {approving && <ToolApprovalCard />}
      </React.Suspense>

      {isCompacting && (
        <CompactionStatusCard
          startedAt={compactionStartedAt}
          progress={compactionProgress}
        />
      )}

      {retryInfo && (
        <div role="status" data-tone="warning" className="pragent-run-notice my-2 flex items-center gap-2 text-xs">
          <RefreshCw aria-hidden="true" className="size-3.5 shrink-0 animate-spin" />
          <span>{t("chat.retrying", retryInfo)}</span>
        </div>
      )}

      {(unknown || !!warnings?.length) && (
        <div className="pragent-run-notice my-2 space-y-1 text-xs" data-tone="warning" data-recovery="history">
          {unknown && <p role="status">{t("chat.unknownToolOutcomes")}</p>}
          {!!warnings?.length && (
            <details>
              <summary className="cursor-pointer font-medium">{t("chat.loadWarning", { count: warnings.length })}</summary>
              <ul className="mt-1 max-h-32 overflow-auto break-all text-tx-secondary">
                {warnings.map((warning, i) => <li key={i}>{warning}</li>)}
              </ul>
            </details>
          )}
          {unknown && !session?.worktreeUnavailable && session?.cwd && (
            <button type="button" className="font-medium underline" onClick={() => useAppStore.getState().setActiveMainView("changes")}>
              {t("chat.recovery.review")}
            </button>
          )}
        </div>
      )}
      {(failed || recovery) && (
        <div
          tabIndex={-1}
          data-task-reminder={failed && lastRunId ? taskReminderKey({ kind: "failure", id: lastRunId }) : undefined}
          data-recovery={recovery?.reason}
          data-tone={failed ? "error" : "warning"}
          className="pragent-run-notice pragent-animate-popover my-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs"
        >
          <div role={failed ? "alert" : "status"} className="flex min-w-0 flex-[1_1_18rem] items-start gap-2">
            <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <div className="min-w-0 whitespace-pre-wrap wrap-anywhere">
              {failed && errorKind && <p className="font-medium">{t(`chat.failure.${errorKind}`)}</p>}
              {detail || (recovery ? t(`chat.recovery.${recovery.reason}`) : t("chat.runFailed"))}
            </div>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {retryablePromptId && (
              <button
                type="button"
                onClick={handleRetryLastPrompt}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md bg-current/10 px-2.5 text-xs font-medium hover:bg-current/15"
              >
                <RotateCcw aria-hidden="true" className="size-3" />
                <span>{t("app.retry")}</span>
              </button>
            )}
            {!failed && !retryablePromptId && !session?.worktreeUnavailable && (
              <button type="button" onClick={focusComposer} className="px-2 font-medium hover:underline">{t("chat.recovery.write")}</button>
            )}
            <button
              type="button"
              onClick={() => {
                setDismissed(tail);
                if (failed) clearError();
              }}
              className="rounded-md px-2 text-xs text-tx-secondary hover:bg-hover hover:text-tx-primary"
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
    <div className={visible ? "pragent-dock-jump flex min-w-0" : "hidden"}>
      <Tooltip content={label}>
        <button
          type="button"
          onClick={onClick}
          tabIndex={visible ? 0 : -1}
          aria-hidden={!visible}
          aria-label={visible ? t("chat.scrollToBottom") : undefined}
          aria-description={visible && label !== t("chat.scrollToBottom") ? label : undefined}
          className={`pragent-scroll-pill flex min-w-[28px] min-h-[28px] items-center gap-1.5 rounded-full bg-elevated dsw-shadow-popover transition-colors cursor-pointer ${
            hasAction
              ? "h-8 border border-warning/40 px-2.5 text-[11px] font-medium text-warning hover:bg-hover-solid"
              : isRunning
                ? "h-8 border border-bd-subtle px-2.5 text-[11px] font-medium text-tx-secondary hover:bg-hover-solid hover:text-tx-primary"
                : "pragent-scroll-pill-idle h-8 justify-center border border-bd-subtle px-2.5 text-[11px] font-medium text-tx-secondary hover:bg-hover-solid hover:text-tx-primary"
          } ${visible ? "pointer-events-auto" : "pointer-events-none"}`}
        >
          {hasAction && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-warning animate-pulse" />}
          {!hasAction && isRunning && (
            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent animate-pulse" />
          )}
          <span className="pragent-scroll-pill-label truncate">{label}</span>
          <ArrowDown className={`size-[15px] shrink-0 ${hasAction ? "text-warning" : "text-accent-ink"}`} />
        </button>
      </Tooltip>
    </div>
  );
});
ScrollToBottomPill.displayName = "ScrollToBottomPill";

const ComposerGitBadge: React.FC = memo(() => {
  const { t } = useI18n();
  const worktree = useSessionStore((s) => s.current?.worktree);
  const gitBranch = useWorkspaceStore((s) => s.gitDiff?.branch);
  const gitTotals = useGitChangeTotals();
  const branchName = worktree?.branch || gitBranch || "";
  if (!branchName) return null;
  const diffLabel = [
    gitTotals.added > 0 ? `+${gitTotals.added}` : "",
    gitTotals.removed > 0 ? `-${gitTotals.removed}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const branchAriaLabel = `${t("titlebar.branchTip")}: ${branchName}${diffLabel ? ` ${diffLabel}` : ""}`;
  return (
    <Tooltip content={branchAriaLabel}>
      <button
        type="button"
        aria-label={branchAriaLabel}
        onClick={() => useAppStore.getState().setActiveMainView("changes")}
        className="pragent-git-badge pointer-events-auto inline-flex min-w-0 max-w-[min(100%,260px)] items-center gap-[6px] rounded-[var(--ui-radius-composer)] border border-bd-divider bg-elevated/95 px-[10px] min-h-[28px] text-[12px] text-tx-secondary transition-colors hover:border-bd-strong hover:text-tx-primary cursor-pointer"
      >
        <GitBranch className="h-3 w-3 shrink-0 text-accent" strokeWidth={1.7} />
        <span className="truncate font-mono">{branchName}</span>
        {(gitTotals.added > 0 || gitTotals.removed > 0) && (
          <span className="flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums">
            {gitTotals.added > 0 ? <span className="text-success">+{gitTotals.added}</span> : null}
            {gitTotals.removed > 0 ? <span className="text-danger">-{gitTotals.removed}</span> : null}
          </span>
        )}
        <ChevronDown className="h-3 w-3 shrink-0 text-tx-tertiary" strokeWidth={1.7} />
      </button>
    </Tooltip>
  );
});
ComposerGitBadge.displayName = "ComposerGitBadge";