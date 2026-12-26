import { createBackdropAdaptation } from "./adaptation.ts";

export const BACKDROP_START_SECONDS = 1.6;

export interface BackdropState {
  width: number;
  height: number;
  dpr: number;
  dark: boolean;
  running: boolean;
}

export interface BackdropPlayer {
  update(state: BackdropState): void;
  dispose(): void;
}

export interface PlayerOptions {
  /** 持续慢帧时自动降低绘制分辨率和刷新率；默认关闭，2D 回退保持原始尺寸。 */
  adaptive?: boolean;
}

interface Painter {
  configure(state: BackdropState): void;
  draw(seconds: number): void;
  dispose?(): void;
}

// 时钟跟着画布走。只累计播放时间，恢复时不补画暂停期间的帧。
export function createPlayer(painter: Painter, fps: number, options?: PlayerOptions): BackdropPlayer {
  const adaptation = options?.adaptive ? createBackdropAdaptation(fps) : undefined;
  let interval = 1000 / fps;
  let targetFps = fps;
  let previous: BackdropState | undefined;
  let configured: BackdropState | undefined;
  let frame = 0;
  let seconds = BACKDROP_START_SECONDS;
  let last = 0;
  let next = 0;
  let lastTick = 0;
  let align = false;

  const renderState = (state: BackdropState): BackdropState => {
    const scale = adaptation?.scale ?? 1;
    return scale === 1 ? state : { ...state, dpr: state.dpr * scale };
  };
  const sameFrame = (a: BackdropState | undefined, b: BackdropState) =>
    !!a && a.width === b.width && a.height === b.height && a.dpr === b.dpr && a.dark === b.dark;

  const tick = (now: number) => {
    frame = requestAnimationFrame(tick);
    if (now - lastTick > Math.max(interval + 6, interval * 1.35)) align = true;
    lastTick = now;
    // 不让迟到的回调挤出连续两次绘制。
    if (now < next || (targetFps === 60 && now - last < 8)) return;
    // Worker 启动时刻与屏幕刷新不同步，首帧或回调中断后重新对齐。
    if (targetFps === 60 && align) {
      next = now - 1.5;
      align = false;
    }
    // 累计目标节拍，90/144 Hz 屏也能保持 60 FPS，漏帧时不补画。
    next += (1 + Math.floor((now - next) / interval)) * interval;
    if (adaptation?.sample(now)) {
      const nextFps = adaptation.fps;
      if (nextFps !== targetFps) {
        targetFps = nextFps;
        interval = 1000 / targetFps;
        next = now + interval - 0.5;
        align = targetFps === 60;
      }
      if (previous) {
        const rendered = renderState(previous);
        if (!sameFrame(configured, rendered)) {
          configured = rendered;
          // 调整绘制分辨率会清空画布，但紧接着同一帧就会重绘，不会留下黑屏。
          painter.configure(rendered);
        }
      }
    }
    // 保持 <= 1s 的真实时间同步，同时防止长时间休眠/后台切回时画面瞬间跳跃。
    const rawDt = Math.max(0, now - last);
    seconds += (rawDt > 1000 ? interval : rawDt) / 1000;
    last = now;
    painter.draw(seconds);
  };

  return {
    update(state) {
      const rendered = renderState(state);
      if (!sameFrame(configured, rendered)) {
        configured = rendered;
        adaptation?.reset();
        painter.configure(rendered);
        painter.draw(seconds);
      }
      if (state.running !== previous?.running) {
        if (state.running) {
          adaptation?.reset();
          last = performance.now();
          next = last + interval - 0.5;
          align = true;
          frame = requestAnimationFrame(tick);
        } else {
          cancelAnimationFrame(frame);
        }
      }
      previous = state;
    },
    dispose() {
      cancelAnimationFrame(frame);
      painter.dispose?.();
    },
  };
}
