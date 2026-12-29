/**
 * 结算 Toast 经过 `elapsedMs` 后的剩余时长（毫秒）。
 * 时长非正时视为不自动关闭。
 */
export function settleToastRemaining(remainingMs: number, elapsedMs: number, durationMs: number): number {
  if (durationMs <= 0) return 0;
  const left = remainingMs - Math.max(0, elapsedMs);
  return Math.max(0, Math.min(durationMs, left));
}

/** 进度条比例：0 为已结束，1 为满格。 */
export function toastProgressScale(remainingMs: number, durationMs: number): number {
  if (durationMs <= 0) return 0;
  return Math.max(0, Math.min(1, remainingMs / durationMs));
}
