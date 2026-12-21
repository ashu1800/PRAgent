export interface BackdropAdaptation {
  readonly level: number;
  readonly scale: number;
  readonly fps: number;
  /** 记录一帧实际绘制时刻；档位变化时返回 true。 */
  sample(now: number): boolean;
  /** 暂停、调整尺寸或切换主题后重新开始采样，不把空档算作慢帧。 */
  reset(): void;
}

// 像素比和刷新率分档下降：先减像素，再减刷新，最后再减像素。
export const BACKDROP_QUALITY_LEVELS = [
  { scale: 1, fpsRatio: 1 },
  { scale: 0.75, fpsRatio: 1 },
  { scale: 0.75, fpsRatio: 0.5 },
  { scale: 0.5, fpsRatio: 0.5 },
] as const;

const WINDOW_MS = 500;
const BAD_FACTOR = 1.35;
const GOOD_FACTOR = 1.08;
const BAD_WINDOWS = 3;
const GOOD_WINDOWS = 4;
const BASE_RETRY_MS = 2000;
const MAX_BACKOFF_MS = 8000;
const STABLE_MS = 8000;
const MAX_GAP_MS = 1000;

/** 只根据实际绘制帧间隔评估负载；主线程 WebGL 与 Worker 共用同一状态机。 */
export function createBackdropAdaptation(baseFps = 60): BackdropAdaptation {
  let level = 0;
  let previous: number | undefined;
  let windowStart = 0;
  let frames = 0;
  let badStreak = 0;
  let goodStreak = 0;
  let upgradedAt: number | undefined;
  let retryAt = 0;
  let backoffMs = 0;

  const tierAt = (index: number) => BACKDROP_QUALITY_LEVELS[index];

  return {
    get level() {
      return level;
    },
    get scale() {
      return tierAt(level).scale;
    },
    get fps() {
      return baseFps * tierAt(level).fpsRatio;
    },
    reset() {
      previous = undefined;
      frames = 0;
      badStreak = 0;
      goodStreak = 0;
    },
    sample(now) {
      if (previous === undefined) {
        previous = now;
        windowStart = now;
        frames = 0;
        return false;
      }
      const delta = now - previous;
      if (delta <= 0) return false;
      if (delta > MAX_GAP_MS) {
        // 页面隐藏、休眠或调试暂停后重新统计，不把长空档算作持续慢帧。
        previous = now;
        windowStart = now;
        frames = 0;
        badStreak = 0;
        goodStreak = 0;
        return false;
      }
      previous = now;
      frames += 1;
      const elapsed = now - windowStart;
      if (elapsed < WINDOW_MS) return false;

      const averageMs = elapsed / frames;
      const tier = tierAt(level);
      const targetMs = 1000 / (baseFps * tier.fpsRatio);
      windowStart = now;
      frames = 0;

      // 升级后稳定运行足够久就清除退避，负载真正消退时不必按最长间隔等待。
      if (upgradedAt !== undefined && now - upgradedAt >= STABLE_MS) {
        upgradedAt = undefined;
        backoffMs = 0;
      }

      if (averageMs > targetMs * BAD_FACTOR) {
        goodStreak = 0;
        badStreak += 1;
      } else if (averageMs <= targetMs * GOOD_FACTOR) {
        badStreak = 0;
        goodStreak += 1;
      } else {
        badStreak = 0;
        goodStreak = 0;
      }

      if (badStreak >= BAD_WINDOWS && level < BACKDROP_QUALITY_LEVELS.length - 1) {
        level += 1;
        badStreak = 0;
        goodStreak = 0;
        // 升级后很快又掉帧，说明该档位仍撑不住：下一次尝试升档要等更久，避免来回抖动。
        backoffMs = upgradedAt !== undefined
          ? Math.min(MAX_BACKOFF_MS, Math.max(BASE_RETRY_MS, backoffMs * 2))
          : 0;
        retryAt = now + Math.max(BASE_RETRY_MS, backoffMs);
        upgradedAt = undefined;
        return true;
      }

      if (goodStreak >= GOOD_WINDOWS && level > 0 && now >= retryAt) {
        level -= 1;
        badStreak = 0;
        goodStreak = 0;
        upgradedAt = now;
        return true;
      }
      return false;
    },
  };
}
