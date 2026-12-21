import type { PalettePreset } from "../experiencePrefs";
import { createBackdropGL } from "./auroraGL";
import { createPlayer, type BackdropPlayer, type BackdropState } from "./playback";

type Start = BackdropState & { canvas: OffscreenCanvas; preset: PalettePreset };
let player: BackdropPlayer | undefined;

self.onmessage = ({ data }: MessageEvent<Start | BackdropState>) => {
  if ("canvas" in data) {
    const { canvas, preset, ...state } = data;
    const painter = createBackdropGL(canvas, preset);
    if (!painter || typeof requestAnimationFrame !== "function") {
      self.postMessage("failed");
      return;
    }
    canvas.addEventListener("webglcontextlost", () => self.postMessage("failed"));
    player = createPlayer(painter, 60, { adaptive: true });
    player.update(state);
    self.postMessage("ready");
  } else {
    player?.update(data);
  }
};
