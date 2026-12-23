import type { AgentStreamEvent, AssistantContentPart, DisplayEntry, SessionLoadedState, TokenUsage } from "../types/ipc.ts";
import { applyContextUsage } from "../lib/contextStats.ts";
import { finalizeOpenThinking } from "./sessionDeltaBuffer.ts";
import type { SessionRunState } from "./sessionRunState.ts";

type MessageEndEvent = Extract<AgentStreamEvent, { type: "messageEnd" }>;

export function buildAssistantEntry(
  event: MessageEndEvent,
  content: AssistantContentPart[],
  usage: TokenUsage | undefined,
  timestamp = new Date().toISOString(),
  now = Date.now(),
): DisplayEntry {
  return {
    kind: "message",
    id: event.entryId,
    timestamp,
    message: {
      role: "assistant",
      content,
      api: event.api,
      provider: event.provider,
      model: event.modelId,
      usage,
      stopReason: event.stopReason,
      timestamp: now,
    },
  };
}

export interface FinishedAssistantMessage {
  runState: SessionRunState;
  entry: DisplayEntry | null;
  current: SessionLoadedState | undefined;
  thinkingDurationsByEntryId: Record<string, Record<number, number>>;
}

function normalizedUsage(
  event: MessageEndEvent,
  streaming: NonNullable<SessionRunState["streaming"]>,
  now: number,
): TokenUsage | undefined {
  const usage = event.usage;
  if (!usage || usage.durationMs !== undefined) return usage;
  return {
    ...usage,
    durationMs: Math.max(0, now - streaming.startedAt),
    ttftMs: usage.ttftMs ?? (
      streaming.firstTokenAt !== undefined
        ? Math.max(0, streaming.firstTokenAt - streaming.startedAt)
        : undefined
    ),
  };
}

export function finishAssistantMessage(
  state: SessionRunState,
  current: SessionLoadedState | undefined,
  thinkingDurationsByEntryId: Record<string, Record<number, number>>,
  event: MessageEndEvent,
  now: number,
  timestamp: string,
): FinishedAssistantMessage {
  const streaming = state.streaming;
  if (!streaming) {
    return { runState: state, entry: null, current, thinkingDurationsByEntryId };
  }

  const usage = normalizedUsage(event, streaming, now);
  const entry = buildAssistantEntry(event, streaming.parts.filter(Boolean), usage, timestamp, now);
  const hasActiveTool = Object.values(state.liveTools).some(
    (tool) => tool.status === "running" || tool.status === "streamingArgs",
  );
  const thinkingDurations = finalizeOpenThinking(streaming, now);
  const nextThinkingDurations = Object.keys(thinkingDurations).length > 0
    ? { ...thinkingDurationsByEntryId, [event.entryId]: thinkingDurations }
    : thinkingDurationsByEntryId;
  return {
    runState: {
      ...state,
      streaming: null,
      waitingForModel: !hasActiveTool && event.stopReason === "toolUse",
      pendingEntries: [...state.pendingEntries, entry],
    },
    entry,
    current: current
      ? {
          ...current,
          linearEntries: [...current.linearEntries, entry],
          contextStats: applyContextUsage(current.contextStats, usage, event.contextTokens),
        }
      : undefined,
    thinkingDurationsByEntryId: nextThinkingDurations,
  };
}
