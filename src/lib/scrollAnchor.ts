/**
 * Scroll reconciliation for the conversation scroller.
 *
 * The chat needs two opposite behaviours from the same element:
 *  - while the assistant streams, the viewport must follow the bottom;
 *  - while the user reads history, any layout change *above* the viewport (a
 *    thinking block collapsing, a tool group folding, an image loading) must not
 *    move what they are reading.
 *
 * Writing `scrollTop = scrollHeight` on every resize (the previous approach)
 * only satisfies the first case and makes every collapse yank the content. This
 * module decides between "stick to the bottom" and "hold the reading anchor"
 * using two snapshots taken before and after the layout change.
 *
 * It is intentionally DOM-free so the rules can be unit tested.
 */

export interface ScrollSnapshot {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  /**
   * Top edge of the element the reader is anchored to, in the scroller's own
   * client coordinates (i.e. `anchorRect.top - scrollerRect.top`). `null` when
   * no anchor is available.
   */
  anchorTop: number | null;
}

export interface ScrollCorrectionOptions {
  /** True while the viewport should follow the newest content. */
  autoStick: boolean;
  /** Distance from the bottom still considered "at the bottom" (default `BOTTOM_SLACK_PX`). */
  bottomSlack?: number;
}

export type ScrollCorrection =
  /** Pin to the bottom (content grew while following). */
  | { kind: "stick"; top: number }
  /** Move by `delta` so the anchor keeps its on-screen position. */
  | { kind: "compensate"; top: number; delta: number }
  /** Leave the scroll position alone. */
  | { kind: "hold" };

const HOLD: ScrollCorrection = { kind: "hold" };
const EPSILON = 0.5;

/**
 * Distance from the bottom that still counts as "at the bottom" for following the stream.
 *
 * One definition for every consumer (tail-following, `planScrollCorrection` and the
 * "back to bottom" hint) so they cannot drift apart.
 *
 * It is a tolerance, not a guarantee that nothing is behind the docked composer: measured on a
 * 892px-tall scroller, the last turn's bottom edge sits ~39px behind the composer at exactly
 * this distance. Staying inside it still leaves the reader looking at the newest turn.
 */
export const BOTTOM_SLACK_PX = 64;

function maxScrollTop(snapshot: Pick<ScrollSnapshot, "scrollHeight" | "clientHeight">): number {
  return Math.max(0, snapshot.scrollHeight - snapshot.clientHeight);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Decides what `scrollTop` should become after the layout changed from `prev`
 * to `next`.
 *
 * Order of preference:
 *  1. Following the stream and the reader was at the bottom → stay at the bottom.
 *  2. Otherwise keep the reading anchor pixel-stable.
 *  3. No anchor → fall back to the height delta (a collapse above the viewport
 *     always equals that delta).
 */
export function planScrollCorrection(
  prev: ScrollSnapshot,
  next: ScrollSnapshot,
  options: ScrollCorrectionOptions
): ScrollCorrection {
  const slack = options.bottomSlack ?? BOTTOM_SLACK_PX;
  const limit = maxScrollTop(next);
  const heightChanged = Math.abs(next.scrollHeight - prev.scrollHeight) >= EPSILON;
  const clientHeightChanged = Math.abs(next.clientHeight - prev.clientHeight) >= EPSILON;

  if (options.autoStick) {
    const distanceBefore = prev.scrollHeight - prev.scrollTop - prev.clientHeight;
    if ((heightChanged || clientHeightChanged) && distanceBefore <= slack) {
      return { kind: "stick", top: limit };
    }
  }

  if (prev.anchorTop !== null && next.anchorTop !== null) {
    const delta = next.anchorTop - prev.anchorTop;
    if (Math.abs(delta) < EPSILON) return HOLD;
    const top = clamp(prev.scrollTop + delta, 0, limit);
    if (Math.abs(top - next.scrollTop) < EPSILON) return HOLD;
    return { kind: "compensate", top, delta };
  }

  if (!heightChanged) return HOLD;
  const delta = next.scrollHeight - prev.scrollHeight;
  // Without an anchor, positive growth almost always happens below the viewport
  // (streaming text at the tail); never drag a reader who scrolled up downward.
  if (delta > 0) return HOLD;
  const top = clamp(prev.scrollTop + delta, 0, limit);
  if (Math.abs(top - next.scrollTop) < EPSILON) return HOLD;
  return { kind: "compensate", top, delta };
}

/** `scrollTop` that pins the viewport to the bottom for the given metrics. */
export function bottomScrollTop(snapshot: Pick<ScrollSnapshot, "scrollHeight" | "clientHeight">): number {
  return maxScrollTop(snapshot);
}

/**
 * Raw distance to the scroll floor; used only as a fallback when the DOM content/composer
 * anchors are unavailable. Product visibility comes from `hasHiddenConversationTail`, because
 * bottom spacer air makes the scroll floor a misleading proxy for hidden conversation.
 */
export function hasHiddenTail(
  snapshot: Pick<ScrollSnapshot, "scrollTop" | "scrollHeight" | "clientHeight">,
  slack: number = BOTTOM_SLACK_PX
): boolean {
  return maxScrollTop(snapshot) - snapshot.scrollTop > slack;
}

/**
 * Whether real conversation content is hidden below the visible reading area.
 *
 * The scroller can contain bottom spacer air (used to hold prose steady while a
 * thinking block collapses) and the docked composer. Measuring against the scroll
 * floor would count that blank air as content and show "back to bottom" while the
 * latest reply is still fully visible. Compare the content bottom with the top of
 * the sticky composer instead, so only content pushed behind/below the composer
 * counts as hidden.
 */
export function hasHiddenConversationTail(
  contentBottom: number,
  visibleBottom: number,
  slack: number = BOTTOM_SLACK_PX
): boolean {
  return contentBottom - visibleBottom > slack;
}

export interface BottomSpacerAdjustment {
  nextSpacerPx: number;
  nextEffectiveScrollHeight: number;
}

export const MIN_CONTENT_VISIBLE_ABOVE_SPACER_PX = 220;

export interface IdleSpacerTrimResult {
  nextSpacerPx: number;
  nextScrollTop: number | null;
}

/**
 * Transfers vertical height lost by automatic collapses (e.g. a streaming thinking
 * block finishing) into a temporary bottom spacer so already-rendered prose stays
 * at the same vertical position, then consumes that spacer as new content grows.
 * Caps the spacer against the usable viewport above any docked footer so blank air
 * cannot dominate the conversation viewport.
 */
export function adjustBottomSpacerForAutoCollapse(params: {
  currentSpacerPx: number;
  prevContentHeight: number;
  nextContentHeight: number;
  prevScrollHeight: number;
  nextScrollHeight: number;
  clientHeight: number;
  footerHeightPx?: number;
  maxSpacerCapPx?: number;
  autoStick: boolean;
  absorbCollapse: boolean;
}): BottomSpacerAdjustment {
  const {
    currentSpacerPx,
    prevContentHeight,
    nextContentHeight,
    prevScrollHeight,
    nextScrollHeight,
    clientHeight,
    footerHeightPx = 0,
    maxSpacerCapPx,
    autoStick,
    absorbCollapse,
  } = params;

  if (!autoStick) {
    return {
      nextSpacerPx: currentSpacerPx,
      nextEffectiveScrollHeight: nextScrollHeight,
    };
  }

  const deltaContent = nextContentHeight - prevContentHeight;
  const hasOverflow = prevScrollHeight > clientHeight + EPSILON || currentSpacerPx > 0;
  const usableViewport = Math.max(0, clientHeight - Math.max(0, footerHeightPx));
  const viewportCap = Math.max(0, usableViewport - MIN_CONTENT_VISIBLE_ABOVE_SPACER_PX);
  const maxSpacerPx =
    maxSpacerCapPx !== undefined ? Math.min(maxSpacerCapPx, viewportCap) : viewportCap;

  if (deltaContent < -EPSILON && absorbCollapse && hasOverflow) {
    const rawNextSpacer = currentSpacerPx + -deltaContent;
    const nextSpacerPx = Math.max(currentSpacerPx, Math.min(maxSpacerPx, rawNextSpacer));
    const added = Math.max(0, nextSpacerPx - currentSpacerPx);
    return {
      nextSpacerPx,
      nextEffectiveScrollHeight: Math.max(clientHeight, nextScrollHeight + added),
    };
  }

  if (deltaContent > EPSILON && currentSpacerPx > 0) {
    const consumed = Math.min(currentSpacerPx, deltaContent);
    const nextSpacerPx = Math.max(0, currentSpacerPx - consumed);
    return {
      nextSpacerPx,
      nextEffectiveScrollHeight: Math.max(clientHeight, nextScrollHeight - consumed),
    };
  }

  return {
    nextSpacerPx: currentSpacerPx,
    nextEffectiveScrollHeight: nextScrollHeight,
  };
}

/**
 * Reclaims leftover bottom spacer once the session is idle and the user scrolls:
 * - Scrolling up shaves only the off-screen tail below the viewport (zero visual shift).
 * - Scrolling down stops cleanly at the last real message instead of entering empty space.
 */
export function trimBottomSpacerOnIdleScroll(params: {
  currentSpacerPx: number;
  contentHeight: number;
  footerHeightPx?: number;
  scrollTop: number;
  clientHeight: number;
  movedDown: boolean;
}): IdleSpacerTrimResult {
  const {
    currentSpacerPx,
    contentHeight,
    footerHeightPx = 0,
    scrollTop,
    clientHeight,
    movedDown,
  } = params;
  if (currentSpacerPx <= 0) {
    return { nextSpacerPx: 0, nextScrollTop: null };
  }
  const effectiveContentHeight = contentHeight + Math.max(0, footerHeightPx);
  const realFloor = Math.max(0, effectiveContentHeight - clientHeight);
  if (movedDown && scrollTop >= realFloor - EPSILON) {
    return {
      nextSpacerPx: 0,
      nextScrollTop: scrollTop > realFloor + EPSILON ? realFloor : null,
    };
  }
  const visibleTail = Math.max(0, scrollTop + clientHeight - effectiveContentHeight);
  const nextSpacerPx = Math.min(currentSpacerPx, visibleTail);
  return {
    nextSpacerPx: nextSpacerPx <= EPSILON ? 0 : nextSpacerPx,
    nextScrollTop: null,
  };
}
