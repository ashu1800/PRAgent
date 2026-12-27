export interface SmoothStepResult {
  nextLen: number;
  nextCarry: number;
}

/** Backlogs at or below this size are shown immediately; smoothing is only for real bursts. */
export const IMMEDIATE_BACKLOG_CHARS = 16;
/** A burst is spread over this window; larger performance budgets are met by a single frame. */
export const BURST_WINDOW_MS = 90;
/** Sparse arrival gaps at or above this threshold stretch pacing so output avoids sprint-and-freeze. */
export const SPARSE_BURST_MIN_GAP_MS = 260;
/** Maximum pacing horizon for sparse bursts so replies stay responsive while bridging gaps. */
export const SPARSE_BURST_MAX_HORIZON_MS = 400;
/** Gaps longer than this reset burst cadence tracking (new turn or idle pause). */
const BURST_CADENCE_RESET_MS = 2000;
/** Upper bound for one frame while the model is still streaming, below the 48-char jump budget. */
const ACTIVE_BURST_STEP_CHARS = 16;

export function updateBurstCadenceMs(prevCadenceMs: number | null, gapMs: number): number | null {
  if (!Number.isFinite(gapMs) || gapMs <= 0 || gapMs > BURST_CADENCE_RESET_MS) {
    return null;
  }
  if (prevCadenceMs === null || !Number.isFinite(prevCadenceMs) || prevCadenceMs <= 0) {
    return gapMs;
  }
  // 加速到包时更快收敛以防积压落后；减速时平滑拉长以覆盖脉冲空档。
  return gapMs < prevCadenceMs
    ? prevCadenceMs * 0.4 + gapMs * 0.6
    : prevCadenceMs * 0.6 + gapMs * 0.4;
}

export function sparseBurstHorizonMs(cadenceMs: number | null): number | undefined {
  if (cadenceMs === null || !Number.isFinite(cadenceMs) || cadenceMs < SPARSE_BURST_MIN_GAP_MS) {
    return undefined;
  }
  return Math.min(SPARSE_BURST_MAX_HORIZON_MS, Math.max(BURST_WINDOW_MS, cadenceMs * 0.78));
}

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
  paceBursts = false,
  sparseHorizonMs?: number
): SmoothStepResult {
  const remaining = target.length - displayedLen;
  if (remaining <= 0) {
    return { nextLen: target.length, nextCarry: 0 };
  }
  // 小积压（模型的普通增量）与尾部直接显示，不再按帧逐字慢放。
  if (remaining <= IMMEDIATE_BACKLOG_CHARS) {
    return { nextLen: target.length, nextCarry: 0 };
  }

  const hasSparseHorizon =
    sparseHorizonMs !== undefined && Number.isFinite(sparseHorizonMs) && sparseHorizonMs > BURST_WINDOW_MS;
  const activeWindowMs = hasSparseHorizon ? sparseHorizonMs : BURST_WINDOW_MS;
  const deadlineMs = hasSparseHorizon ? Math.max(200, sparseHorizonMs) : 200;

  // 非极光主题停更超过截止时间时尾部立即补齐；极光主题继续按上限追平，避免整屏硬闪。
  const timeLeft = deadlineMs - quietMs;
  if (!paceBursts && timeLeft <= 0) {
    return { nextLen: target.length, nextCarry: 0 };
  }

  // A delayed frame should not spend an entire line's budget at once. Distribute
  // the remainder of a burst over the short window left, including the current frame.
  const clampedDt = Math.min(48, Math.max(4, dtMs));
  const drainHorizonMs = paceBursts || hasSparseHorizon
    ? Math.min(activeWindowMs, Math.max(1, activeWindowMs - quietMs + clampedDt))
    : Math.min(remaining > 600 ? 60 : 110, Math.max(1, timeLeft));
  // 稀疏脉冲到包时放宽最低速率下限，让 40–200 字的包均匀铺开在到来间隔内。
  const minCharsPerSec = hasSparseHorizon ? 120 : remaining > 120 ? 1600 : 900;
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
    const limit = quietMs < activeWindowMs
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
