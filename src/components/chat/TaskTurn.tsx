import React, { useEffect, useRef, useState } from "react";
import { CheckCircle2, ChevronDown, ChevronRight } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { MessageBubble, type PairedToolResult } from "./MessageBubble";
import type { DisplayEntry } from "@/types/ipc";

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

function isUserEntry(entry: DisplayEntry): boolean {
  return entry.kind === "message" && entry.message.role === "user";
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

export const TaskTurn: React.FC<TaskTurnProps> = ({
  entries,
  toolResultMap,
  usageByEntryId,
  latestAssistantId,
  running,
  isLatestTurn = false,
}) => {
  const { t } = useI18n();
  const hasAssistant = entries.some(isAssistantEntry);
  const showRetry = isLatestTurn && !hasAssistant && !running;
  const completed = hasAssistant && !running;
  const [open, setOpen] = useState(!completed);
  const wasCompleted = useRef(completed);

  useEffect(() => {
    if (completed && !wasCompleted.current) {
      setOpen(false);
    }
    wasCompleted.current = completed;
  }, [completed]);

  const userEntries = entries.filter(isUserEntry);
  const finalEntry = completed ? pickFinalAnswer(entries) : null;
  const processEntries = completed
    ? entries.filter(
        (entry) => !isUserEntry(entry) && (!finalEntry || entry.id !== finalEntry.id)
      )
    : [];

  const firstTime = entryTime(entries[0]);
  const lastTime = entryTime(entries[entries.length - 1]);
  const durationMs =
    firstTime !== null && lastTime !== null && lastTime > firstTime
      ? lastTime - firstTime
      : 0;
  const duration = durationMs > 0 ? formatDuration(durationMs) : "";

  const renderEntry = (entry: DisplayEntry, compactProcess = false) => (
    <div
      key={entry.id}
      style={{
        contentVisibility: "auto",
        containIntrinsicSize: "auto 120px",
      }}
    >
      <MessageBubble
        entry={entry}
        toolResultMap={toolResultMap}
        isLatestAssistant={entry.id === latestAssistantId}
        usageModel={usageByEntryId[entry.id]?.model}
        usageInput={usageByEntryId[entry.id]?.input}
        usageCacheRead={usageByEntryId[entry.id]?.cacheRead}
        usageOutput={usageByEntryId[entry.id]?.output}
        compactProcess={compactProcess}
        showRetry={showRetry && isUserEntry(entry)}
      />
    </div>
  );

  return (
    <div data-turn-id={userEntries[0]?.id ?? entries[0]?.id} className="flex flex-col">
      {!completed ? (
        entries.map((entry) => renderEntry(entry))
      ) : (
        <>
          {userEntries.map((entry) => renderEntry(entry))}

          {processEntries.length > 0 && (
            <button
              type="button"
              onClick={() => setOpen((value) => !value)}
              aria-expanded={open}
              title={open ? t("chat.collapseTask") : t("chat.expandTask")}
              className="group/task flex max-w-full items-center gap-1.5 self-start rounded-lg px-1 py-1 -mx-1 text-[12px] leading-5 text-tx-tertiary transition-colors hover:bg-hover hover:text-tx-secondary"
            >
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" />
              <span className="truncate">
                {duration
                  ? t("chat.taskCompletedWithDuration", { duration })
                  : t("chat.taskCompleted")}
              </span>
              <span className="text-tx-muted opacity-60 transition-opacity group-hover/task:opacity-100">
                {open ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
              </span>
            </button>
          )}

          {open && processEntries.map((entry) => renderEntry(entry))}

          {finalEntry && renderEntry(finalEntry, true)}
        </>
      )}
    </div>
  );
};
