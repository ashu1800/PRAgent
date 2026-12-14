import { extractPartialToolArgs } from "../lib/agentHelpers.ts";
import type { AssistantContentPart } from "../types/ipc.ts";

export interface StreamingAssistantState {
  entryId: string;
  parts: AssistantContentPart[];
  startedAt: number;
  firstTokenAt?: number;
  thinkingStartedAt: Record<number, number>;
  thinkingDurationMs: Record<number, number>;
  toolArgsBuffers: Record<number, string>;
}

interface LiveToolState {
  arguments: Record<string, unknown>;
  output: string;
}

interface LiveInlineBashState {
  output: string;
}

export interface DeltaRunState {
  waitingForModel: boolean;
  streaming: StreamingAssistantState | null;
  liveTools: Record<string, LiveToolState>;
  liveInlineBash: LiveInlineBashState | null;
}

interface PendingDeltaBucket {
  text: Map<number, string>;
  thinking: Map<number, string>;
  toolArgs: Map<number, string>;
  toolOutput: Map<string, string>;
  inlineBashOutput: string;
  firstTokenAt: number;
}

const MAX_LIVE_OUTPUT_CHARS = 2_000_000;

export function appendCapped(existing: string, chunk: string): string {
  if (chunk.length >= MAX_LIVE_OUTPUT_CHARS) {
    return chunk.slice(-MAX_LIVE_OUTPUT_CHARS);
  }
  const next = existing + chunk;
  return next.length > MAX_LIVE_OUTPUT_CHARS
    ? next.slice(next.length - MAX_LIVE_OUTPUT_CHARS)
    : next;
}

export function finalizeOpenThinking(
  streaming: StreamingAssistantState,
  now: number,
): Record<number, number> {
  let nextDurations = streaming.thinkingDurationMs;
  for (const [rawIndex, started] of Object.entries(streaming.thinkingStartedAt)) {
    const index = Number(rawIndex);
    if (nextDurations[index] === undefined) {
      if (nextDurations === streaming.thinkingDurationMs) {
        nextDurations = { ...streaming.thinkingDurationMs };
      }
      nextDurations[index] = Math.max(0, now - started);
    }
  }
  return nextDurations;
}

function isToolCallPart(
  part: AssistantContentPart | undefined,
): part is Extract<AssistantContentPart, { type: "toolCall" }> {
  return part?.type === "toolCall";
}

export function createSessionDeltaBuffer<RunState extends DeltaRunState>(
  setRunState: (
    sessionId: string,
    updater: (previous: RunState) => RunState,
  ) => void,
) {
  const pending = new Map<string, PendingDeltaBucket>();
  let pendingFrame: number | null = null;

  function flush(sessionId?: string): void {
    const sessionIds = sessionId ? [sessionId] : Array.from(pending.keys());
    for (const currentSessionId of sessionIds) {
      const bucket = pending.get(currentSessionId);
      if (!bucket) continue;
      pending.delete(currentSessionId);
      if (
        bucket.text.size === 0 &&
        bucket.thinking.size === 0 &&
        bucket.toolArgs.size === 0 &&
        bucket.toolOutput.size === 0 &&
        bucket.inlineBashOutput.length === 0
      ) continue;

      setRunState(currentSessionId, (state) => {
        let nextStreaming = state.streaming;
        let nextLiveTools = state.liveTools;
        const hasStreamDeltas =
          bucket.text.size > 0 || bucket.thinking.size > 0 || bucket.toolArgs.size > 0;

        if (hasStreamDeltas && state.streaming) {
          const now = Date.now();
          const parts = [...state.streaming.parts];
          let nextThinkingStartedAt = state.streaming.thinkingStartedAt;
          let hasNonEmptyTextDelta = false;

          for (const [index, delta] of bucket.text) {
            if (delta.length > 0) hasNonEmptyTextDelta = true;
            const existing = parts[index];
            parts[index] = existing?.type === "text"
              ? { type: "text", text: existing.text + delta }
              : { type: "text", text: delta };
          }

          for (const [index, delta] of bucket.thinking) {
            if (nextThinkingStartedAt[index] === undefined) {
              if (nextThinkingStartedAt === state.streaming.thinkingStartedAt) {
                nextThinkingStartedAt = { ...state.streaming.thinkingStartedAt };
              }
              nextThinkingStartedAt[index] = bucket.firstTokenAt || now;
            }
            const existing = parts[index];
            parts[index] = existing?.type === "thinking"
              ? { ...existing, thinking: existing.thinking + delta }
              : { type: "thinking", thinking: delta };
          }

          let toolArgsBuffers = state.streaming.toolArgsBuffers;
          if (bucket.toolArgs.size > 0) {
            toolArgsBuffers = { ...toolArgsBuffers };
            for (const [index, chunk] of bucket.toolArgs) {
              const nextBuffer = (toolArgsBuffers[index] || "") + chunk;
              toolArgsBuffers[index] = nextBuffer;
              const part = parts[index];
              if (!isToolCallPart(part)) continue;

              const partialArguments = extractPartialToolArgs(nextBuffer);
              const partialKeys = Object.keys(partialArguments);
              const changed = partialKeys.some((key) => part.arguments[key] !== partialArguments[key]);
              if (!changed) continue;

              const argumentsValue = { ...part.arguments, ...partialArguments };
              parts[index] = { ...part, arguments: argumentsValue };
              const existingTool = nextLiveTools[part.id];
              if (existingTool) {
                if (nextLiveTools === state.liveTools) nextLiveTools = { ...state.liveTools };
                nextLiveTools[part.id] = { ...existingTool, arguments: argumentsValue };
              }
            }
          }

          const baseStreaming: StreamingAssistantState = {
            ...state.streaming,
            parts,
            thinkingStartedAt: nextThinkingStartedAt,
            firstTokenAt: state.streaming.firstTokenAt ?? bucket.firstTokenAt,
            toolArgsBuffers,
          };
          nextStreaming = {
            ...baseStreaming,
            thinkingDurationMs: hasNonEmptyTextDelta
              ? finalizeOpenThinking(baseStreaming, now)
              : baseStreaming.thinkingDurationMs,
          };
        }

        if (bucket.toolOutput.size > 0) {
          for (const [toolCallId, chunk] of bucket.toolOutput) {
            const existing = nextLiveTools[toolCallId];
            if (!existing) continue;
            if (nextLiveTools === state.liveTools) nextLiveTools = { ...state.liveTools };
            nextLiveTools[toolCallId] = {
              ...existing,
              output: appendCapped(existing.output, chunk),
            };
          }
        }

        let nextInlineBash = state.liveInlineBash;
        if (bucket.inlineBashOutput.length > 0 && state.liveInlineBash) {
          nextInlineBash = {
            ...state.liveInlineBash,
            output: appendCapped(state.liveInlineBash.output, bucket.inlineBashOutput),
          };
        }

        if (
          nextStreaming === state.streaming &&
          nextLiveTools === state.liveTools &&
          nextInlineBash === state.liveInlineBash
        ) return state;

        return {
          ...state,
          waitingForModel: hasStreamDeltas ? false : state.waitingForModel,
          streaming: nextStreaming,
          liveTools: nextLiveTools,
          liveInlineBash: nextInlineBash,
        };
      });
    }
  }

  function getOrCreateBucket(sessionId: string): PendingDeltaBucket {
    let bucket = pending.get(sessionId);
    if (!bucket) {
      bucket = {
        text: new Map(),
        thinking: new Map(),
        toolArgs: new Map(),
        toolOutput: new Map(),
        inlineBashOutput: "",
        firstTokenAt: Date.now(),
      };
      pending.set(sessionId, bucket);
    }
    return bucket;
  }

  function scheduleFlush(sessionId: string): void {
    if (typeof requestAnimationFrame !== "function") {
      flush(sessionId);
      return;
    }
    if (pendingFrame === null) {
      pendingFrame = requestAnimationFrame(() => {
        pendingFrame = null;
        flush();
      });
    }
  }

  return {
    flush,
    discard(sessionId: string): void {
      pending.delete(sessionId);
    },
    enqueueStreamDelta(
      sessionId: string,
      kind: "text" | "thinking" | "toolArgs",
      contentIndex: number,
      chunk: string,
    ): void {
      const bucket = getOrCreateBucket(sessionId);
      const target = bucket[kind];
      target.set(contentIndex, (target.get(contentIndex) || "") + chunk);
      scheduleFlush(sessionId);
    },
    enqueueToolOutputDelta(sessionId: string, toolCallId: string, chunk: string): void {
      const bucket = getOrCreateBucket(sessionId);
      bucket.toolOutput.set(toolCallId, (bucket.toolOutput.get(toolCallId) || "") + chunk);
      scheduleFlush(sessionId);
    },
    enqueueInlineBashDelta(sessionId: string, chunk: string): void {
      const bucket = getOrCreateBucket(sessionId);
      bucket.inlineBashOutput += chunk;
      scheduleFlush(sessionId);
    },
  };
}
