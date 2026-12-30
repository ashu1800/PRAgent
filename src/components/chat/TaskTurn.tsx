import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { markUserLayoutIntent } from "@/lib/layoutIntent";
import {
  EMPTY_PROCESS_PLAN,
  LIVE_PROCESS_ENTRY_ID,
  planProcessSegments,
  type StreamProcessPartLike,
} from "@/lib/processSegments";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { isBackgroundJobNoticeEntry } from "@/lib/agentHelpers";
import { isUserTurnBoundary, summarizeTurnDiff } from "@/lib/chatTurns";
import { MessageBubble, type PairedToolResult } from "./MessageBubble";
import type { TurnUsageSummary } from "./MessageActionsExtras";
import { TurnReceipt } from "./TurnReceipt";
import type { SearchLanding } from "@/lib/searchLanding";
import { CommandTarget } from "./commandTarget";
import { Tooltip } from "@/components/ui/Tooltip";
import { Collapse } from "@/components/ui/Collapse";
import type { AssistantContentPart, DisplayEntry } from "@/types/ipc";

export interface TurnUsage {
  model: string;
  input: number;
  cacheRead: number;
  output: number;
}

// 每批保留完整消息，避免拆开同一条回复中的思考、正文和工具调用。
const PROCESS_PAGE_SIZE = 48;

interface TaskTurnProps {
  landing?: SearchLanding;
  entries: DisplayEntry[];
  toolResultMap: Record<string, PairedToolResult>;
  usageByEntryId: Record<string, TurnUsage>;
  latestAssistantId?: string;
  running: boolean;
  isLatestTurn?: boolean;
  turnRef?: React.Ref<HTMLDivElement>;
  onExpandProcess?: () => void;
  /** Leading streaming process parts merged directly into the active turn's trailing process row. */
  liveProcessParts?: readonly (StreamProcessPartLike | undefined)[];
  liveHasActiveThinking?: boolean;
  liveThinkingStartedAt?: number;
}

function entryTime(entry: DisplayEntry): number | null {
  if (entry.kind === "message") return entry.message.timestamp;
  const parsed = Date.parse(entry.timestamp);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  if (minutes < 60) return remaining > 0 ? `${minutes}m ${remaining}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

// Subagent notifications (entry.source) and background-job notices are user-role,
// not user-authored turn headers.
function isUserEntry(entry: DisplayEntry): boolean {
  return (
    entry.kind === "message" &&
    entry.message.role === "user" &&
    !entry.source &&
    !isBackgroundJobNoticeEntry(entry)
  );
}

function isAssistantEntry(entry: DisplayEntry): entry is Extract<DisplayEntry, { kind: "message" }> & { message: { role: "assistant" } } {
  return entry.kind === "message" && entry.message.role === "assistant";
}

function hasText(entry: DisplayEntry): boolean {
  return (
    entry.kind === "message" &&
    entry.message.role === "assistant" &&
    entry.message.content.some((part) => part.type === "text" && part.text.trim())
  );
}

function hasToolCall(entry: DisplayEntry): boolean {
  return (
    entry.kind === "message" &&
    entry.message.role === "assistant" &&
    entry.message.content.some((part) => part.type === "toolCall")
  );
}

function pickFinalAnswer(assistants: DisplayEntry[]): DisplayEntry | null {
  for (let i = assistants.length - 1; i >= 0; i--) {
    const entry = assistants[i];
    if (hasText(entry) && !hasToolCall(entry)) return entry;
  }
  return assistants[assistants.length - 1] ?? null;
}

const TaskTurnInner: React.FC<TaskTurnProps> = ({
  landing,
  entries,
  toolResultMap,
  usageByEntryId,
  latestAssistantId,
  running,
  isLatestTurn = false,
  turnRef,
  onExpandProcess,
  liveProcessParts,
  liveHasActiveThinking = false,
  liveThinkingStartedAt,
}) => {
  const { t } = useI18n();
  // 运行中只展示过程，不需要先扫描整轮找最终答复和累计用量。
  const turnAssistants = useMemo(() => running ? [] : entries.filter(isAssistantEntry), [entries, running]);
  const hasAssistant = turnAssistants.length > 0;
  const showRetry = isLatestTurn && !hasAssistant && !running;
  const completed = hasAssistant && !running;
  const [open, setOpen] = useState(!completed);
  // Keep processEntries merged via processPlan until Collapse finishes its closing animation.
  const [processMounted, setProcessMounted] = useState(!completed);
  const wasCompleted = useRef(completed);

  if ((!completed || open) && !processMounted) {
    setProcessMounted(true);
  }

  const collapseTiming = useAppStore((s) => s.experience.collapseTiming);
  const wasLatestTurn = useRef(isLatestTurn);
  // 只有插队拆出的旧轮需要监听原运行结束，其他历史轮不随运行状态重渲染。
  const [collapseAfterRun, setCollapseAfterRun] = useState<string | null>(null);

  useEffect(() => {
    const justCompleted = completed && !wasCompleted.current;
    const lostLatest = completed && wasLatestTurn.current && !isLatestTurn;
    const runningSessionId = useSessionStore.getState().runningSessionId;

    if (!completed && wasCompleted.current) {
      setCollapseAfterRun(null);
      setOpen(true);
    } else if (justCompleted && !isLatestTurn && runningSessionId) {
      setCollapseAfterRun(runningSessionId);
    } else if (justCompleted && (collapseTiming === "immediate" || !isLatestTurn)) {
      setOpen(false);
    } else if (lostLatest && !justCompleted && collapseTiming === "next-input") {
      setOpen(false);
    }

    wasCompleted.current = completed;
    wasLatestTurn.current = isLatestTurn;
  }, [completed, isLatestTurn, collapseTiming]);

  useEffect(() => {
    if (!collapseAfterRun) return;
    const check = (state: ReturnType<typeof useSessionStore.getState>) => {
      if (state.activeRunSessionIds[collapseAfterRun]) return;
      setCollapseAfterRun(null);
      if (completed && !isLatestTurn) setOpen(false);
    };
    const unsubscribe = useSessionStore.subscribe(check);
    check(useSessionStore.getState());
    return unsubscribe;
  }, [collapseAfterRun, completed, isLatestTurn]);

  const groupToolCalls = useAppStore((s) => s.groupToolCalls);
  const transcriptExpanded = useAppStore((s) => s.transcriptExpanded);
  const prevTranscriptExpanded = useRef(transcriptExpanded);
  useEffect(() => {
    if (prevTranscriptExpanded.current !== transcriptExpanded) {
      prevTranscriptExpanded.current = transcriptExpanded;
      if (completed) {
        setCollapseAfterRun(null);
        setOpen(transcriptExpanded);
      }
    }
  }, [transcriptExpanded, completed]);

  const hideThinking = useConfigStore(
    (s) => s.bundle?.effectiveSettings.hideThinkingBlock ?? false
  );

  const userEntries = useMemo(() => completed ? entries.filter(isUserEntry) : [], [entries, completed]);
  const lastAssistantEntry = turnAssistants[turnAssistants.length - 1];
  const isAbortedTurn = completed && lastAssistantEntry.message.stopReason === "aborted";
  const finalEntry = completed ? pickFinalAnswer(turnAssistants) : null;

  const turnFullUsage = useMemo<TurnUsageSummary | null>(() => {
    let input = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let output = 0;
    let model = "";
    for (const assistant of turnAssistants) {
      if (assistant.message.model) model = assistant.message.model;
      const u = assistant.message.usage;
      if (!u) continue;
      input += u.input;
      cacheRead += u.cacheRead;
      cacheWrite += u.cacheWrite;
      output += u.output;
    }
    if (input + cacheRead + cacheWrite + output <= 0) return null;
    return { model: model || "-", input, cacheRead, cacheWrite, output };
  }, [turnAssistants]);

  const primaryUserBoundary = entries[0] && isUserTurnBoundary(entries[0]) ? entries[0] : undefined;
  const turnPromptPayload = useMemo(() => {
    if (!completed || !primaryUserBoundary || primaryUserBoundary.kind !== "message") return null;
    const text = primaryUserBoundary.message.content
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    const images = primaryUserBoundary.message.content
      .filter((p): p is { type: "image"; data: string; mimeType: string } => p.type === "image")
      .map((p) => ({ data: p.data, mimeType: p.mimeType }));
    return { entryId: primaryUserBoundary.id, text, images };
  }, [completed, primaryUserBoundary]);
  const turnDiffSummary = useMemo(
    () => (running ? null : summarizeTurnDiff(entries)),
    [running, entries]
  );

  const liveEntry = useMemo<DisplayEntry | null>(() => {
    if (!running || !liveProcessParts || liveProcessParts.length === 0) return null;
    const content: AssistantContentPart[] = [];
    for (let i = 0; i < liveProcessParts.length; i += 1) {
      const part = liveProcessParts[i];
      if (!part) continue;
      if (part.type === "toolCall" && part.id && part.name) {
        content.push({
          type: "toolCall",
          id: part.id,
          name: part.name,
          arguments: part.arguments ?? {},
        });
      } else if (
        part.type === "thinking" &&
        (part.thinking?.trim() || (liveHasActiveThinking && i === liveProcessParts.length - 1))
      ) {
        content.push({
          type: "thinking",
          thinking: part.thinking ?? "",
        });
      }
    }
    if (content.length === 0) return null;
    return {
      kind: "message",
      id: LIVE_PROCESS_ENTRY_ID,
      timestamp: "",
      message: {
        role: "assistant",
        content,
        api: "openai-completions",
        provider: "",
        model: "",
        timestamp: 0,
      },
    };
  }, [running, liveProcessParts, liveHasActiveThinking]);

  // 末条回复可能同时包含正文和工具调用。即使只有配对结果，也保留原来的任务状态和折叠入口。
  const hasProcess = completed && entries.some((entry) =>
    entry !== finalEntry && !isUserEntry(entry) && !isBackgroundJobNoticeEntry(entry)
  );
  // 工具结果已由调用卡片配对显示，不挂载返回空内容但仍订阅全局状态的气泡。
  const processEntries = useMemo(() => entries.filter((entry) =>
    !(entry.kind === "message" && entry.message.role === "toolResult") &&
    !isBackgroundJobNoticeEntry(entry) &&
    (!completed || (!isUserEntry(entry) && entry !== finalEntry))
  ), [entries, completed, finalEntry]);
  // 按整批移动边界，避免每追加一步都更换首个合并行的锚点。手动展开后固定起点。
  const [revealedFrom, setRevealedFrom] = useState<number | null>(null);
  const header = !completed && processEntries[0] && isUserEntry(processEntries[0]) ? 1 : 0;
  // 正文会打断工具合并。用首批的固定样本决定页宽，避免追加时分页锚点来回跳动。
  const pageSize = processEntries.length >= header + PROCESS_PAGE_SIZE &&
    processEntries.slice(header, header + PROCESS_PAGE_SIZE).filter(hasText).length >= 12 ? 12 : PROCESS_PAGE_SIZE;
  const hidden = Math.max(0, Math.floor((processEntries.length - header - pageSize) / pageSize) * pageSize);
  const pageStart = Math.min(hidden, revealedFrom ?? hidden);
  const [target, setTarget] = useState<React.ContextType<typeof CommandTarget>>(null);
  const mixedAnswer = finalEntry && hasToolCall(finalEntry) && hasText(finalEntry);
  const mounted = !completed || open || processMounted;
  const visibleProcess = useMemo(() => {
    if (!mounted && !mixedAnswer) return [];
    const shown = hidden ? processEntries.slice(header + hidden) : processEntries;
    return liveEntry ? [...shown, liveEntry] : shown;
  }, [mounted, mixedAnswer, hidden, header, processEntries, liveEntry]);
  // 早期页与末页独立分组，不能把跨过未显示消息的工具合并到同一行。
  const earlierProcess = useMemo(() => {
    if (!mounted || pageStart === hidden) return null;
    const page = processEntries.slice(header + pageStart, header + pageStart + pageSize);
    return { page, plan: groupToolCalls ? planProcessSegments(page, !hideThinking) : EMPTY_PROCESS_PLAN };
  }, [mounted, pageStart, hidden, header, pageSize, processEntries, groupToolCalls, hideThinking]);
  const effectiveLatestAssistantId = liveEntry ? LIVE_PROCESS_ENTRY_ID : latestAssistantId;

  // 回复和工具在同一条消息时，开头的调用仍可并入前一行。
  // 即使过程已折叠也要保留这份映射，否则调用会在末尾正文前再次出现。
  const processPlan = useMemo(() => {
    if (!groupToolCalls) return EMPTY_PROCESS_PLAN;
    // 混合回复紧接可见过程时，开头的工具调用仍然并入上一行。
    const shown = mixedAnswer && finalEntry ? [...visibleProcess, finalEntry] : visibleProcess;
    return planProcessSegments(shown, !hideThinking);
  }, [visibleProcess, groupToolCalls, hideThinking, mixedAnswer, finalEntry]);

  const revealSource = (destination: SearchLanding) => {
    let ownerId = destination.sourceId;
    if (mixedAnswer && destination.sourceId === finalEntry?.id) {
      // A leading tool or thinking part can be rendered by an earlier process row.
      for (const [entryId, parts] of processPlan.byEntry) {
        if (entryId === destination.sourceId) continue;
        for (const segment of parts.values()) {
          if (segment?.refs.some(({ entryId: sourceId, partIdx, part }) =>
            sourceId === destination.sourceId && (part.type === "thinking"
              ? destination.thinkingKey === `${sourceId}-${partIdx}`
              : destination.resultId !== undefined && toolResultMap[part.id]?.entryId === destination.resultId)
          )) ownerId = entryId;
        }
      }
    }
    const index = processEntries.findIndex(entry => entry.id === ownerId);
    if (index < 0) return;
    if (index < header + hidden && index >= header) {
      setRevealedFrom(Math.floor((index - header) / pageSize) * pageSize);
    }
    setCollapseAfterRun(null);
    setOpen(true);
  };
  React.useLayoutEffect(() => {
    if (!landing) {
      setTarget((previous) => previous?.done ? previous : null);
      return;
    }
    revealSource(landing);
    setTarget(landing.thinkingKey ? { thinkingKey: landing.thinkingKey }
      : landing.resultId ? { id: landing.resultId, excerpt: landing.excerpt } : null);
  }, [landing]);
  const locateCommand = (id: string, sourceId: string) => {
    markUserLayoutIntent();
    onExpandProcess?.();
    revealSource({ sourceId, resultId: id });
    setTarget({ id, done: () => setTarget(null) });
  };

  const firstTime = entryTime(entries[0]);
  const lastTime = entryTime(entries[entries.length - 1]);
  const durationMs =
    firstTime !== null && lastTime !== null && lastTime > firstTime
      ? lastTime - firstTime
      : 0;
  const duration = durationMs > 0 ? formatDuration(durationMs) : "";

  const renderEntry = (entry: DisplayEntry, isFinalFooter = false, plan = processPlan) =>
    !isFinalFooter && plan.absorbed.has(entry.id) && !usageByEntryId[entry.id] ? null : (
    <div key={entry.id} data-message-id={entry.id}>
      <MessageBubble
        revealMatch={entry.id === landing?.sourceId}
        entry={entry}
        toolResultMap={toolResultMap}
        isLatestAssistant={entry.id === effectiveLatestAssistantId}
        compactProcess={isFinalFooter && !hasToolCall(entry)}
        showRetry={showRetry && isUserEntry(entry)}
        processPlan={plan.byEntry.get(entry.id)}
        trailingProcessSegmentKey={isFinalFooter ? null : processPlan.trailingSegmentKey}
        liveThinkingActive={!isFinalFooter && !completed && liveHasActiveThinking}
        liveThinkingStartedAt={!isFinalFooter && !completed ? liveThinkingStartedAt : undefined}
        latestAssistantId={effectiveLatestAssistantId}
        turnUsage={isFinalFooter && completed ? turnFullUsage : undefined}
        turnUserEntryId={isFinalFooter && completed ? turnPromptPayload?.entryId : undefined}
        turnUserText={isFinalFooter && completed ? turnPromptPayload?.text : undefined}
        turnUserImages={isFinalFooter && completed ? turnPromptPayload?.images : undefined}
        suppressAbortedNote={
          isFinalFooter &&
          hasProcess &&
          isAbortedTurn &&
          !hasText(entry)
        }
      />
    </div>
  );

  const pageButton = (start: number, label: string) => (
    <button
      type="button"
      className="my-1 self-start rounded-full border border-bd-subtle bg-surface px-3 py-1 text-[11px] text-tx-muted hover:text-tx-primary"
      onClick={() => {
        markUserLayoutIntent();
        onExpandProcess?.();
        setRevealedFrom(start);
      }}
    >
      {label}
    </button>
  );
  const process = mounted && (
    <>
      {pageStart > 0 && pageButton(pageStart - pageSize, t("chat.showEarlier", { count: pageSize }))}
      {earlierProcess?.page.map((entry) => renderEntry(entry, false, earlierProcess.plan))}
      {pageStart + pageSize < hidden && pageButton(pageStart + pageSize, t("chat.laterSteps"))}
      {visibleProcess.map((entry) => renderEntry(entry))}
    </>
  );

  const rewindTurnId = primaryUserBoundary?.id;
  const turnId = rewindTurnId ?? userEntries[0]?.id ?? entries[0]?.id;
  if (import.meta.env.VITE_MOCK_IPC === "1" && turnId && window.__PRAGENT_MOCK__) {
    const counts = (window.__PRAGENT_MOCK__.turnRenders ??= {});
    counts[turnId] = (counts[turnId] ?? 0) + 1;
  }

  return (
    <div
      ref={turnRef}
      data-turn-id={turnId}
      className={`flex min-w-0 flex-col scroll-mt-4 ${
        completed && !isLatestTurn && !open ? "pragent-turn-card" : ""
      }`}
    >
      <CommandTarget.Provider value={target}>
      {!completed ? (
        <>
          {hidden > 0 && header > 0 && renderEntry(processEntries[0])}
          {process}
        </>
      ) : (
        <>
          {userEntries.map((entry) => renderEntry(entry))}

          {hasProcess && (
            <Tooltip content={open ? t("chat.collapseTask") : t("chat.expandTask")}>
              <button
                type="button"
                onClick={() => {
                  markUserLayoutIntent();
                  if (!open) onExpandProcess?.();
                  setCollapseAfterRun(null);
                  setOpen((value) => !value);
                }}
                aria-expanded={open}
                className="pragent-task-toggle flex min-h-[28px] max-w-full items-center gap-[8px] self-start rounded-lg px-[4px] -mx-[4px] text-[13px] leading-5 tabular-nums text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary aria-expanded:font-medium aria-expanded:text-tx-primary cursor-pointer"
              >
                <ChevronRight aria-hidden="true" className="pragent-process-chevron" />
                <span className="truncate">
                  {isAbortedTurn
                    ? duration
                      ? t("chat.taskAbortedWithDuration", { duration })
                      : t("chat.taskAborted")
                    : duration
                      ? t("chat.taskCompletedWithDuration", { duration })
                      : t("chat.taskCompleted")}
                </span>
              </button>
            </Tooltip>
          )}

          <Collapse
            className="pragent-turn-process"
            open={open}
            durationMs={isLatestTurn && !target && !landing ? 160 : 0}
            onExited={() => setProcessMounted(false)}
          >
            {process}
          </Collapse>

          {finalEntry && renderEntry(finalEntry, true)}
        </>
      )}
      </CommandTarget.Provider>
      {turnDiffSummary && (
        <TurnReceipt summary={turnDiffSummary} turnId={rewindTurnId} onLocate={locateCommand} />
      )}
    </div>
  );
};

function sameToolResult(a?: PairedToolResult, b?: PairedToolResult): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.entryId === b.entryId && a.isError === b.isError && a.content === b.content && a.details === b.details;
}

function sameTurnUsage(a?: TurnUsage, b?: TurnUsage): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.model === b.model &&
    a.input === b.input &&
    a.cacheRead === b.cacheRead &&
    a.output === b.output
  );
}

function sameLiveProcessParts(
  a?: readonly (StreamProcessPartLike | undefined)[],
  b?: readonly (StreamProcessPartLike | undefined)[]
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function areTaskTurnPropsEqual(prev: TaskTurnProps, next: TaskTurnProps): boolean {
  if (
    prev.landing !== next.landing ||
    prev.running !== next.running ||
    prev.isLatestTurn !== next.isLatestTurn ||
    prev.turnRef !== next.turnRef ||
    prev.onExpandProcess !== next.onExpandProcess ||
    Boolean(prev.liveHasActiveThinking) !== Boolean(next.liveHasActiveThinking) ||
    prev.liveThinkingStartedAt !== next.liveThinkingStartedAt ||
    (next.isLatestTurn && prev.latestAssistantId !== next.latestAssistantId) ||
    !sameLiveProcessParts(prev.liveProcessParts, next.liveProcessParts) ||
    prev.entries.length !== next.entries.length
  ) {
    return false;
  }
  if (prev.entries !== next.entries) {
    for (let i = 0; i < prev.entries.length; i += 1) {
      if (prev.entries[i] !== next.entries[i]) return false;
    }
  }
  if (prev.toolResultMap !== next.toolResultMap) {
    for (const entry of prev.entries) {
      if (entry.kind !== "message" || entry.message.role !== "assistant") continue;
      for (const part of entry.message.content) {
        if (
          part.type === "toolCall" &&
          !sameToolResult(prev.toolResultMap[part.id], next.toolResultMap[part.id])
        ) {
          return false;
        }
      }
    }
    if (prev.liveProcessParts) {
      for (const part of prev.liveProcessParts) {
        if (
          part?.type === "toolCall" &&
          part.id &&
          !sameToolResult(prev.toolResultMap[part.id], next.toolResultMap[part.id])
        ) {
          return false;
        }
      }
    }
  }
  if (prev.usageByEntryId !== next.usageByEntryId) {
    for (const entry of prev.entries) {
      if (!sameTurnUsage(prev.usageByEntryId[entry.id], next.usageByEntryId[entry.id])) {
        return false;
      }
    }
  }
  return true;
}

// Memoized so ChatView re-renders (scroll highlight, streaming) skip unchanged turns.
export const TaskTurn = memo(TaskTurnInner, areTaskTurnPropsEqual);
