import { AURORA_DARK_STOPS, AURORA_LIGHT_STOPS, AURORA_ROWS, auroraColumns } from "./aurora";
import type { BackdropState } from "./playback";
import vertex from "./aurora.vert?raw";
import fragment from "./aurora.frag?raw";

export function createAuroraGL(canvas: HTMLCanvasElement | OffscreenCanvas) {
  const gl = canvas.getContext("webgl2", {
    alpha: true, premultipliedAlpha: true, depth: false, antialias: false,
    failIfMajorPerformanceCaveat: true,
  });
  if (!gl) return null;

  const program = gl.createProgram();
  if (!program) return null;
  const dispose = () => {
    gl.deleteProgram(program);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  };
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type);
    if (!shader) {
      dispose();
      return null;
    }
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.warn("极光着色器链接失败", gl.getProgramInfoLog(program));
    dispose();
    return null;
  }

  gl.useProgram(program);
  gl.enable(gl.BLEND);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const size = uniform("uSize");
  const scale = uniform("uDpr");
  const time = uniform("uTime");
  const grid = uniform("uGrid");
  const mask = uniform("uMask");
  const palette = uniform("uPalette[0]");
  const night = uniform("uDark");
  let count = 0;

  return {
    configure({ width, height, dpr, dark }: BackdropState) {
      const stops = dark ? AURORA_DARK_STOPS : AURORA_LIGHT_STOPS;
      gl.uniform3fv(palette, stops.flat().map((channel) => channel / 255));
      gl.uniform1i(night, Number(dark));
      const w = Math.round(width * dpr);
      const h = Math.round(height * dpr);
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      gl.viewport(0, 0, w, h);
      gl.uniform2f(size, width, height);
      gl.uniform1f(scale, dpr);
      const cols = auroraColumns(width);
      gl.uniform2i(grid, cols, AURORA_ROWS);
      count = 3 + cols * AURORA_ROWS;
    },
    draw(seconds: number) {
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(time, seconds);
      gl.uniform1i(mask, 0);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
      gl.uniform1i(mask, 1);
      gl.blendFunc(gl.ZERO, gl.SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
    dispose,
  };
}
