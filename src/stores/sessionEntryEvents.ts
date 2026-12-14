import type { DisplayEntry, SessionLoadedState } from "../types/ipc.ts";
import type { SessionRunState } from "./sessionRunState.ts";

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
