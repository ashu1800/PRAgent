export interface SmoothStepResult {
  nextLen: number;
  nextCarry: number;
}

/**
 * Pure frame-stepping calculation for smooth text reveal.
 * Balances responsive catch-up for large SSE bursts with buttery frame-by-frame pacing.
 */
export function advanceSmoothCursor(
  displayedLen: number,
  target: string,
  dtMs: number,
  carry: number
): SmoothStepResult {
  const remaining = target.length - displayedLen;
  if (remaining <= 0) {
    return { nextLen: target.length, nextCarry: 0 };
  }

  // Clamp frame delta to avoid huge jumps after tab backgrounding.
  const clampedDt = Math.min(48, Math.max(4, dtMs));
  // Drain burst backlogs smoothly over ~110ms (or ~60ms for very large backlogs).
  const drainHorizonMs = remaining > 600 ? 60 : 110;
  const minCharsPerSec = remaining > 120 ? 120 : 48;
  const charsPerSec = Math.max(minCharsPerSec, (remaining * 1000) / drainHorizonMs);

  const budget = carry + (charsPerSec * clampedDt) / 1000;
  let step = Math.floor(budget);
  let nextCarry = budget - step;

  // Ensure steady forward tick even on high-refresh-rate frames when backlog is tiny.
  if (step === 0 && remaining >= 1 && budget >= 0.45) {
    step = 1;
    nextCarry = 0;
  }

  let nextLen = Math.min(target.length, displayedLen + step);
  // Avoid splitting a UTF-16 surrogate pair mid-character.
  if (nextLen > displayedLen && nextLen < target.length) {
    const code = target.charCodeAt(nextLen - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      nextLen += 1;
    }
  }

  if (nextLen >= target.length) {
    return { nextLen: target.length, nextCarry: 0 };
  }
  return { nextLen, nextCarry };
}

export interface ReasoningStepInput {
  /** Full measured height of the inner thinking text block in pixels. */
  textHeightPx: number;
  /** Current visual translateY offset (>= 0) in pixels. */
  currentOffsetPx: number;
  /** Maximum viewport height in pixels before capping and sliding via translateY (default 280). */
  capPx?: number;
  /** Elapsed ms since previous step commit; adapts speed during sustained bursts. */
  sinceLastStepMs?: number | null;
  /** Nominal transition duration in ms (defaults to 280ms; adapts up to 500ms at slower rates). */
  baseDurationMs?: number;
}

export interface ReasoningStepResult {
  windowHeightPx: number;
  capped: boolean;
  targetOffsetPx: number;
  transitionMs: number;
}

const DEFAULT_REASON_CAP_PX = 280;
const DEFAULT_STEP_DURATION_MS = 280;
const MAX_STEP_DURATION_MS = 500;
const MIN_STEP_DURATION_MS = 110;

/**
 * Computes sliding viewport height, capped mask state, target translateY offset, and adaptive
 * transition duration for GPU-composited reasoning streaming (`dsh-claude-style` motion).
 */
export function computeReasoningStep(input: ReasoningStepInput): ReasoningStepResult {
  const capPx = Math.max(40, input.capPx ?? DEFAULT_REASON_CAP_PX);
  const safeHeight = Math.max(0, Math.ceil(input.textHeightPx));
  const capped = safeHeight > capPx;
  const windowHeightPx = capped ? capPx : safeHeight;
  const targetOffsetPx = capped ? Math.max(0, safeHeight - capPx) : 0;

  if (!capped || targetOffsetPx <= input.currentOffsetPx) {
    return {
      windowHeightPx,
      capped,
      targetOffsetPx,
      transitionMs: MIN_STEP_DURATION_MS,
    };
  }

  const deltaPx = targetOffsetPx - input.currentOffsetPx;
  const baseMs = input.baseDurationMs ?? DEFAULT_STEP_DURATION_MS;
  let transitionMs = baseMs;

  if (typeof input.sinceLastStepMs === "number" && input.sinceLastStepMs > 0) {
    transitionMs = Math.min(
      MAX_STEP_DURATION_MS,
      Math.max(MIN_STEP_DURATION_MS, input.sinceLastStepMs * 0.9)
    );
  }
  if (deltaPx > 80) {
    transitionMs = Math.min(transitionMs, 160);
  }

  return {
    windowHeightPx,
    capped,
    targetOffsetPx,
    transitionMs: Math.round(transitionMs),
  };
}
