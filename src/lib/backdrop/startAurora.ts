import { createAuroraGL } from "./auroraGL";
import { createPlayer, type BackdropPlayer, type BackdropState } from "./playback";

// Canvas 一旦转移给 Worker 就不能在主线程重新设定上下文。
// 每条路径使用自己的画布，首帧就绪前保留上一张画面。
export function startAurora(
  initial: BackdropState,
  show: (canvas: HTMLCanvasElement) => void,
  fallback: () => BackdropPlayer,
): BackdropPlayer {
  let state = initial;
  let player: BackdropPlayer;

  const startMain = () => {
    const canvas = document.createElement("canvas");
    const painter = createAuroraGL(canvas);
    if (!painter) return fallback();
    const main = createPlayer(painter, 60);
    const onLoss = () => {
      player.dispose();
      player = fallback();
      player.update(state);
    };
    canvas.addEventListener("webglcontextlost", onLoss);
    canvas.dataset.renderer = "webgl2";
    show(canvas);
    return {
      update: main.update,
      dispose() {
        canvas.removeEventListener("webglcontextlost", onLoss);
        main.dispose();
      },
    };
  };

  const startWorker = (): BackdropPlayer | null => {
    const canvas = document.createElement("canvas");
    if (!canvas.transferControlToOffscreen || typeof Worker === "undefined") return null;
    let worker: Worker;
    try {
      worker = new Worker(new URL("./aurora.worker.ts", import.meta.url), { type: "module" });
    } catch {
      // 部分 WebView 不允许启动模块 Worker。
      return null;
    }
    const fail = () => {
      player.dispose();
      player = startMain();
      player.update(state);
    };
    const timeout = window.setTimeout(fail, 3000);
    const dispose = () => {
      window.clearTimeout(timeout);
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    };
    worker.onerror = (event) => {
      event.preventDefault();
      fail();
    };
    worker.onmessage = ({ data }) => {
      if (data !== "ready") return fail();
      window.clearTimeout(timeout);
      canvas.dataset.renderer = "worker-webgl2";
      show(canvas);
    };
    try {
      const offscreen = canvas.transferControlToOffscreen();
      worker.postMessage({ ...state, canvas: offscreen }, [offscreen]);
    } catch {
      dispose();
      return null;
    }
    return { update: (next) => worker.postMessage(next), dispose };
  };

  const workerPlayer = startWorker();
  player = workerPlayer ?? startMain();
  if (!workerPlayer) player.update(initial);
  return {
    update(next) {
      state = next;
      player.update(next);
    },
    dispose: () => player.dispose(),
  };
}
