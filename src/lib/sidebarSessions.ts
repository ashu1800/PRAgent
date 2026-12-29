/** How many recent sessions a workspace shows before the rest fold away. */
export const SIDEBAR_SESSION_PREVIEW_LIMIT = 3;

/** Match a workspace search against its filesystem path and optional user-facing alias. */
export function matchesSidebarWorkspaceQuery(
  query: string,
  workspacePath: string,
  workspaceAlias = ""
): boolean {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return true;
  return [workspacePath, workspaceAlias].some((value) =>
    value.toLocaleLowerCase().includes(normalizedQuery)
  );
}
export interface SidebarSessionSliceOptions {
  /** Pinned sessions always stay visible, wherever they sort in the list. */
  pinned?: ReadonlySet<string>;
  /** The session currently open in the main view must stay visible while browsing older work. */
  activeSessionId?: string | null;
  /** User asked to see everything for this workspace. */
  expanded?: boolean;
  /** A search must never hide a matched session behind a "show more" row. */
  searching?: boolean;
  limit?: number;
}

export interface SidebarSessionSlice<T> {
  visible: T[];
  hidden: T[];
  /** True when a fold/unfold affordance is warranted at all. */
  truncated: boolean;
}

/**
 * Whether the fold toggle should be rendered at all.
 *
 * When expanded the list is fully visible, so the toggle must stay available to collapse it.
 * When collapsed it is only meaningful if something actually folded away: the active or a
 * pinned session can fill the preview, and then a "show the other 0 sessions" row would be
 * dead UI.
 */
export function shouldShowSidebarSessionFold<T>(
  slice: SidebarSessionSlice<T>,
  expanded: boolean
): boolean {
  if (!slice.truncated) return false;
  return expanded || slice.hidden.length > 0;
}

/**
 * Splits one workspace's sessions into the recent preview and the folded remainder.
 *
 * The list is already ordered (pinned first, then most recent). We keep the first
 * `limit` entries plus any pinned or currently open session, so pinning or opening
 * an old session never makes it disappear behind "show more". Ordering is preserved
 * and the fold is purely presentational: nothing is deleted or unloaded.
 */
export function splitSidebarSessions<T extends { sessionId: string }>(
  sessions: readonly T[],
  options: SidebarSessionSliceOptions = {}
): SidebarSessionSlice<T> {
  const limit = Math.max(1, options.limit ?? SIDEBAR_SESSION_PREVIEW_LIMIT);
  const truncated = sessions.length > limit;
  const showAll = !truncated || options.expanded || options.searching;
  if (showAll) {
    return { visible: [...sessions], hidden: [], truncated };
  }

  const pinned = options.pinned;
  const activeId = options.activeSessionId ?? null;
  const kept = new Set(sessions.slice(0, limit).map((session) => session.sessionId));

  const visible: T[] = [];
  const hidden: T[] = [];
  for (const session of sessions) {
    const mustKeep =
      kept.has(session.sessionId) ||
      (pinned?.has(session.sessionId) ?? false) ||
      (activeId !== null && session.sessionId === activeId);
    (mustKeep ? visible : hidden).push(session);
  }
  return { visible, hidden, truncated };
}
