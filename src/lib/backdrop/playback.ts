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

interface Painter {
  configure(state: BackdropState): void;
  draw(seconds: number): void;
  dispose?(): void;
}

// 时钟跟着画布走。只累计播放时间，恢复时不补画暂停期间的帧。
export function createPlayer(painter: Painter, fps: number): BackdropPlayer {
  const interval = 1000 / fps;
  let previous: BackdropState | undefined;
  let frame = 0;
  let seconds = BACKDROP_START_SECONDS;
  let last = 0;
  let next = 0;
  let lastTick = 0;
  let align = false;

  const tick = (now: number) => {
    frame = requestAnimationFrame(tick);
    if (now - lastTick > interval + 1.5) align = true;
    lastTick = now;
    // 不让迟到的回调挤出连续两次绘制。
    if (now < next || (fps === 60 && now - last < 8)) return;
    // Worker 启动时刻与屏幕刷新不同步，首帧或回调中断后重新对齐。
    if (fps === 60 && align) {
      next = now - 1.5;
      align = false;
    }
    // 累计目标节拍，90/144 Hz 屏也能保持 60 FPS，漏帧时不补画。
    next += (1 + Math.floor((now - next) / interval)) * interval;
    seconds += (now - last) / 1000;
    last = now;
    painter.draw(seconds);
  };

  return {
    update(state) {
      if (!previous || state.width !== previous.width || state.height !== previous.height ||
          state.dpr !== previous.dpr || state.dark !== previous.dark) {
        painter.configure(state);
        painter.draw(seconds);
      }
      if (state.running !== previous?.running) {
        if (state.running) {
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
