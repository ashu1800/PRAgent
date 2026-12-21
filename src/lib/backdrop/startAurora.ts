import type { PalettePreset } from "../experiencePrefs";
import { createPlayer, type BackdropPlayer, type BackdropState } from "./playback";

// Canvas 转移后不能在主线程重新设定上下文。新画布画好第一帧后再替换上一张。
export function startAurora(
  preset: PalettePreset,
  initial: BackdropState,
  show: (canvas: HTMLCanvasElement) => void,
  fallback: () => BackdropPlayer,
): BackdropPlayer {
  let state = initial;
  let player: BackdropPlayer | undefined;
  let disposed = false;

  const startCanvas = () => {
    player?.dispose();
    player = fallback();
    player.update(state);
  };

  const startMain = async () => {
    player?.dispose();
    player = undefined;
    try {
      // 仅在 Worker 不可用时才给主线程加载着色器。
      const { createBackdropGL } = await import("./auroraGL");
      if (disposed) return;
      const canvas = document.createElement("canvas");
      const painter = createBackdropGL(canvas, preset);
      if (!painter) return startCanvas();
      const main = createPlayer(painter, 60, { adaptive: true });
      player = {
        update: main.update,
        dispose() {
          canvas.removeEventListener("webglcontextlost", startCanvas);
          main.dispose();
        },
      };
      canvas.addEventListener("webglcontextlost", startCanvas);
      canvas.dataset.renderer = "webgl2";
      main.update(state);
      show(canvas);
    } catch {
      if (!disposed) startCanvas();
    }
  };

  const startWorker = (): BackdropPlayer | undefined => {
    const canvas = document.createElement("canvas");
    if (!canvas.transferControlToOffscreen || typeof Worker === "undefined") return;
    let worker: Worker;
    try {
      worker = new Worker(new URL("./aurora.worker.ts", import.meta.url), { type: "module" });
    } catch {
      // 部分 WebView 不允许启动模块 Worker。
      return;
    }
    const timeout = window.setTimeout(startMain, 3000);
    const dispose = () => {
      window.clearTimeout(timeout);
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    };
    worker.onerror = (event) => {
      event.preventDefault();
      void startMain();
    };
    worker.onmessage = ({ data }) => {
      if (data !== "ready") return void startMain();
      window.clearTimeout(timeout);
      canvas.dataset.renderer = "worker-webgl2";
      show(canvas);
    };
    try {
      const offscreen = canvas.transferControlToOffscreen();
      worker.postMessage({ ...state, preset, canvas: offscreen }, [offscreen]);
    } catch {
      dispose();
      return;
    }
    return { update: (next) => worker.postMessage(next), dispose };
  };

  player = startWorker();
  if (!player) void startMain();
  return {
    update(next) {
      state = next;
      player?.update(next);
    },
    dispose() {
      disposed = true;
      player?.dispose();
    },
  };
}
