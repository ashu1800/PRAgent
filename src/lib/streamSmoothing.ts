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
  carry: number,
  quietMs = 0
): SmoothStepResult {
  // 连续输出时维持渐进节奏；停更后逐帧缩短追赶时间，不让末尾几个字拖到下一秒。
  const timeLeft = 200 - quietMs;
  const remaining = target.length - displayedLen;
  if (remaining <= 0 || timeLeft <= 0) {
    return { nextLen: target.length, nextCarry: 0 };
  }

  // Clamp frame delta to avoid huge jumps after tab backgrounding.
  const clampedDt = Math.min(48, Math.max(4, dtMs));
  // Drain burst backlogs smoothly over ~110ms (or ~60ms for very large backlogs).
  const drainHorizonMs = Math.min(remaining > 600 ? 60 : 110, timeLeft);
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
