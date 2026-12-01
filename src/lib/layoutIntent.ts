/**
 * Tracks user-initiated layout changes (expanding a thinking block, folding a
 * tool group, opening a turn's process list) and active collapse transitions.
 *
 * The chat reconciles `scrollTop` after every layout change so that automatic
 * collapses (a thinking preview finishing, a tool group folding itself) do not
 * drag the reading position around. An explicit toggle is different: the user
 * expects the clicked row to stay put and the content to open underneath it, so
 * the reconciliation steps aside for a short window after such a click.
 *
 * Separately, while any automatic/manual `Collapse` height transition is in
 * flight, `streamSlide` stands down so a downward compositor glide never fights
 * an active height transition (borrowed from `dsh-claude-style` D95).
 */
let suppressUntil = 0;
let collapseBusyUntil = 0;

export const USER_LAYOUT_INTENT_MS = 220;

/** Call from the click handler that changes a disclosure's height. */
export function markUserLayoutIntent(ms: number = USER_LAYOUT_INTENT_MS): void {
  if (typeof performance === "undefined") return;
  suppressUntil = Math.max(suppressUntil, performance.now() + ms);
}

/** True while a user-driven disclosure change should own the scroll position. */
export function isUserLayoutIntent(): boolean {
  return typeof performance !== "undefined" && performance.now() < suppressUntil;
}

/** Reserve a window while a `Collapse` height transition is actively animating. */
export function markCollapseBusy(ms: number): void {
  if (typeof performance === "undefined" || ms <= 0) return;
  collapseBusyUntil = Math.max(collapseBusyUntil, performance.now() + ms);
}

/** True while a `Collapse` transition is currently changing element height. */
export function isCollapseBusy(): boolean {
  return typeof performance !== "undefined" && performance.now() < collapseBusyUntil;
}

/** Test hook: forget any pending intent or collapse-busy window. */
export function resetUserLayoutIntent(): void {
  suppressUntil = 0;
  collapseBusyUntil = 0;
}
