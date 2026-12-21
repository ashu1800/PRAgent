import { durations } from "./motionTokens.ts";

/**
 * Motion maths for the streaming "slide" (borrowed from dsh-claude-style D95).
 *
 * While the reader follows the tail, every growth pins the scroll position to the
 * end, which moves everything above the last line up by the growth in a single
 * frame. The slide puts the content back down by that growth with a compositor
 * `transform` and glides it to rest, so the text walks upward instead of jumping.
 *
 * The rules that matter:
 *  - a new growth restarts the slide from the distance still carried, so the
 *    carried distance converges on one growth instead of stacking;
 *  - the duration follows the gap between two growths, capped by the glide token,
 *    so a fast stream never lags behind the tail;
 *  - a burst is glided no farther than the lead.
 *
 * Pure functions so the behaviour can be tested without a DOM.
 */

/** Longest glide, in ms: the arrival is over before the next piece normally lands. */
export const SLIDE_MAX_MS = durations.layout;
/** Shortest glide, in ms: below this the motion reads as a jump. */
export const SLIDE_MIN_MS = 60;
/** Longest stretch a single glide carries, in px. */
export const SLIDE_MAX_PX = 1200;
/** A pause longer than this means the stream stopped and started again. */
const SLIDE_GAP_RESET_MS = 400;

/** Duration for a growth that followed the previous one `gapMs` ago. */
export function slideDurationMs(gapMs: number | null, overlap = false): number {
  if (gapMs === null || gapMs > SLIDE_GAP_RESET_MS) return SLIDE_MAX_MS;
  // 连续换行时，让下一行接手仍在移动的上一行，避免每行都减速到零再起步。
  const duration = Math.max(SLIDE_MIN_MS, gapMs);
  return Math.min(SLIDE_MAX_MS, overlap ? duration * 2 : duration);
}

/**
 * Smooths the arrival cadence across chunks (borrowed from `dsh-claude-style` D95):
 * faster chunks immediately tighten the ceiling so offsets never stack, while
 * slower arrivals ease toward the new pace.
 */
export function smoothGrowthGapMs(prevGapMs: number | null, currentGapMs: number | null): number | null {
  if (currentGapMs === null || !Number.isFinite(currentGapMs) || currentGapMs < 0) return null;
  if (currentGapMs > SLIDE_GAP_RESET_MS) return null;
  if (prevGapMs === null || !Number.isFinite(prevGapMs) || prevGapMs <= 0) return currentGapMs;
  return Math.min(currentGapMs, prevGapMs * 0.6 + currentGapMs * 0.4);
}

/** Distance a new growth starts from: what the running glide still carries plus the growth, capped. */
export function nextSlideFrom(carriedPx: number, grewPx: number): number {
  const carried = Number.isFinite(carriedPx) && carriedPx > 0 ? carriedPx : 0;
  const grew = Number.isFinite(grewPx) && grewPx > 0 ? grewPx : 0;
  return Math.min(SLIDE_MAX_PX, carried + grew);
}

/**
 * 先让动画整体按原曲线缓动，再让关键帧每次移动一个物理像素。
 * N 个像素包含首尾共 N+1 个位置。jump-none 在两端都没有额外跳变。
 */
export function pixelAlignedSlide(distance: number, pixelRatio: number) {
  const ratio = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1;
  const pixels = Math.round(distance * ratio);
  if (pixels < 1) return null;
  const steps = pixels + 1;
  return {
    from: pixels / ratio,
    easing: `steps(${steps}, jump-none)`,
    // getComputedTiming().progress 已应用整体缓动，尚未应用关键帧的 steps。
    offsetAt(progress: number) {
      return Math.max(0, pixels - Math.floor(progress * steps)) / ratio;
    },
  };
}

export interface SlideGate {
  /** The viewport is following the tail. */
  following: boolean;
  /** Content is streaming right now. */
  streaming: boolean;
  /** The reader asked for less motion. */
  reducedMotion: boolean;
  /** The answer-start hold owns the position; nothing may slide under it. */
  holding: boolean;
  /** A user-driven disclosure change owns the layout for this moment. */
  userIntent: boolean;
  /** A `Collapse` height transition is actively animating right now. */
  collapseBusy?: boolean;
  /** Scroll delta produced by this commit's pin, in px. */
  grewPx: number;
}

/**
 * Computes the net slide distance for a scroll step:
 * restoring `scrollTop` after a bottom-spacer collapse compensation (`restoredClamp`) or a frame
 * without positive net `scrollHeight` growth (`grewPx <= 0`) must never trigger a downward slide.
 */
export function resolveSlideGrowthPx(params: {
  movedPx: number;
  grewPx: number;
  restoredClamp: boolean;
}): number {
  if (params.restoredClamp) return 0;
  if (!Number.isFinite(params.movedPx) || !Number.isFinite(params.grewPx)) return 0;
  if (params.movedPx <= 0 || params.grewPx <= 0) return 0;
  return Math.min(params.movedPx, params.grewPx);
}

/** Whether a commit's growth should be drawn as a glide. */
export function shouldSlide(gate: SlideGate): boolean {
  if (!gate.following || gate.holding || gate.userIntent || gate.collapseBusy) return false;
  if (gate.reducedMotion || !gate.streaming) return false;
  return gate.grewPx > 0.5 && gate.grewPx <= SLIDE_MAX_PX;
}
