import type { PalettePreset } from "../experiencePrefs";
import { geometry, hash1, paletteStops } from "./palettes";
import { BACKDROP_START_SECONDS, type BackdropState } from "./playback";
import shapes from "./shapes.glsl?raw";
import vertex from "./backdrop.vert?raw";
import fragment from "./backdrop.frag?raw";
import aurora from "./aurora.vert?raw";
import claude from "./claude.vert?raw";
import deepseek from "./deepseek.vert?raw";
import forest from "./forest.vert?raw";
import dusk from "./dusk.vert?raw";
import rose from "./rose.vert?raw";
import auroraLight from "./aurora.frag?raw";
import claudeLight from "./claude.frag?raw";
import deepseekLight from "./deepseek.frag?raw";
import forestLight from "./forest.frag?raw";
import duskLight from "./dusk.frag?raw";
import roseLight from "./rose.frag?raw";

const scenes = {
  harness: [aurora, auroraLight],
  aurora: [aurora, auroraLight],  claude: [claude, claudeLight],
  deepseek: [deepseek, deepseekLight],
  forest: [forest, forestLight],
  dusk: [dusk, duskLight],
  rose: [rose, roseLight],
} satisfies Record<PalettePreset, [string, string]>;

// 一张可平铺的 RGBA 噪声图。固定种子让重建上下文、明暗切换和两种 GL 路径使用同一纹理。
const NOISE_SIZE = 128;
function createNoise(gl: WebGL2RenderingContext) {
  const texture = gl.createTexture();
  if (!texture) return null;
  const data = new Uint8Array(NOISE_SIZE * NOISE_SIZE * 4);
  let seed = 0x74ad3c19;
  for (let i = 0; i < data.length; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    data[i] = seed & 255;
  }
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, NOISE_SIZE, NOISE_SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
  return texture;
}

// 首个实例绘制光晕，余下的按各主题的图层顺序排列。
function instanceCount(preset: PalettePreset, steps: number) {
  const { rows, particles } = geometry[preset];
  switch (preset) {
    case "deepseek": return 1 + 9 + 23 + rows * (steps + 4) + particles; // 网格、波形、脉冲、悬浮粒子
    case "forest": return 1 + rows * steps * 2 + particles * 2;
    case "dusk": return 1 + particles * (particles - 1) / 2 + particles * 2;
    case "rose": return 1 + rows * steps * 2 + particles;
    default: return 1 + rows * steps + particles;
  }
}

export function createBackdropGL(canvas: HTMLCanvasElement | OffscreenCanvas, preset: PalettePreset) {
  const [scene, light] = scenes[preset];
  const { particles, stride, rows } = geometry[preset];
  const gl = canvas.getContext("webgl2", {
    alpha: true, premultipliedAlpha: true, depth: false, antialias: false,
    failIfMajorPerformanceCaveat: true,
  });
  if (!gl) return null;

  const program = gl.createProgram();
  if (!program) return null;
  const noise = createNoise(gl);
  const dispose = () => {
    gl.deleteTexture(noise);
    gl.deleteProgram(program);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  };
  if (!noise) {
    dispose();
    return null;
  }
  const header = `#version 300 es
#define START_TIME ${BACKDROP_START_SECONDS.toFixed(3)}
#define NOISE_SIZE ${NOISE_SIZE}.0
#define ${preset.toUpperCase()}
#define STOP_COUNT ${paletteStops(preset, false).length}
#define PARTICLE_COUNT ${particles}
${shapes}
`;
  const stages = [[gl.VERTEX_SHADER, vertex, scene], [gl.FRAGMENT_SHADER, fragment, light]] as const;
  for (const [type, shared, source] of stages) {
    const shader = gl.createShader(type);
    if (!shader) {
      dispose();
      return null;
    }
    gl.shaderSource(shader, header + shared + "\n" + source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.warn(`${preset} 背景着色器链接失败`, gl.getProgramInfoLog(program));
    dispose();
    return null;
  }

  gl.useProgram(program);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const size = uniform("uSize");
  const scale = uniform("uDpr");
  const time = uniform("uTime");
  const grid = uniform("uGrid");
  const palette = uniform("uPalette[0]");
  const night = uniform("uDark");
  // 只在创建时用 JS 双精度生成种子，保证粒子接管时位置与 2D 一致。
  if (particles) {
    const seeds = Float32Array.from({ length: particles * 4 }, (_, i) =>
      hash1(Math.floor(i / 4) * stride + (i % 4) + 1)
    );
    gl.uniform4fv(uniform("uSeeds[0]"), seeds);
  }
  let count = 0;

  return {
    configure({ width, height, dpr, dark }: BackdropState) {
      const stops = paletteStops(preset, dark);
      gl.uniform3fv(palette, stops.flat().map((channel) => channel / 255));
      gl.uniform1i(night, Number(dark));
      const w = Math.round(width * dpr);
      const h = Math.round(height * dpr);
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      gl.viewport(0, 0, w, h);
      gl.uniform2f(size, width, height);
      gl.uniform1f(scale, dpr);
      const steps = geometry[preset].steps(width);
      gl.uniform2i(grid, steps, rows);
      count = instanceCount(preset, steps);
    },
    draw(seconds: number) {
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(time, seconds);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    },
    dispose,
  };
}
