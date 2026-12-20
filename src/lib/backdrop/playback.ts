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
  let seconds = 1.6;
  let last = 0;
  let next = 0;

  const tick = (now: number) => {
    frame = requestAnimationFrame(tick);
    // 延续目标节拍，避免 90/144 Hz 屏按每帧向上取整后只剩 45/48 FPS。
    if (now + 0.5 < next) return;
    next += (1 + Math.floor((now + 0.5 - next) / interval)) * interval;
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
          next = last + interval;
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
