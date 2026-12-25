import type { SubagentTreeSnapshot } from "@/types/ipc";

export interface SubagentInspectorTarget {
  rootSessionId: string;
  childId: string;
}

export interface SubagentState {
  subagentTrees: Record<string, SubagentTreeSnapshot>;
  subagentInspectorTarget: SubagentInspectorTarget | null;
}

export function createEmptySubagentState(): SubagentState {
  return {
    subagentTrees: {},
    subagentInspectorTarget: null,
  };
}

export function setSubagentInspectorTarget(
  state: SubagentState,
  target: SubagentInspectorTarget | null,
): SubagentState {
  return { ...state, subagentInspectorTarget: target };
}

export function updateSubagentTreeState(
  state: SubagentState,
  sessionId: string,
  snapshot: SubagentTreeSnapshot,
  includeRoot = true,
): SubagentState {
  return {
    ...state,
    subagentTrees: {
      ...state.subagentTrees,
      [sessionId]: snapshot,
      ...(includeRoot ? { [snapshot.rootSessionId]: snapshot } : {}),
    },
  };
}

export function removeSubagentSessionState(
  state: SubagentState,
  sessionId: string,
): SubagentState {
  const subagentTrees = Object.fromEntries(
    Object.entries(state.subagentTrees).filter(
      ([key, snapshot]) => key !== sessionId && snapshot.rootSessionId !== sessionId,
    ),
  );
  const target = state.subagentInspectorTarget;

  return {
    subagentTrees,
    subagentInspectorTarget:
      target?.rootSessionId === sessionId || target?.childId === sessionId ? null : target,
  };
}
