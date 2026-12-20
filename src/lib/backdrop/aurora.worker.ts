import { createAuroraGL } from "./auroraGL";
import { createPlayer, type BackdropPlayer, type BackdropState } from "./playback";

let player: BackdropPlayer | undefined;

self.onmessage = ({ data }: MessageEvent<BackdropState & { canvas?: OffscreenCanvas }>) => {
  const { canvas, ...state } = data;
  if (canvas) {
    const painter = createAuroraGL(canvas);
    if (!painter || typeof requestAnimationFrame !== "function") {
      self.postMessage("failed");
      return;
    }
    canvas.addEventListener("webglcontextlost", () => self.postMessage("failed"));
    player = createPlayer(painter, 60);
    player.update(state);
    self.postMessage("ready");
  } else {
    player?.update(state);
  }
};
