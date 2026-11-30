import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  FolderOpen,
  FolderClosed,
  ChevronDown,
  AlertTriangle,
  RefreshCw,
} from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import { isGoalContinuePrompt } from "@/lib/agentHelpers";
import { groupEntriesIntoTurns, isUserTurnBoundary, windowTurnGroups } from "@/lib/chatTurns";
import { wheelTargetsNestedScroller } from "@/lib/scroll";
import { useShallow } from "zustand/react/shallow";
import { taskReminderKey } from "@/lib/taskReminders";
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
import { LiveSessionStatusBar } from "./SessionStatusBadge";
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
  <MarkdownRenderer key={`st-tx-${idx}`} content={text} streaming />
));
StreamText.displayName = "StreamText";

const StreamingTurnSection: React.FC<{ hideThinking: boolean }> = memo(
  ({ hideThinking }) => {
    const parts = useSessionStore(useShallow((s) => s.streaming?.parts ?? EMPTY_STREAM_PARTS));
    const thinkingStartedAt = useSessionStore((s) => s.streaming?.thinkingStartedAt);
    const thinkingDurationMs = useSessionStore((s) => s.streaming?.thinkingDurationMs);
    const liveTools = useSessionStore((s) => s.liveTools);
    const activeThinkingIdx = findActiveThinkingIndex(parts);

    const out: React.ReactNode[] = [];
    let toolBuf: ToolCardProps[] = [];

    const flushTools = () => {
      if (toolBuf.length === 0) return;
      out.push(<ToolCallGroup key={`st-grp-${toolBuf[0].toolCallId}`} calls={toolBuf} />);
      toolBuf = [];
    };

    parts.forEach((part, idx) => {
      if (!part) return;
      if (part.type === "thinking") {
        if (hideThinking || !part.thinking?.trim()) {
          return;
        }
        flushTools();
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
        flushTools();
        out.push(<StreamText key={`st-tx-${idx}`} text={part.text} idx={idx} />);
      }
    });
    flushTools();

    // Sticking to the bottom is handled once, by ChatView's ResizeObserver.
    if (out.length === 0) return null;

    return <div className="my-4 flex flex-col gap-1.5">{out}</div>;
  }
);

StreamingTurnSection.displayName = "StreamingTurnSection";

export const ChatView: React.FC<ChatViewProps> = ({ isHeroPhase }) => {
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const searchTarget = useAppStore((s) => s.sessionSearchTarget);
  const linearEntries = useSessionStore((s) => s.current?.linearEntries);
  const loadWarnings = useSessionStore((s) => s.current?.loadWarnings);
  const hasUnknownToolOutcomes = useSessionStore((s) => s.current?.hasUnknownToolOutcomes);
  const worktreeUnavailable = useSessionStore((s) => Boolean(s.current?.worktreeUnavailable));
  const worktreeBranch = useSessionStore((s) => s.current?.worktree?.branch);
  const sessionCwd = useSessionStore((s) => s.current?.cwd);
  const isRunningInSession = useSessionStore((s) =>
    Boolean(s.isRunning && s.runningSessionId === s.current?.sessionId)
  );
  const liveInlineBash = useSessionStore((s) => s.liveInlineBash);
  const isCompacting = useSessionStore((s) => s.isCompacting);
  const retryInfo = useSessionStore((s) => s.retryInfo);
  const modelFallback = useSessionStore((s) => s.current ? s.runStates[s.current.sessionId]?.modelFallback : null);
  const lastRunId = useSessionStore((s) => s.current ? s.runStates[s.current.sessionId]?.runId : null);
  const lastError = useSessionStore((s) => s.lastError);
  const clearError = useSessionStore((s) => s.clearError);
  const createNewSession = useSessionStore((s) => s.createNewSession);

  const projectCwd = useWorkspaceStore((s) => s.projectCwd);
  const recentCwds = useAppStore((s) => s.recentCwds);
  const sessionStatusOpen = useAppStore((s) => s.sessionStatusOpen);
  const hideThinking = useConfigStore(
    (s) => s.bundle?.effectiveSettings.hideThinkingBlock ?? false
  );
  const { t } = useI18n();

  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // The sticky footer sits inside the scroller, so its growth (streaming thinking, queue
  // banner, multi-line drafts) also pushes the bottom down and must re-pin like content does.
  const footerRef = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number | null>(null);
  const jumpRafRef = useRef<number | null>(null);
  const wsMenuRef = useRef<HTMLDivElement>(null);
  const [autoStick, setAutoStick] = useState(true);
  const autoStickRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const suppressAutoStickUntilRef = useRef(0);
  const [wsMenuOpen, setWsMenuOpen] = useState(false);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [showAllEntries, setShowAllEntries] = useState(false);
  // Set by a deliberate scroll-up; cleared only once the user is back at the bottom.
  const userScrolledUpRef = useRef(false);
  // Turn to scroll to once the "show earlier" expansion has rendered.
  const pendingJumpRef = useRef<string | null>(null);

  useEffect(() => {
    autoStickRef.current = true;
    lastScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
    suppressAutoStickUntilRef.current = 0;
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
  }, [sessionId, isHeroPhase]);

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
        if (!isGoalContinuePrompt(textJoined)) {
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

  const releaseAutoStick = () => {
    autoStickRef.current = false;
    userScrolledUpRef.current = true;
    setAutoStick(false);
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    // Only a real scroll-up counts; on short (non-scrollable) chats a wheel
    // tick must not drop auto-stick and flash the "jump to bottom" button.
    if (e.deltaY >= 0 || el.scrollHeight <= el.clientHeight) return;
    // A wheel tick that a nested scroller can consume (streaming thinking area, code blocks,
    // tool output) scrolls that element only: overscroll containment keeps the chat still.
    // Releasing auto-stick here would leave the chat parked while new content keeps growing
    // underneath the composer, so only a tick aimed at the conversation itself counts.
    if (wheelTargetsNestedScroller(e.target, el, e.deltaY)) return;
    releaseAutoStick();
  };

  const handleScroll = () => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = scrollRef.current;
      if (!el) return;
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      const movedUp = el.scrollTop < lastScrollTopRef.current - 1;
      lastScrollTopRef.current = el.scrollTop;
      const suppressed = performance.now() < suppressAutoStickUntilRef.current;
      // After a deliberate scroll-up, re-stick only when truly back at the
      // bottom; the 64px slack would otherwise undo small wheel moves.
      const stick = suppressed
        ? false
        : userScrolledUpRef.current
          ? distance < 4
          : distance < 64 || (autoStickRef.current && !movedUp);
      if (stick) userScrolledUpRef.current = false;
      autoStickRef.current = stick;
      setAutoStick(stick);

      // At the bottom, the latest turn is what the user is looking at even
      // though its top may be far below the viewport's top threshold.
      if (!suppressed && distance < 64) {
        setActiveTurnId(latestUserTurnId);
        return;
      }

      // Track nearest visible turn for TurnNavigator highlight
      const turnEls = el.querySelectorAll<HTMLElement>("[data-turn-id]");
      const containerTop = el.getBoundingClientRect().top;
      let bestId: string | null = null;
      for (const node of turnEls) {
        const rect = node.getBoundingClientRect();
        if (rect.top - containerTop <= 180) {
          bestId = node.dataset.turnId || null;
        }
      }
      if (bestId) setActiveTurnId(bestId);
    });
  };

  useLayoutEffect(() => {
    if (isHeroPhase || !autoStick || !scrollRef.current) return;
    const el = scrollRef.current;
    const stickToBottom = () => {
      if (autoStickRef.current && scrollRef.current === el) {
        el.scrollTop = el.scrollHeight;
        lastScrollTopRef.current = el.scrollTop;
      }
    };

    stickToBottom();
    if (latestUserTurnId) setActiveTurnId(latestUserTurnId);
    const raf1 = requestAnimationFrame(stickToBottom);
    const raf2 = requestAnimationFrame(() => requestAnimationFrame(stickToBottom));
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(stickToBottom) : null;
    if (observer) {
      observer.observe(el);
      if (contentRef.current) observer.observe(contentRef.current);
      if (footerRef.current) observer.observe(footerRef.current);
    }

    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      observer?.disconnect();
    };
  }, [
    isHeroPhase,
    autoStick,
    sessionId,
    linearEntries?.length,
    liveInlineBash,
    isCompacting,
    latestUserTurnId,
  ]);

  const scrollToBottom = () => {
    if (scrollRef.current) {
      suppressAutoStickUntilRef.current = 0;
      autoStickRef.current = true;
      userScrolledUpRef.current = false;
      setAutoStick(true);
      scrollRef.current.scrollTo({
        top: scrollRef.current.scrollHeight,
        behavior: "smooth",
      });
    }
  };

  const scrollTurnIntoView = (target: HTMLElement, entryId: string) => {
    if (jumpRafRef.current !== null) {
      cancelAnimationFrame(jumpRafRef.current);
      jumpRafRef.current = null;
    }
    suppressAutoStickUntilRef.current = performance.now() + 800;
    releaseAutoStick();
    target.scrollIntoView({ behavior: "auto", block: "start" });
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

  const worktreeNotice = worktreeUnavailable ? (
    <p role="alert" className="mb-3 break-words rounded-xl border border-warning/35 bg-warning-bg px-3 py-2 text-xs text-tx-primary">
      {t("worktree.unavailable", { path: sessionCwd ?? "" })}
    </p>
  ) : null;

  if (isHeroPhase) {
    const wsName = projectCwd ? projectCwd.split(/[\\/]/).filter(Boolean).pop() || projectCwd : undefined;
    return (
      <div className="ui-hero-grid flex flex-1 min-h-0 flex-col items-center justify-center px-6 pb-10">
        <div className="w-full max-w-[752px] flex flex-col gap-3">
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
              <div className="absolute left-4 top-full mt-1 w-80 rounded-2xl bg-elevated dsw-shadow-popover p-1.5 z-30 text-xs">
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
          {!worktreeUnavailable && <Composer heroMode onPickWorkspace={() => handleOpenFolder()} />}
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        className={`no-scrollbar relative flex-1 overflow-y-auto flex flex-col ${
          sessionStatusOpen
            ? "pl-4 max-lg:pr-[var(--ui-details-reserve)] lg:px-4 xl:pl-3"
            : "px-4 xl:pl-3"
        }`}
      >
        {/* Left-edge DSH TurnNavigator rail */}
        {sessionId && (
          <TurnNavigator
            entries={entries}
            activeTurnId={activeTurnId}
            onSelectTurn={handleJumpTurn}
          />
        )}

        <div
          ref={contentRef}
          className="mx-auto w-full max-w-[740px] xl:max-w-[780px] xl:pl-10 pt-4 pb-6 flex-1"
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
              />
            );
          })}

          <StreamingTurnSection hideThinking={hideThinking} />
          <LiveSessionStatusBar />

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
          <UserQuestionCard />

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
            <div tabIndex={-1} data-task-reminder={lastRunId ? taskReminderKey({ kind: "failure", id: lastRunId }) : undefined} className="my-2 flex items-center justify-between gap-2 rounded-xl bg-danger-bg px-3 py-2 text-xs text-danger">
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span className="break-words">{lastError}</span>
              </div>
              <button
                type="button"
                onClick={clearError}
                className="text-[11px] underline shrink-0"
              >
                {t("chat.dismiss")}
              </button>
            </div>
          )}
        </div>

        {/* Sticky Docked Composer */}
        <div ref={footerRef} className="sticky bottom-0 z-10 mt-auto dsw-composer-mask pt-7 pb-2.5">
          <div className="mx-auto w-full max-w-[772px]">
            <GoalBanner />
            <QueueBanner />
            <TaskDock />
            {!worktreeUnavailable && <Composer />}
          </div>
        </div>
      </div>

      {!autoStick && (
        <Tooltip content={t("chat.scrollToBottom")}>
          <button
            type="button"
            onClick={scrollToBottom}
            aria-label={t("chat.scrollToBottom")}
            className={`absolute bottom-36 z-20 flex h-8 w-8 items-center justify-center rounded-full bg-elevated dsw-shadow-popover text-tx-primary hover:bg-hover-solid transition-colors ${
              sessionStatusOpen ? "max-lg:right-[var(--ui-details-reserve)] lg:right-6" : "right-6"
            }`}
          >
            <ArrowDown className="w-4 h-4 text-accent" />
          </button>
        </Tooltip>
      )}
    </div>
  );
};
