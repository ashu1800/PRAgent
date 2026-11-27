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
import { useShallow } from "zustand/react/shallow";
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
import { GoalBanner } from "./GoalBanner";
import { LiveSessionStatusBar } from "./SessionStatusBadge";
import type { ToolCardProps } from "@/components/tools/ToolCard";

const WHALE_HERO_PATH =
  "M22.212 1.242C21.978 1.132 21.855 1.351 21.703 1.454C21.652 1.488 21.606 1.533 21.56 1.575C21.17 1.926 20.731 2.14 20.183 2.052C19.366 1.894 18.636 2.043 17.971 2.571C17.873 1.801 17.436 1.303 16.745 0.957C16.38 0.787 16.011 0.622 15.754 0.289C15.576 0.053 15.526 -0.206 15.434 -0.462C15.377 -0.617 15.319 -0.775 15.128 -0.801C14.922 -0.831 14.843 -0.668 14.765 -0.533C14.458 0.023 14.348 0.633 14.37 1.25C14.42 2.636 15.026 3.732 16.196 4.534C16.326 4.628 16.359 4.718 16.317 4.846C16.238 5.109 16.148 5.366 16.069 5.63C16.02 5.8 15.943 5.837 15.759 5.761C15.123 5.498 14.568 5.11 14.074 4.642C13.234 3.857 12.47 2.989 11.526 2.314C11.304 2.156 11.083 2.01 10.854 1.871C9.886 0.965 10.949 0.187 11.196 0.092C11.454 -0.007 11.278 -0.327 10.437 -0.308C9.596 -0.29 8.831 0.006 7.857 0.398C7.714 0.457 7.564 0.501 7.41 0.538C6.517 0.384 5.591 0.363 4.627 0.489C2.812 0.724 1.374 1.61 0.332 3.097C-0.919 4.883 -1.186 6.893 -0.779 8.977C-0.352 11.174 0.805 12.979 2.559 14.375C4.376 15.822 6.454 16.51 8.806 16.33C10.235 16.221 11.824 16.002 13.594 14.45C14.051 14.668 14.528 14.749 15.318 14.802C15.927 14.848 16.51 14.751 16.961 14.649C17.667 14.486 17.606 13.83 17.348 13.715C15.252 12.782 15.716 13.168 15.295 12.856C16.329 11.588 17.903 9.338 18.374 6.292C18.42 5.951 18.484 5.474 18.477 5.202C18.473 5.034 18.511 4.97 18.698 4.948C19.214 4.883 19.713 4.74 20.17 4.499C21.525 3.765 22.078 2.52 22.309 1.076C22.345 0.854 22.337 1.384 22.212 1.242Z";

// Keep the initial mount bounded for very long sessions; older entries are one click away.
const MAX_RENDERED_ENTRIES = 300;

interface ChatViewProps {
  isHeroPhase: boolean;
}

const StreamingTurnSection: React.FC = memo(
  () => {
    const nonThinkingParts = useSessionStore(
      useShallow((s) =>
        (s.streaming?.parts ?? []).filter(
          (p): p is { type: "text"; text: string } | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> } =>
            Boolean(p && p.type !== "thinking")
        )
      )
    );
    const liveTools = useSessionStore((s) => s.liveTools);

    // Sticking to the bottom is handled once, by ChatView's ResizeObserver.
    if (nonThinkingParts.length === 0) return null;

    const out: React.ReactNode[] = [];
    let toolBuf: ToolCardProps[] = [];

    const flushTools = (_keySuffix?: string) => {
      if (toolBuf.length === 0) return;
      out.push(<ToolCallGroup key={`st-grp-${toolBuf[0].toolCallId}`} calls={toolBuf} />);
      toolBuf = [];
    };

    nonThinkingParts.forEach((part, idx) => {
      if (part.type === "toolCall") {
        const lt = liveTools[part.id];
        toolBuf.push({
          toolCallId: part.id,
          toolName: part.name,
          argumentsObj: lt?.arguments || part.arguments,
          status: lt?.status || "streamingArgs",
          startedAt: lt?.startedAt,
          durationMs: lt?.durationMs,
          liveOutput: lt?.output,
          resultContent: lt?.resultContent,
          details: lt?.details,
        });
      } else {
        flushTools(String(idx));
        out.push(<MarkdownRenderer key={`st-tx-${idx}`} content={part.text} streaming />);
      }
    });
    flushTools("end");

    return <div className="my-4 flex flex-col gap-1.5">{out}</div>;
  }
);

StreamingTurnSection.displayName = "StreamingTurnSection";

interface StreamingThinkingStatusProps {
  hideThinking: boolean;
}

const StreamingThinkingStatus: React.FC<StreamingThinkingStatusProps> = memo(
  ({ hideThinking }) => {
    const activeThinking = useSessionStore((s) => {
      if (hideThinking) return "";
      const parts = s.streaming?.parts;
      if (!parts) return "";
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        const p = parts[i];
        if (p?.type === "thinking" && p.thinking.trim()) {
          return p.thinking;
        }
      }
      return "";
    });

    if (hideThinking || !activeThinking) return null;

    return (
      <div className="px-1 pb-1">
        <ThinkingBlock thinking={activeThinking} isStreaming />
      </div>
    );
  }
);

StreamingThinkingStatus.displayName = "StreamingThinkingStatus";

export const ChatView: React.FC<ChatViewProps> = ({ isHeroPhase }) => {
  const current = useSessionStore((s) => s.current);
  const isRunningInSession = useSessionStore((s) =>
    Boolean(s.isRunning && s.runningSessionId === s.current?.sessionId)
  );
  const liveInlineBash = useSessionStore((s) => s.liveInlineBash);
  const isCompacting = useSessionStore((s) => s.isCompacting);
  const retryInfo = useSessionStore((s) => s.retryInfo);
  const lastError = useSessionStore((s) => s.lastError);
  const clearError = useSessionStore((s) => s.clearError);
  const createNewSession = useSessionStore((s) => s.createNewSession);

  const cwd = useWorkspaceStore((s) => s.cwd);
  const setCwd = useWorkspaceStore((s) => s.setCwd);
  const pushRecentCwd = useAppStore((s) => s.pushRecentCwd);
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
  const wsMenuRef = useRef<HTMLDivElement>(null);
  const [autoStick, setAutoStick] = useState(true);
  const [wsMenuOpen, setWsMenuOpen] = useState(false);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [showAllEntries, setShowAllEntries] = useState(false);
  // Set by a deliberate scroll-up; cleared only once the user is back at the bottom.
  const userScrolledUpRef = useRef(false);
  // Turn to scroll to once the "show earlier" expansion has rendered.
  const pendingJumpRef = useRef<string | null>(null);

  useEffect(() => {
    setAutoStick(true);
    setActiveTurnId(null);
    setWsMenuOpen(false);
    setShowAllEntries(false);
    userScrolledUpRef.current = false;
    pendingJumpRef.current = null;
  }, [current?.sessionId, isHeroPhase]);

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
    if (!current) return map;
    for (const entry of current.linearEntries) {
      if (entry.kind === "message" && entry.message.role === "toolResult") {
        map[entry.message.toolCallId] = {
          isError: entry.message.isError,
          content: entry.message.content,
          details: entry.message.details,
        };
      }
    }
    return map;
  }, [current?.linearEntries]);

  const { entries, lastAssistantIdx, turnUsageByEntryId } = useMemo(() => {
    const list = current?.linearEntries || [];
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
  }, [current?.linearEntries, isRunningInSession]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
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
    userScrolledUpRef.current = true;
    setAutoStick(false);
  };

  const handleScroll = () => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = scrollRef.current;
      if (!el) return;
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      // After a deliberate scroll-up, re-stick only when truly back at the
      // bottom; the 64px slack would otherwise undo small wheel moves.
      const stick = userScrolledUpRef.current ? distance < 4 : distance < 64;
      if (stick) userScrolledUpRef.current = false;
      setAutoStick(stick);

      // At the bottom, the latest turn is what the user is looking at even
      // though its top may be far below the viewport's top threshold.
      if (distance < 64) {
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
      if (scrollRef.current === el) el.scrollTop = el.scrollHeight;
    };

    stickToBottom();
    if (latestUserTurnId) setActiveTurnId(latestUserTurnId);
    const raf1 = requestAnimationFrame(stickToBottom);
    const raf2 = requestAnimationFrame(() => requestAnimationFrame(stickToBottom));
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(stickToBottom) : null;
    if (observer) {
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
    current?.sessionId,
    current?.linearEntries.length,
    liveInlineBash,
    isCompacting,
    latestUserTurnId,
  ]);

  const scrollToBottom = () => {
    if (scrollRef.current) {
      scrollRef.current.scrollTo({
        top: scrollRef.current.scrollHeight,
        behavior: "smooth",
      });
      userScrolledUpRef.current = false;
      setAutoStick(true);
    }
  };

  const handleJumpTurn = (entryId: string) => {
    const target = scrollRef.current?.querySelector<HTMLElement>(
      `[data-turn-id="${entryId}"]`
    );
    releaseAutoStick();
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
      setActiveTurnId(entryId);
    } else if (!showAllEntries) {
      // Target is outside the rendered window: expand, then jump after render.
      pendingJumpRef.current = entryId;
      setShowAllEntries(true);
    }
  };

  useLayoutEffect(() => {
    const entryId = pendingJumpRef.current;
    if (!entryId) return;
    pendingJumpRef.current = null;
    const target = scrollRef.current?.querySelector<HTMLElement>(
      `[data-turn-id="${entryId}"]`
    );
    if (target) {
      target.scrollIntoView({ block: "start" });
      setActiveTurnId(entryId);
    }
  }, [visibleTurnGroups]);

  const handleOpenFolder = async (folder?: string) => {
    try {
      const target = folder || (await api.workspacePickDirectory());
      if (!target) return;
      setWsMenuOpen(false);
      pushRecentCwd(target);
      await setCwd(target);
      await createNewSession(target);
    } catch (err) {
      console.error("Failed to open workspace folder:", err);
    }
  };

  if (isHeroPhase) {
    const wsName = cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() || cwd : undefined;
    return (
      <div className="flex flex-1 min-h-0 flex-col items-center justify-center px-6 pb-10">
        <div className="w-full max-w-[752px] flex flex-col gap-3">
          {/* Headline */}
          <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-3 font-serif text-[30px] leading-[38px] font-normal tracking-tight text-tx-primary mb-2">
            <svg
              width="34"
              height="25"
              viewBox="-1 -1 24 19"
              fill="none"
              className="text-accent transition-transform duration-300 hover:-rotate-6"
            >
              <path d={WHALE_HERO_PATH} fill="currentColor" />
            </svg>
            <span className="flex items-center gap-2">
              <span>{t("hero.headline")}</span>
              <span className="rounded-full bg-accent-tint border-[0.5px] border-bd-subtle px-2 py-0.5 font-mono text-[11px] leading-[18px] font-medium text-accent-ink">
                pi-core
              </span>
            </span>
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

          <GoalBanner />
          <Composer heroMode onPickWorkspace={() => handleOpenFolder()} />
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={(e) => {
          const el = e.currentTarget;
          // Only a real scroll-up counts; on short (non-scrollable) chats a wheel
          // tick must not drop auto-stick and flash the "jump to bottom" button.
          if (e.deltaY < 0 && el.scrollHeight > el.clientHeight) releaseAutoStick();
        }}
        className={`relative flex-1 overflow-y-auto flex flex-col ${
          sessionStatusOpen ? "pl-4 pr-[316px]" : "px-4"
        }`}
        style={{ scrollbarGutter: "stable" }}
      >
        {/* Left-edge DSH TurnNavigator rail */}
        {current && (
          <TurnNavigator
            entries={entries}
            activeTurnId={activeTurnId}
            onSelectTurn={handleJumpTurn}
          />
        )}

        <div
          ref={contentRef}
          className="mx-auto w-full max-w-[740px] pt-4 pb-6 flex-1"
        >
          {current?.loadWarnings && current.loadWarnings.length > 0 && (
            <div className="mb-3 rounded-xl border-[0.5px] border-warning/35 bg-warning-bg px-3 py-2 text-[11px] text-warning">
              <div className="font-medium">
                {t("chat.loadWarning", { count: current.loadWarnings.length })}
              </div>
              <div className="mt-0.5 break-all text-tx-muted">{current.loadWarnings[0]}</div>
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
          {visibleTurnGroups.map((turn, turnIndex) => (
            <TaskTurn
              key={turn.id}
              entries={turn.entries}
              toolResultMap={toolResultMap}
              usageByEntryId={turnUsageByEntryId}
              latestAssistantId={latestAssistantId}
              running={isRunningInSession && turnIndex === visibleTurnGroups.length - 1}
              isLatestTurn={turnIndex === visibleTurnGroups.length - 1}
            />
          ))}

          <StreamingTurnSection />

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

          {lastError && (
            <div className="my-2 flex items-center justify-between gap-2 rounded-xl bg-danger-bg px-3 py-2 text-xs text-danger">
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
            <StreamingThinkingStatus hideThinking={hideThinking} />
            <LiveSessionStatusBar />
            <Composer />
          </div>
        </div>
      </div>

      {!autoStick && (
        <button
          type="button"
          onClick={scrollToBottom}
          className={`absolute bottom-36 z-20 flex h-8 w-8 items-center justify-center rounded-full bg-elevated dsw-shadow-popover text-tx-primary hover:bg-hover-solid transition-colors ${
            sessionStatusOpen ? "right-[316px]" : "right-6"
          }`}
          title={t("chat.scrollToBottom")}
        >
          <ArrowDown className="w-4 h-4 text-accent" />
        </button>
      )}
    </div>
  );
};
