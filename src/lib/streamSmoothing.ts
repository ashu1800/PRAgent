export interface SmoothStepResult {
  nextLen: number;
  nextCarry: number;
}

/** Backlogs at or below this size are shown immediately; smoothing is only for real bursts. */
export const IMMEDIATE_BACKLOG_CHARS = 16;
/** A burst is spread over this window; larger performance budgets are met by a single frame. */
export const BURST_WINDOW_MS = 90;
/** Upper bound for one frame while the model is still streaming, below the 48-char jump budget. */
const ACTIVE_BURST_STEP_CHARS = 16;

export function snapSurrogateBoundary(text: string, length: number): number {
  const end = Math.max(0, Math.min(text.length, length));
  const last = text.charCodeAt(end - 1);
  return end < text.length && last >= 0xd800 && last <= 0xdbff ? end + 1 : end;
}

/** Advance the visible prefix by one display frame, carrying fractional characters forward. */
export function advanceSmoothCursor(
  displayedLen: number,
  target: string,
  dtMs: number,
  carry: number,
  quietMs = 0,
  paceBursts = false
): SmoothStepResult {
  const remaining = target.length - displayedLen;
  if (remaining <= 0) {
    return { nextLen: target.length, nextCarry: 0 };
  }
  // 小积压（模型的普通增量）与尾部直接显示，不再按帧逐字慢放。
  if (remaining <= IMMEDIATE_BACKLOG_CHARS) {
    return { nextLen: target.length, nextCarry: 0 };
  }

  // 非极光主题停更超过 200ms 时尾部立即补齐；极光主题继续按上限追平，避免整屏硬闪。
  const timeLeft = 200 - quietMs;
  if (!paceBursts && timeLeft <= 0) {
    return { nextLen: target.length, nextCarry: 0 };
  }

  // A delayed frame should not spend an entire line's budget at once. Distribute
  // the remainder of a burst over the short window left, including the current frame.
  const clampedDt = Math.min(48, Math.max(4, dtMs));
  const drainHorizonMs = paceBursts
    ? Math.min(BURST_WINDOW_MS, Math.max(1, BURST_WINDOW_MS - quietMs + clampedDt))
    : Math.min(remaining > 600 ? 60 : 110, Math.max(1, timeLeft));
  // Keep pushing at a rate that matches fast models; the per-frame limit below prevents jumps.
  const minCharsPerSec = remaining > 120 ? 1600 : 900;
  const charsPerSec = Math.max(minCharsPerSec, (remaining * 1000) / drainHorizonMs);

  const budget = carry + (charsPerSec * clampedDt) / 1000;
  let step = Math.floor(budget);
  let nextCarry = budget - step;

  // Ensure steady forward tick on high-refresh-rate frames without discarding fractional carry.
  if (step === 0 && budget >= 0.45) {
    step = 1;
    nextCarry = Math.max(0, budget - step);
  }

  if (paceBursts) {
    // 按时间比例缩放每帧上限（60Hz 时最高 16 字，144Hz 时约 7 字，每秒速率保持一致），
    // 同时保持单帧上限不超过 ACTIVE_BURST_STEP_CHARS；停更后逐渐提速追赶。
    const activeFrameCap = Math.max(
      1,
      Math.min(ACTIVE_BURST_STEP_CHARS, Math.round((ACTIVE_BURST_STEP_CHARS * clampedDt) / 16))
    );
    const catchUp = Math.min(Math.max(0, Math.floor(-timeLeft)), 24 + Math.ceil(remaining / 16));
    const limit = quietMs < BURST_WINDOW_MS
      ? activeFrameCap
      : Math.max(ACTIVE_BURST_STEP_CHARS, Math.ceil(remaining / 64), catchUp);
    step = Math.min(step, limit);
  }

  const nextLen = snapSurrogateBoundary(target, displayedLen + step);

  if (nextLen >= target.length) {
    return { nextLen: target.length, nextCarry: 0 };
  }
  return { nextLen, nextCarry };
}
