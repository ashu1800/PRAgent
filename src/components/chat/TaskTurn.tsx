import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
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
import { isBackgroundJobNoticeEntry } from "@/lib/agentHelpers";
import { isUserTurnBoundary, summarizeTurnDiff } from "@/lib/chatTurns";
import { MessageBubble, type PairedToolResult } from "./MessageBubble";
import type { TurnUsageSummary } from "./MessageActionsExtras";
import { TurnReceipt } from "./TurnReceipt";
import { Tooltip } from "@/components/ui/Tooltip";
import { Collapse } from "@/components/ui/Collapse";
import type { AssistantContentPart, DisplayEntry } from "@/types/ipc";

export interface TurnUsage {
  model: string;
  input: number;
  cacheRead: number;
  output: number;
}

interface TaskTurnProps {
  entries: DisplayEntry[];
  toolResultMap: Record<string, PairedToolResult>;
  usageByEntryId: Record<string, TurnUsage>;
  latestAssistantId?: string;
  running: boolean;
  isLatestTurn?: boolean;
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

function isAssistantEntry(entry: DisplayEntry): entry is Extract<DisplayEntry, { kind: "message" }> {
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

function pickFinalAnswer(entries: DisplayEntry[]): DisplayEntry | null {
  const assistants = entries.filter(isAssistantEntry);
  return (
    [...assistants]
      .reverse()
      .find((entry) => hasText(entry) && !hasToolCall(entry)) ??
    assistants[assistants.length - 1] ??
    null
  );
}

const TaskTurnInner: React.FC<TaskTurnProps> = ({
  entries,
  toolResultMap,
  usageByEntryId,
  latestAssistantId,
  running,
  isLatestTurn = false,
  liveProcessParts,
  liveHasActiveThinking = false,
  liveThinkingStartedAt,
}) => {
  const { t } = useI18n();
  const hasAssistant = entries.some(isAssistantEntry);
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

  useEffect(() => {
    const justCompleted = completed && !wasCompleted.current;
    const lostLatest = completed && wasLatestTurn.current && !isLatestTurn;
    if (justCompleted && (collapseTiming === "immediate" || !isLatestTurn)) {
      setOpen(false);
    } else if (lostLatest && collapseTiming === "next-input") {
      setOpen(false);
    } else if (!completed && wasCompleted.current) {
      setOpen(true);
    }
    wasCompleted.current = completed;
    wasLatestTurn.current = isLatestTurn;
  }, [completed, isLatestTurn, collapseTiming]);

  const groupToolCalls = useAppStore((s) => s.groupToolCalls);
  const transcriptExpanded = useAppStore((s) => s.transcriptExpanded);
  const prevTranscriptExpanded = useRef(transcriptExpanded);
  useEffect(() => {
    if (prevTranscriptExpanded.current !== transcriptExpanded) {
      prevTranscriptExpanded.current = transcriptExpanded;
      if (completed) {
        setOpen(transcriptExpanded);
      }
    }
  }, [transcriptExpanded, completed]);

  const hideThinking = useConfigStore(
    (s) => s.bundle?.effectiveSettings.hideThinkingBlock ?? false
  );

  const userEntries = entries.filter(isUserEntry);
  const turnAssistants = useMemo(() => entries.filter(isAssistantEntry), [entries]);
  const lastAssistantEntry = turnAssistants[turnAssistants.length - 1];
  const isAbortedTurn =
    completed &&
    lastAssistantEntry?.kind === "message" &&
    lastAssistantEntry.message.role === "assistant" &&
    lastAssistantEntry.message.stopReason === "aborted";
  const finalEntry = completed ? pickFinalAnswer(entries) : null;

  const turnFullUsage = useMemo<TurnUsageSummary | null>(() => {
    let input = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let output = 0;
    let model = "";
    for (const assistant of turnAssistants) {
      if (assistant.kind !== "message" || assistant.message.role !== "assistant") continue;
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

  const primaryUserBoundary = entries.find(isUserTurnBoundary);
  const turnPromptPayload = useMemo(() => {
    if (!primaryUserBoundary || primaryUserBoundary.kind !== "message") return null;
    const text = primaryUserBoundary.message.content
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    const images = primaryUserBoundary.message.content
      .filter((p): p is { type: "image"; data: string; mimeType: string } => p.type === "image")
      .map((p) => ({ data: p.data, mimeType: p.mimeType }));
    return { entryId: primaryUserBoundary.id, text, images };
  }, [primaryUserBoundary]);
  const turnDiffSummary = useMemo(
    () => (completed ? summarizeTurnDiff(entries) : null),
    [completed, entries]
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

  const effectiveEntries = useMemo(
    () => (liveEntry ? [...entries, liveEntry] : entries),
    [entries, liveEntry]
  );
  const effectiveLatestAssistantId = liveEntry ? LIVE_PROCESS_ENTRY_ID : latestAssistantId;

  // Merge thinking/tool calls between two texts across the entries actually shown.
  const processPlan = useMemo(() => {
    if (!groupToolCalls || (completed && !open && !processMounted)) return EMPTY_PROCESS_PLAN;
    const finalId = completed ? pickFinalAnswer(entries)?.id : undefined;
    const shown = effectiveEntries.filter(
      (e) => !completed || (!isUserEntry(e) && e.id !== finalId)
    );
    return planProcessSegments(shown, !hideThinking);
  }, [entries, effectiveEntries, completed, open, processMounted, groupToolCalls, hideThinking]);
  const processEntries = completed
    ? entries.filter(
        (entry) =>
          !isUserEntry(entry) &&
          !isBackgroundJobNoticeEntry(entry) &&
          (!finalEntry || entry.id !== finalEntry.id)
      )
    : [];

  const firstTime = entryTime(entries[0]);
  const lastTime = entryTime(entries[entries.length - 1]);
  const durationMs =
    firstTime !== null && lastTime !== null && lastTime > firstTime
      ? lastTime - firstTime
      : 0;
  const duration = durationMs > 0 ? formatDuration(durationMs) : "";

  const renderEntry = (entry: DisplayEntry, isFinalFooter = false) =>
    // Fully merged into an earlier row; keep it if it carries the turn's usage footer.
    isBackgroundJobNoticeEntry(entry) ||
    (!isFinalFooter && processPlan.absorbed.has(entry.id) && !usageByEntryId[entry.id]) ? null : (
    <div key={entry.id}>
      <MessageBubble
        entry={entry}
        toolResultMap={toolResultMap}
        isLatestAssistant={entry.id === effectiveLatestAssistantId}
        compactProcess={isFinalFooter && !hasToolCall(entry)}
        showRetry={showRetry && isUserEntry(entry)}
        processPlan={isFinalFooter ? undefined : processPlan.byEntry.get(entry.id)}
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
          processEntries.length > 0 &&
          isAbortedTurn &&
          !hasText(entry)
        }
      />
    </div>
  );

  const rewindTurnId = entries.find(isUserTurnBoundary)?.id;
  const turnId = rewindTurnId ?? userEntries[0]?.id ?? entries[0]?.id;
  if (typeof window !== "undefined" && turnId && window.__PRAGENT_MOCK__) {
    const counts = (window.__PRAGENT_MOCK__.turnRenders ??= {});
    counts[turnId] = (counts[turnId] ?? 0) + 1;
  }

  return (
    <div
      data-turn-id={turnId}
      className={`flex min-w-0 flex-col scroll-mt-4 ${
        completed && !isLatestTurn && !open ? "pragent-turn-card" : ""
      }`}
    >
      {!completed ? (
        effectiveEntries.map((entry) => renderEntry(entry))
      ) : (
        <>
          {userEntries.map((entry) => renderEntry(entry))}

          {processEntries.length > 0 && (
            <Tooltip content={open ? t("chat.collapseTask") : t("chat.expandTask")}>
              <button
                type="button"
                onClick={() => {
                  markUserLayoutIntent();
                  setOpen((value) => !value);
                }}
                aria-expanded={open}
                className="pragent-task-toggle group/task flex max-w-full items-center gap-1.5 self-start rounded-lg px-1 py-1 -mx-1 text-[13px] leading-5 text-tx-tertiary transition-colors hover:bg-hover hover:text-tx-secondary"
              >
                <span className="truncate">
                  {isAbortedTurn
                    ? duration
                      ? t("chat.taskAbortedWithDuration", { duration })
                      : t("chat.taskAborted")
                    : duration
                      ? t("chat.taskCompletedWithDuration", { duration })
                      : t("chat.taskCompleted")}
                </span>
                {turnDiffSummary && turnDiffSummary.fileCount > 0 && (
                  <span
                    aria-hidden="true"
                    className="pragent-task-summary-pill inline-flex items-center gap-1.5 rounded-md bg-surface/80 px-1.5 py-0 font-mono text-[10.5px] leading-4 text-tx-muted tabular-nums shrink-0"
                  >
                    <span>{t("task.filesSummary", { count: turnDiffSummary.fileCount })}</span>
                    {turnDiffSummary.addedLines > 0 && (
                      <span className="text-success">+{turnDiffSummary.addedLines}</span>
                    )}
                    {turnDiffSummary.removedLines > 0 && (
                      <span className="text-danger">−{turnDiffSummary.removedLines}</span>
                    )}
                  </span>
                )}
                <span className="text-tx-muted opacity-60 transition-opacity group-hover/task:opacity-100">
                  {open ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                </span>
              </button>
            </Tooltip>
          )}

          <Collapse
            open={open}
            durationMs={isLatestTurn ? 160 : 0}
            onExited={() => setProcessMounted(false)}
          >
            {processEntries.map((entry) => renderEntry(entry))}
          </Collapse>

          {finalEntry && renderEntry(finalEntry, true)}
          {turnDiffSummary && turnDiffSummary.fileCount > 0 && (
            <TurnReceipt summary={turnDiffSummary} turnId={rewindTurnId} />
          )}
        </>
      )}
    </div>
  );
};

function sameToolResult(a?: PairedToolResult, b?: PairedToolResult): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.isError === b.isError && a.content === b.content && a.details === b.details;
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
    prev.running !== next.running ||
    prev.isLatestTurn !== next.isLatestTurn ||
    Boolean(prev.liveHasActiveThinking) !== Boolean(next.liveHasActiveThinking) ||
    prev.liveThinkingStartedAt !== next.liveThinkingStartedAt ||
    (next.isLatestTurn && prev.latestAssistantId !== next.latestAssistantId) ||
    !sameLiveProcessParts(prev.liveProcessParts, next.liveProcessParts) ||
    prev.entries.length !== next.entries.length
  ) {
    return false;
  }
  for (let i = 0; i < prev.entries.length; i += 1) {
    if (prev.entries[i] !== next.entries[i]) return false;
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
