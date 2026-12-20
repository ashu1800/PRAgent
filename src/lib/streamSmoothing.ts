export interface SmoothStepResult {
  nextLen: number;
  nextCarry: number;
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
  paceBursts = false
): SmoothStepResult {
  // 连续输出时维持渐进节奏；停更后逐帧缩短追赶时间，不让末尾几个字拖到下一秒。
  const timeLeft = 200 - quietMs;
  const remaining = target.length - displayedLen;
  if (remaining <= 0 || (!paceBursts && timeLeft <= 0)) {
    return { nextLen: target.length, nextCarry: 0 };
  }

  // A delayed frame should not spend an entire line's budget at once. Distribute
  // the remainder of a burst over the time left, including the current frame.
  const clampedDt = Math.min(paceBursts ? 24 : 48, Math.max(4, dtMs));
  const drainHorizonMs = paceBursts
    ? Math.min(140, Math.max(1, timeLeft + clampedDt))
    : Math.min(remaining > 600 ? 60 : 110, timeLeft);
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

  if (paceBursts) {
    // 普通积压不超过半行。超大包按剩余量放宽上限，停更后逐渐提速，
    // 越接近末尾步长越小，避免最后一帧直接补齐几百字。
    const catchUp = Math.min(Math.floor(-timeLeft), 24 + Math.ceil(remaining / 16));
    const limit = Math.max(24, Math.ceil(remaining / 64), catchUp);
    step = Math.min(step, limit);
    if (remaining <= 320 && timeLeft > 0) {
      // 空行分隔符一起消费，避免 Markdown 段落之间多等一帧。
      const newline = target.slice(displayedLen, displayedLen + step).search(/\n[^\n]/);
      if (newline > 0) step = newline + 1;
    }
  }

  const nextLen = snapSurrogateBoundary(target, displayedLen + step);

  if (nextLen >= target.length) {
    return { nextLen: target.length, nextCarry: 0 };
  }
  return { nextLen, nextCarry };
}
