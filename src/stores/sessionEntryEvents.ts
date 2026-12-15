import type { ContextStats, DisplayEntry, SessionLoadedState } from "../types/ipc.ts";
import type { SessionRunState } from "./sessionRunState.ts";

export function applySessionContextStats(
  session: SessionLoadedState,
  contextStats?: ContextStats,
): SessionLoadedState {
  if (!contextStats || session.contextStats === contextStats) return session;
  return { ...session, contextStats };
}

export function appendPendingSessionEntry(
  state: SessionRunState,
  entry: DisplayEntry,
): SessionRunState {
  if (state.pendingEntries.some((item) => item.id === entry.id)) return state;
  return { ...state, pendingEntries: [...state.pendingEntries, entry] };
}

export function appendLoadedSessionEntry(
  session: SessionLoadedState,
  entry: DisplayEntry,
): SessionLoadedState {
  if (session.linearEntries.some((item) => item.id === entry.id)) return session;
  return {
    ...session,
    linearEntries: [...session.linearEntries, entry],
    recoveredInputs: session.recoveredInputs?.filter((item) => item.id !== entry.id),
  };
}

export function setLoadedSessionEntryLabel(
  session: SessionLoadedState,
  entryId: string,
  label: string | null,
): SessionLoadedState {
  const index = session.linearEntries.findIndex((entry) => entry.id === entryId);
  if (index < 0) return session;
  const entry = session.linearEntries[index];
  if (entry.kind !== "message" || (entry.label ?? null) === label) return session;
  const linearEntries = [...session.linearEntries];
  const updated = { ...entry };
  if (label === null) delete updated.label;
  else updated.label = label;
  linearEntries[index] = updated;
  return { ...session, linearEntries };
}
