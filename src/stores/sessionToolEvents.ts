import { finalizeOpenThinking } from "./sessionDeltaBuffer.ts";
import type { SessionRunState } from "./sessionRunState.ts";

export function startToolCall(
  state: SessionRunState,
  contentIndex: number,
  toolCallId: string,
  toolName: string,
  now: number,
): SessionRunState {
  if (!state.streaming) return state;

  const parts = [...state.streaming.parts];
  parts[contentIndex] = {
    type: "toolCall",
    id: toolCallId,
    name: toolName,
    arguments: {},
  };
  return {
    ...state,
    waitingForModel: false,
    streaming: {
      ...state.streaming,
      parts,
      thinkingDurationMs: finalizeOpenThinking(state.streaming, now),
      firstTokenAt: state.streaming.firstTokenAt ?? now,
      toolArgsBuffers: { ...state.streaming.toolArgsBuffers, [contentIndex]: "" },
    },
    liveTools: {
      ...state.liveTools,
      [toolCallId]: {
        toolCallId,
        toolName,
        arguments: {},
        status: "streamingArgs",
        output: "",
        startedAt: now,
      },
    },
  };
}

export function readyToolCall(
  state: SessionRunState,
  toolCallId: string,
  argumentsValue: Record<string, unknown>,
): SessionRunState {
  const liveTools = { ...state.liveTools };
  const existing = liveTools[toolCallId];
  if (existing) liveTools[toolCallId] = { ...existing, arguments: argumentsValue };
  if (!state.streaming) return { ...state, liveTools };

  const parts = state.streaming.parts.map((part) =>
    part?.type === "toolCall" && part.id === toolCallId
      ? { ...part, arguments: argumentsValue }
      : part,
  );
  return { ...state, liveTools, streaming: { ...state.streaming, parts } };
}

export function startToolExecution(
  state: SessionRunState,
  toolCallId: string,
  toolName: string,
  now: number,
): SessionRunState {
  const existing = state.liveTools[toolCallId] ?? {
    toolCallId,
    toolName,
    arguments: {},
    output: "",
  };
  return {
    ...state,
    waitingForModel: false,
    liveTools: {
      ...state.liveTools,
      [toolCallId]: {
        ...existing,
        status: "running",
        startedAt: existing.startedAt ?? now,
      },
    },
  };
}
