/**
 * Whether a wheel tick landed inside a nested scroller that will consume (or contain) it, so
 * the outer conversation scroller should leave the tick alone and keep its auto-stick.
 *
 * Context: the chat scroller is the only element that owns "stick to bottom". Wheel events
 * bubble up from nested scroll areas (the streaming thinking block, code blocks, tool output),
 * and a scroll-up inside one of those is aimed at that element, not at the conversation.
 * Treating it as "the user scrolled the chat up" releases auto-stick while the chat itself
 * has not moved; new content then keeps growing underneath the composer.
 *
 * Walks from the event target up to (excluding) `boundary`, mirroring the browser's scroll
 * chaining rules:
 *  - a nested scroller that can still scroll in the tick's direction consumes it;
 *  - `overscroll-behavior: contain/none` on a nested scroller keeps the tick there even when
 *    it has nothing to scroll (Chromium applies it to every `overflow: auto` box, so the
 *    conversation never moves for such a tick);
 *  - any other ancestor passes the tick on, so a tick that reaches `boundary` really is
 *    aimed at the conversation.
 */
export function wheelTargetsNestedScroller(
  target: EventTarget | null,
  boundary: Element,
  deltaY: number
): boolean {
  // Duck-typed so the walk can be exercised with plain objects outside a DOM.
  let el = (target && typeof target === "object" ? target : null) as Element | null;
  while (el && el !== boundary) {
    if (nestedScrollerConsumesWheel(el, deltaY)) return true;
    el = el.parentElement;
  }
  return false;
}

function nestedScrollerConsumesWheel(el: Element, deltaY: number): boolean {
  if (typeof getComputedStyle !== "function") return false;
  const style = getComputedStyle(el);
  if (style.overflowY !== "auto" && style.overflowY !== "scroll") return false;
  const canScroll =
    el.scrollHeight > el.clientHeight &&
    (deltaY < 0
      ? el.scrollTop > 0
      : deltaY > 0
        ? el.scrollTop + el.clientHeight < el.scrollHeight
        : false);
  if (canScroll) return true;
  const overscroll = style.overscrollBehaviorY;
  return overscroll === "contain" || overscroll === "none";
}
