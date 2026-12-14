import type { SessionLoadedState, SessionSummary } from "../types/ipc.ts";

export interface SessionRenameState {
  current: SessionLoadedState | null;
  sessions: SessionSummary[];
}

export function renameSessionInState(
  state: SessionRenameState,
  sessionId: string,
  name: string,
): SessionRenameState {
  const current = state.current?.sessionId === sessionId
    ? { ...state.current, name }
    : state.current;
  const sessions = state.sessions.map((session) =>
    session.sessionId === sessionId ? { ...session, name } : session,
  );
  if (current === state.current && sessions.every((session, index) => session === state.sessions[index])) {
    return state;
  }
  return { current, sessions };
}
