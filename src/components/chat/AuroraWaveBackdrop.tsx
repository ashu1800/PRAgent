import React, { memo, useEffect, useRef } from "react";
import { useAppStore } from "@/stores/useAppStore";
import { isMotionReduced, watchPixelRatio } from "@/lib/motion";
import type { PalettePreset } from "@/lib/experiencePrefs";

type Rgb = readonly [number, number, number];

const AURORA_DARK_STOPS: readonly Rgb[] = [
  [34, 211, 238], // cyan
  [59, 130, 246], // sapphire
  [139, 92, 246], // violet
  [232, 121, 185], // magenta
  [251, 146, 60], // warm amber
];

const AURORA_LIGHT_STOPS: readonly Rgb[] = [
  [14, 165, 233], // sky-cyan
  [79, 114, 246], // cobalt-periwinkle
  [139, 92, 246], // iris-violet
  [217, 70, 166], // orchid-rose
  [245, 130, 56], // warm amber-peach
];

const CLAUDE_DARK_STOPS: readonly Rgb[] = [
  [217, 119, 87], // terracotta
  [234, 160, 104], // apricot
  [196, 140, 96], // toasted sand
  [172, 92, 68], // sienna
];

const CLAUDE_LIGHT_STOPS: readonly Rgb[] = [
  [196, 94, 58], // burnt terracotta
  [222, 138, 76], // sunlit ochre
  [184, 116, 78], // warm clay
  [214, 120, 88], // soft coral-clay
];

const DEEPSEEK_DARK_STOPS: readonly Rgb[] = [
  [77, 107, 254], // deepseek blue
  [56, 189, 248], // sky cyan
  [45, 212, 191], // lab teal
  [99, 102, 241], // indigo
];

const DEEPSEEK_LIGHT_STOPS: readonly Rgb[] = [
  [45, 84, 245], // cobalt
  [14, 165, 233], // crisp cyan
  [20, 174, 160], // telemetry teal
  [79, 70, 229], // electric indigo
];

const FOREST_DARK_STOPS: readonly Rgb[] = [
  [52, 168, 124], // emerald moss
  [110, 218, 170], // luminous mint
  [163, 218, 118], // sunlit moss
  [45, 152, 136], // deep jade
];

const FOREST_LIGHT_STOPS: readonly Rgb[] = [
  [36, 138, 98], // pine sage
  [48, 164, 122], // botanical mint
  [122, 168, 62], // warm fern
  [32, 128, 118], // river teal
];

const DUSK_DARK_STOPS: readonly Rgb[] = [
  [138, 106, 230], // dusk violet
  [178, 136, 252], // orchid
  [104, 126, 242], // twilight indigo
  [214, 122, 192], // dusty magenta
];

const DUSK_LIGHT_STOPS: readonly Rgb[] = [
  [118, 82, 214], // iris
  [154, 102, 232], // lavender orchid
  [78, 104, 222], // twilight blue
  [192, 92, 168], // muted plum-rose
];

const ROSE_DARK_STOPS: readonly Rgb[] = [
  [208, 108, 136], // rose ink
  [242, 156, 178], // blush petal
  [234, 184, 156], // champagne gold
  [178, 86, 124], // mauve berry
];

const ROSE_LIGHT_STOPS: readonly Rgb[] = [
  [184, 78, 110], // crimson rose
  [222, 118, 148], // satin blush
  [218, 156, 116], // warm champagne
  [166, 76, 122], // dusty mauve
];

function samplePalette(stops: readonly Rgb[], phase: number): Rgb {
  const n = stops.length;
  const wrapped = ((phase % 1) + 1) % 1;
  const scaled = wrapped * n;
  const i0 = Math.floor(scaled) % n;
  const i1 = (i0 + 1) % n;
  const f = scaled - Math.floor(scaled);
  const s = f * f * (3 - 2 * f);
  const a = stops[i0];
  const b = stops[i1];
  return [
    Math.round(a[0] + (b[0] - a[0]) * s),
    Math.round(a[1] + (b[1] - a[1]) * s),
    Math.round(a[2] + (b[2] - a[2]) * s),
  ];
}

function drawRadialWash(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  stops: readonly Rgb[],
  blobAlpha: number,
  blobs: ReadonlyArray<{ x: number; y: number; rx: number; p: number }>
): void {
  for (const b of blobs) {
    const [r, g, bl] = samplePalette(stops, b.p + t * 0.06);
    const cx = b.x * w;
    const cy = b.y * h;
    const radius = Math.max(w * b.rx, h * 1.1);
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
    grad.addColorStop(0, `rgba(${r}, ${g}, ${bl}, ${blobAlpha})`);
    grad.addColorStop(0.5, `rgba(${r}, ${g}, ${bl}, ${blobAlpha * 0.44})`);
    grad.addColorStop(1, `rgba(${r}, ${g}, ${bl}, 0)`);
    ctx.fillStyle = grad;
    // Outside the gradient radius the blob is fully transparent; skip those pixels.
    const x0 = Math.max(0, cx - radius);
    const y0 = Math.max(0, cy - radius);
    const x1 = Math.min(w, cx + radius);
    const y1 = Math.min(h, cy + radius);
    if (x1 > x0 && y1 > y0) ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
  }
}

function applyTopFadeMask(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.save();
  ctx.globalCompositeOperation = "destination-in";
  const mask = ctx.createLinearGradient(0, 0, 0, h);
  mask.addColorStop(0, "rgba(0, 0, 0, 0)");
  mask.addColorStop(0.18, "rgba(0, 0, 0, 0.36)");
  mask.addColorStop(0.42, "rgba(0, 0, 0, 0.92)");
  mask.addColorStop(1, "rgba(0, 0, 0, 1)");
  ctx.fillStyle = mask;
  ctx.fillRect(0, 0, w, h);
  ctx.restore();
}

/** Deterministic pseudo-random in [0, 1). */
function hash1(i: number): number {
  const s = Math.sin(i * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}

// 点阵每帧绘制数千个圆。按明暗分别缓存一周期的颜色，透明度单独绘制。
const AURORA_COLOR_STEPS = 1024;
const auroraDarkColors: string[] = [];
const auroraLightColors: string[] = [];

/** 1. 极光磨砂：流动多色光晕 + 精细透视点阵丝绸波纹。 */
function drawAuroraWave(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  isDark: boolean
): void {
  const stops = isDark ? AURORA_DARK_STOPS : AURORA_LIGHT_STOPS;
  drawRadialWash(ctx, w, h, t, stops, isDark ? 0.28 : 0.23, [
    { x: 0.14 + Math.sin(t * 0.28) * 0.14, y: 0.78 + Math.cos(t * 0.22) * 0.1, rx: 0.36, p: 0 },
    { x: 0.48 + Math.cos(t * 0.24) * 0.16, y: 0.84 + Math.sin(t * 0.27) * 0.08, rx: 0.38, p: 0.3 },
    { x: 0.84 + Math.sin(t * 0.21 + 1.4) * 0.14, y: 0.76 + Math.cos(t * 0.25 + 0.7) * 0.1, rx: 0.36, p: 0.64 },
  ]);

  const colors = isDark ? auroraDarkColors : auroraLightColors;
  const cols = Math.max(76, Math.min(148, Math.round(w / 9.2)));
  const rows = 24;
  const dotBaseAlpha = isDark ? 0.62 : 0.5;
  const crestSpread = h * 0.22;

  ctx.save();
  for (let r = 0; r < rows; r += 1) {
    const d = r / (rows - 1);
    const depthFade = 0.22 + Math.sin(d * Math.PI * 0.92 + 0.1) * 0.78;
    const persp = 1.06 + d * 0.26;
    const baseY = h * (0.36 + d * 0.6);

    for (let c = 0; c < cols; c += 1) {
      const u = c / (cols - 1);
      const waveA = Math.sin(u * Math.PI * 2.2 - t * 0.62 + d * 2.6);
      const waveB = Math.cos(u * Math.PI * 1.45 + t * 0.44 - d * 1.9);
      const wave = waveA * 0.66 + waveB * 0.34;
      const x = w * (0.5 + (u - 0.5) * persp);
      if (x < -8 || x > w + 8) continue;
      const y = baseY - wave * crestSpread * (0.56 + d * 0.56);
      if (y < -4 || y > h + 4) continue;

      const crest = (wave + 1) * 0.5;
      const edgeFade = Math.min(1, Math.min(u, 1 - u) * 5 + 0.38);
      const alpha = Math.min(1, dotBaseAlpha * depthFade * (0.28 + crest * 0.78) * edgeFade);
      if (alpha < 0.04) continue;

      const radius = (0.68 + d * 0.46) * (0.72 + crest * 0.48);
      const phase = u * 0.95 + d * 0.14 - t * 0.085 + wave * 0.08;
      const index = Math.round(phase * AURORA_COLOR_STEPS) & (AURORA_COLOR_STEPS - 1);
      colors[index] ??= `rgb(${samplePalette(stops, index / AURORA_COLOR_STEPS).join(",")})`;
      ctx.fillStyle = colors[index];
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

/** 2. Claude 暖陶：棉纸等高线墨痕波动 + 暖阳陶土光晕 + 悬浮金尘。 */
function drawClaudeContours(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  isDark: boolean
): void {
  const stops = isDark ? CLAUDE_DARK_STOPS : CLAUDE_LIGHT_STOPS;
  drawRadialWash(ctx, w, h, t, stops, isDark ? 0.24 : 0.18, [
    { x: 0.18 + Math.sin(t * 0.22) * 0.1, y: 0.8 + Math.cos(t * 0.19) * 0.07, rx: 0.34, p: 0.05 },
    { x: 0.56 + Math.cos(t * 0.17) * 0.12, y: 0.86 + Math.sin(t * 0.21) * 0.06, rx: 0.38, p: 0.38 },
    { x: 0.86 + Math.sin(t * 0.2 + 1.1) * 0.08, y: 0.72 + Math.cos(t * 0.18) * 0.08, rx: 0.3, p: 0.72 },
  ]);

  // 缓动等高线丝痕，仿手工铜版画与棉纸纹理
  const lines = 11;
  const steps = Math.max(48, Math.min(84, Math.round(w / 14)));
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  for (let i = 0; i < lines; i += 1) {
    const d = i / (lines - 1);
    const baseY = h * (0.34 + d * 0.62);
    const [cr, cg, cb] = samplePalette(stops, d * 0.7 + t * 0.045);
    const alpha = (isDark ? 0.34 : 0.27) * (0.32 + Math.sin(d * Math.PI * 0.92 + 0.12) * 0.68);
    ctx.strokeStyle = `rgba(${cr}, ${cg}, ${cb}, ${alpha.toFixed(3)})`;
    ctx.lineWidth = 0.85 + Math.sin(d * Math.PI) * 0.65;

    ctx.beginPath();
    for (let s = 0; s <= steps; s += 1) {
      const u = s / steps;
      const x = u * w;
      const ridge =
        Math.sin(u * Math.PI * 2.1 + t * 0.34 + d * 2.3) * 0.55 +
        Math.cos(u * Math.PI * 3.4 - t * 0.22 + d * 3.1) * 0.25 +
        Math.sin(u * Math.PI * 1.1 - t * 0.16 - d * 1.4) * 0.2;
      const y = baseY - ridge * h * (0.1 + d * 0.075);
      if (s === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  // 缓慢漂浮的暖金纸尘微粒
  const dustCount = 26;
  for (let i = 0; i < dustCount; i += 1) {
    const seedX = hash1(i * 3 + 1);
    const seedY = hash1(i * 3 + 2);
    const seedS = hash1(i * 3 + 3);
    const x = ((seedX + t * (0.008 + seedS * 0.009) + Math.sin(t * 0.4 + i) * 0.015) % 1) * w;
    const rise = (seedY - t * (0.016 + seedS * 0.014)) % 1;
    const y = (rise < 0 ? rise + 1 : rise) * h * 0.82 + h * 0.14;
    const pulse = 0.5 + 0.5 * Math.sin(t * (1.1 + seedS * 1.2) + i * 2.1);
    const [cr, cg, cb] = samplePalette(stops, seedS * 0.8 + 0.1);
    const alpha = (isDark ? 0.48 : 0.36) * (0.25 + pulse * 0.75);
    ctx.fillStyle = `rgba(${cr}, ${cg}, ${cb}, ${alpha.toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(x, y, 0.9 + seedS * 1.1, 0, Math.PI * 2);
    ctx.fill();
  }
}

/** 3. DeepSeek 澄蓝：透视工程网格 + 实时谐波信号线 + 脉冲遥测节点。 */
function drawDeepSeekSignal(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  isDark: boolean
): void {
  const stops = isDark ? DEEPSEEK_DARK_STOPS : DEEPSEEK_LIGHT_STOPS;
  drawRadialWash(ctx, w, h, t, stops, isDark ? 0.25 : 0.19, [
    { x: 0.22 + Math.sin(t * 0.32) * 0.12, y: 0.8 + Math.cos(t * 0.25) * 0.06, rx: 0.35, p: 0 },
    { x: 0.54 + Math.cos(t * 0.28) * 0.14, y: 0.88 + Math.sin(t * 0.22) * 0.05, rx: 0.38, p: 0.28 },
    { x: 0.84 + Math.sin(t * 0.24 + 0.9) * 0.1, y: 0.76 + Math.cos(t * 0.27) * 0.07, rx: 0.32, p: 0.58 },
  ]);

  // 透视工程地平线网格
  const gridAlpha = isDark ? 0.16 : 0.12;
  const horizonY = h * 0.34;
  ctx.lineWidth = 0.75;
  const rows = 9;
  for (let r = 0; r < rows; r += 1) {
    const d = r / (rows - 1);
    const eased = d * d;
    const y = horizonY + eased * (h - horizonY);
    const [cr, cg, cb] = samplePalette(stops, 0.15 + d * 0.35);
    ctx.strokeStyle = `rgba(${cr}, ${cg}, ${cb}, ${(gridAlpha * (0.28 + d * 0.72)).toFixed(3)})`;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  const vLines = 18;
  const drift = ((t * 0.18) % 1) / vLines;
  for (let c = -2; c <= vLines + 2; c += 1) {
    const u = c / vLines + drift - 0.5;
    const xTop = w * (0.5 + u * 0.72);
    const xBot = w * (0.5 + u * 1.48);
    ctx.strokeStyle = `rgba(${isDark ? "96, 165, 250" : "56, 98, 235"}, ${(gridAlpha * 0.85).toFixed(3)})`;
    ctx.beginPath();
    ctx.moveTo(xTop, horizonY);
    ctx.lineTo(xBot, h);
    ctx.stroke();
  }

  // 三条相位锁定示波器谐波信号线 + 移动发光脉冲点
  const waves = [
    { amp: 0.14, freq: 2.6, speed: 1.05, yFrac: 0.54, p: 0.05, width: 1.35 },
    { amp: 0.1, freq: 3.4, speed: -0.82, yFrac: 0.66, p: 0.36, width: 1.05 },
    { amp: 0.08, freq: 1.9, speed: 0.64, yFrac: 0.78, p: 0.66, width: 0.9 },
  ];
  const steps = Math.max(72, Math.min(128, Math.round(w / 9)));

  for (let wi = 0; wi < waves.length; wi += 1) {
    const wv = waves[wi];
    const [cr, cg, cb] = samplePalette(stops, wv.p + t * 0.05);
    const lineAlpha = isDark ? 0.56 - wi * 0.12 : 0.44 - wi * 0.09;
    ctx.strokeStyle = `rgba(${cr}, ${cg}, ${cb}, ${lineAlpha.toFixed(3)})`;
    ctx.lineWidth = wv.width;
    ctx.beginPath();
    const evalY = (u: number) => {
      const envelope = 0.42 + Math.sin(u * Math.PI) * 0.58;
      const carrier =
        Math.sin(u * Math.PI * 2 * wv.freq - t * wv.speed + wi * 1.4) * 0.74 +
        Math.cos(u * Math.PI * 2 * (wv.freq * 0.48) + t * 0.5) * 0.26;
      return h * wv.yFrac - carrier * h * wv.amp * envelope;
    };
    for (let s = 0; s <= steps; s += 1) {
      const u = s / steps;
      const x = u * w;
      const y = evalY(u);
      if (s === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // 沿信号线巡航的遥测脉冲点
    for (let k = 0; k < 2; k += 1) {
      const u = ((t * (0.095 + wi * 0.022) + k * 0.5 + wi * 0.27) % 1 + 1) % 1;
      const px = u * w;
      const py = evalY(u);
      const glow = ctx.createRadialGradient(px, py, 0, px, py, 9.5);
      glow.addColorStop(0, `rgba(${cr}, ${cg}, ${cb}, ${(isDark ? 0.85 : 0.72).toFixed(3)})`);
      glow.addColorStop(0.35, `rgba(${cr}, ${cg}, ${cb}, 0.28)`);
      glow.addColorStop(1, `rgba(${cr}, ${cg}, ${cb}, 0)`);
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(px, py, 9.5, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = isDark ? "#e0f2fe" : "#2563eb";
      ctx.beginPath();
      ctx.arc(px, py, 1.9, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

/** 4. 森野苔绿：摇曳林隙光幕 + 缓慢上升的荧光孢子与萤火虫。 */
function drawForestCanopy(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  isDark: boolean
): void {
  const stops = isDark ? FOREST_DARK_STOPS : FOREST_LIGHT_STOPS;
  drawRadialWash(ctx, w, h, t, stops, isDark ? 0.26 : 0.2, [
    { x: 0.16 + Math.sin(t * 0.19) * 0.12, y: 0.76 + Math.cos(t * 0.16) * 0.08, rx: 0.36, p: 0.02 },
    { x: 0.5 + Math.cos(t * 0.16) * 0.14, y: 0.86 + Math.sin(t * 0.18) * 0.07, rx: 0.4, p: 0.36 },
    { x: 0.84 + Math.sin(t * 0.17 + 1.2) * 0.12, y: 0.74 + Math.cos(t * 0.2 + 0.5) * 0.09, rx: 0.34, p: 0.68 },
  ]);

  // 柔和重叠的苔绿薄雾帷幕（仿林间晨雾起伏）
  const veils = 4;
  const steps = Math.max(36, Math.min(64, Math.round(w / 18)));
  for (let v = 0; v < veils; v += 1) {
    const d = v / (veils - 1);
    const baseY = h * (0.44 + d * 0.28);
    const [cr, cg, cb] = samplePalette(stops, d * 0.55 + t * 0.04);
    const fillAlpha = isDark ? 0.11 + d * 0.05 : 0.08 + d * 0.045;
    const strokeAlpha = isDark ? 0.26 : 0.2;

    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let s = 0; s <= steps; s += 1) {
      const u = s / steps;
      const x = u * w;
      const sway =
        Math.sin(u * Math.PI * 1.8 + t * (0.28 + v * 0.06) + v * 1.9) * 0.62 +
        Math.cos(u * Math.PI * 3.1 - t * 0.2 + v * 1.1) * 0.38;
      const y = baseY - sway * h * (0.1 + d * 0.04);
      ctx.lineTo(x, y);
    }
    ctx.lineTo(w, h);
    ctx.closePath();

    const grad = ctx.createLinearGradient(0, baseY - h * 0.14, 0, h);
    grad.addColorStop(0, `rgba(${cr}, ${cg}, ${cb}, ${(fillAlpha * 1.25).toFixed(3)})`);
    grad.addColorStop(0.55, `rgba(${cr}, ${cg}, ${cb}, ${fillAlpha.toFixed(3)})`);
    grad.addColorStop(1, `rgba(${cr}, ${cg}, ${cb}, 0.02)`);
    ctx.fillStyle = grad;
    ctx.fill();

    // 仅描顶缘一丝晨露高光
    ctx.beginPath();
    for (let s = 0; s <= steps; s += 1) {
      const u = s / steps;
      const x = u * w;
      const sway =
        Math.sin(u * Math.PI * 1.8 + t * (0.28 + v * 0.06) + v * 1.9) * 0.62 +
        Math.cos(u * Math.PI * 3.1 - t * 0.2 + v * 1.1) * 0.38;
      const y = baseY - sway * h * (0.1 + d * 0.04);
      if (s === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = `rgba(${cr}, ${cg}, ${cb}, ${strokeAlpha.toFixed(3)})`;
    ctx.lineWidth = 0.9;
    ctx.stroke();
  }

  // 缓缓上升并呼吸明暗的萤火虫/花粉光点
  const fireflies = 30;
  for (let i = 0; i < fireflies; i += 1) {
    const sx = hash1(i * 5 + 1);
    const sy = hash1(i * 5 + 2);
    const sp = hash1(i * 5 + 3);
    const sr = hash1(i * 5 + 4);
    const progress = ((sy + t * (0.028 + sp * 0.026)) % 1 + 1) % 1;
    const y = h * (0.98 - progress * 0.82);
    const x = (sx + Math.sin(t * (0.55 + sp * 0.5) + i * 1.7) * 0.032) * w;
    const breath = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(t * (1.2 + sp * 1.6) + i * 2.4));
    const edgeFade = Math.sin(progress * Math.PI);
    const alpha = Math.min(1, breath * edgeFade * (isDark ? 0.86 : 0.66));
    if (alpha < 0.05) continue;

    const [cr, cg, cb] = samplePalette(stops, sp * 0.7 + 0.25);
    const haloR = 4.5 + sr * 6.5;
    const halo = ctx.createRadialGradient(x, y, 0, x, y, haloR);
    halo.addColorStop(0, `rgba(${cr}, ${cg}, ${cb}, ${(alpha * 0.75).toFixed(3)})`);
    halo.addColorStop(0.42, `rgba(${cr}, ${cg}, ${cb}, ${(alpha * 0.22).toFixed(3)})`);
    halo.addColorStop(1, `rgba(${cr}, ${cg}, ${cb}, 0)`);
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(x, y, haloR, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = isDark ? `rgba(220, 252, 231, ${alpha.toFixed(3)})` : `rgba(${cr}, ${cg}, ${cb}, ${alpha.toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(x, y, 1.0 + sr * 0.9, 0, Math.PI * 2);
    ctx.fill();
  }
}

/** 5. 暮紫微光：暮色星云光带 + 呼吸星点与微弱星座连线。 */
function drawDuskNebula(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  isDark: boolean
): void {
  const stops = isDark ? DUSK_DARK_STOPS : DUSK_LIGHT_STOPS;
  drawRadialWash(ctx, w, h, t, stops, isDark ? 0.28 : 0.2, [
    { x: 0.14 + Math.sin(t * 0.2) * 0.12, y: 0.74 + Math.cos(t * 0.18) * 0.08, rx: 0.36, p: 0.05 },
    { x: 0.52 + Math.cos(t * 0.18) * 0.16, y: 0.8 + Math.sin(t * 0.22) * 0.08, rx: 0.42, p: 0.36 },
    { x: 0.86 + Math.sin(t * 0.23 + 1.5) * 0.1, y: 0.72 + Math.cos(t * 0.19 + 0.6) * 0.08, rx: 0.35, p: 0.72 },
  ]);

  // 漂浮的星座节点
  const starCount = 34;
  const nodes: Array<{ x: number; y: number; a: number; r: number; c: Rgb }> = [];
  for (let i = 0; i < starCount; i += 1) {
    const sx = hash1(i * 4 + 1);
    const sy = hash1(i * 4 + 2);
    const sp = hash1(i * 4 + 3);
    const sr = hash1(i * 4 + 4);
    const x = (sx + Math.sin(t * (0.14 + sp * 0.12) + i * 1.9) * 0.025) * w;
    const y = h * (0.24 + sy * 0.66) + Math.cos(t * (0.18 + sp * 0.14) + i * 1.3) * h * 0.045;
    const twinkle = 0.28 + 0.72 * (0.5 + 0.5 * Math.sin(t * (0.9 + sp * 1.4) + i * 3.1));
    const c = samplePalette(stops, sx * 0.85 + t * 0.05);
    nodes.push({ x, y, a: twinkle, r: 0.85 + sr * 1.25, c });
  }

  // 邻近星点间的微弱星座丝线
  const maxDist = Math.min(138, Math.max(92, w * 0.11));
  ctx.lineWidth = 0.65;
  for (let i = 0; i < nodes.length; i += 1) {
    const n1 = nodes[i];
    for (let j = i + 1; j < nodes.length; j += 1) {
      const n2 = nodes[j];
      const dx = n1.x - n2.x;
      const dy = n1.y - n2.y;
      const dist = Math.hypot(dx, dy);
      if (dist > maxDist) continue;
      const fade = (1 - dist / maxDist) * Math.min(n1.a, n2.a);
      const alpha = fade * (isDark ? 0.32 : 0.24);
      if (alpha < 0.03) continue;
      ctx.strokeStyle = `rgba(${n1.c[0]}, ${n1.c[1]}, ${n1.c[2]}, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.moveTo(n1.x, n1.y);
      ctx.lineTo(n2.x, n2.y);
      ctx.stroke();
    }
  }

  // 渲染星点及微光晕
  for (const n of nodes) {
    const haloR = n.r * 5.2;
    const glow = ctx.createRadialGradient(n.x, n.y, 0, n.x, n.y, haloR);
    glow.addColorStop(0, `rgba(${n.c[0]}, ${n.c[1]}, ${n.c[2]}, ${(n.a * (isDark ? 0.56 : 0.42)).toFixed(3)})`);
    glow.addColorStop(1, `rgba(${n.c[0]}, ${n.c[1]}, ${n.c[2]}, 0)`);
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(n.x, n.y, haloR, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = isDark
      ? `rgba(245, 240, 255, ${(n.a * 0.9).toFixed(3)})`
      : `rgba(${n.c[0]}, ${n.c[1]}, ${n.c[2]}, ${(n.a * 0.78).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
    ctx.fill();
  }
}

/** 6. 蔷薇绯红：多层缎面丝绸飘带 + 斜向飘落的柔和花瓣散景。 */
function drawRoseSilk(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  isDark: boolean
): void {
  const stops = isDark ? ROSE_DARK_STOPS : ROSE_LIGHT_STOPS;
  drawRadialWash(ctx, w, h, t, stops, isDark ? 0.25 : 0.19, [
    { x: 0.18 + Math.sin(t * 0.21) * 0.12, y: 0.78 + Math.cos(t * 0.19) * 0.08, rx: 0.36, p: 0 },
    { x: 0.52 + Math.cos(t * 0.2) * 0.14, y: 0.84 + Math.sin(t * 0.22) * 0.07, rx: 0.38, p: 0.32 },
    { x: 0.84 + Math.sin(t * 0.18 + 1.0) * 0.12, y: 0.76 + Math.cos(t * 0.21 + 0.4) * 0.08, rx: 0.34, p: 0.68 },
  ]);

  // 三层交叠的蔷薇缎带
  const ribbons = 3;
  const steps = Math.max(48, Math.min(80, Math.round(w / 15)));
  for (let ri = 0; ri < ribbons; ri += 1) {
    const [cr, cg, cb] = samplePalette(stops, ri * 0.3 + t * 0.05);
    const centerFrac = 0.5 + ri * 0.11;
    const thickness = h * (0.095 + ri * 0.025);
    const topY = (u: number) =>
      h * centerFrac -
      Math.sin(u * Math.PI * 1.9 - t * (0.42 - ri * 0.06) + ri * 2.1) * h * 0.13 -
      Math.cos(u * Math.PI * 2.8 + t * 0.24 + ri * 1.3) * h * 0.04;
    const botY = (u: number) =>
      topY(u) + thickness * (0.55 + 0.45 * Math.sin(u * Math.PI * 2.2 + t * 0.3 + ri));

    ctx.beginPath();
    for (let s = 0; s <= steps; s += 1) {
      const u = s / steps;
      const x = u * w;
      const y = topY(u);
      if (s === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    for (let s = steps; s >= 0; s -= 1) {
      const u = s / steps;
      ctx.lineTo(u * w, botY(u));
    }
    ctx.closePath();

    const grad = ctx.createLinearGradient(0, 0, w, h);
    const alpha = isDark ? 0.17 - ri * 0.025 : 0.13 - ri * 0.02;
    grad.addColorStop(0, `rgba(${cr}, ${cg}, ${cb}, 0.02)`);
    grad.addColorStop(0.32, `rgba(${cr}, ${cg}, ${cb}, ${alpha.toFixed(3)})`);
    grad.addColorStop(0.68, `rgba(${cr}, ${cg}, ${cb}, ${(alpha * 1.15).toFixed(3)})`);
    grad.addColorStop(1, `rgba(${cr}, ${cg}, ${cb}, 0.02)`);
    ctx.fillStyle = grad;
    ctx.fill();

    // 丝绸上缘香槟高光线
    ctx.beginPath();
    for (let s = 0; s <= steps; s += 1) {
      const u = s / steps;
      const x = u * w;
      const y = topY(u);
      if (s === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = `rgba(${cr}, ${cg}, ${cb}, ${(isDark ? 0.38 : 0.28).toFixed(3)})`;
    ctx.lineWidth = 0.85;
    ctx.stroke();
  }

  // 斜向轻盈飘落的柔和花瓣散景
  const petals = 18;
  for (let i = 0; i < petals; i += 1) {
    const sx = hash1(i * 6 + 1);
    const sy = hash1(i * 6 + 2);
    const sp = hash1(i * 6 + 3);
    const sr = hash1(i * 6 + 4);
    const drift = ((sy + t * (0.042 + sp * 0.032)) % 1 + 1) % 1;
    const x = (((sx + t * (0.018 + sp * 0.016) + Math.sin(t * 0.7 + i * 2.1) * 0.028) % 1) + 1) % 1 * w;
    const y = h * (0.12 + drift * 0.86);
    const angle = t * (0.45 + sp * 0.4) * (i % 2 === 0 ? 1 : -1) + i * 1.2;
    const [cr, cg, cb] = samplePalette(stops, sp * 0.85);
    const alpha = Math.sin(drift * Math.PI) * (isDark ? 0.48 : 0.38);
    if (alpha < 0.04) continue;

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.fillStyle = `rgba(${cr}, ${cg}, ${cb}, ${alpha.toFixed(3)})`;
    ctx.beginPath();
    ctx.ellipse(0, 0, 2.2 + sr * 2.2, 1.1 + sr * 1.1, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
}

function drawThemeBackdrop(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  palette: PalettePreset,
  isDark: boolean
): void {
  ctx.clearRect(0, 0, w, h);
  switch (palette) {
    case "aurora":
      drawAuroraWave(ctx, w, h, t, isDark);
      break;
    case "claude":
      drawClaudeContours(ctx, w, h, t, isDark);
      break;
    case "deepseek":
      drawDeepSeekSignal(ctx, w, h, t, isDark);
      break;
    case "forest":
      drawForestCanopy(ctx, w, h, t, isDark);
      break;
    case "dusk":
      drawDuskNebula(ctx, w, h, t, isDark);
      break;
    case "rose":
      drawRoseSilk(ctx, w, h, t, isDark);
      break;
  }
  applyTopFadeMask(ctx, w, h);
}

export const AuroraWaveBackdrop: React.FC = memo(() => {
  const palettePreset = useAppStore((s) => s.experience.palettePreset);
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const visible = useAppStore((s) => s.activeMainView === "chat");
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !visible) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const isDark = resolvedTheme === "dark";
    let width = 0;
    let height = 0;
    let dpr = 0;
    let rafId = 0;
    let running = false;
    let resizing = false;
    let resizeTimer = 0;
    let lastDrawAt = 0;
    let originTime = performance.now();
    let pausedAt = originTime;
    let resumeAt = 0;
    // 从视觉层次丰富的相位起步，首帧即呈现完整的色彩与律动层次。
    const phaseOffset = 1.6;
    // 柔和的氛围光层不需要原生 DPR 与 60fps；降低分辨率与帧率给缩放/输入留出余量。
    const MAX_DPR = 1.5;
    const MIN_FRAME_MS = 1000 / 30;
    const RESIZE_SETTLE_MS = 120;
    const INPUT_IDLE_MS = 180;

    // 持续输入时保留当前位图。只扣掉新增的暂停时长，停笔后从原相位续播。
    const seat = canvas.parentElement!;
    const onInput = (event: Event) => {
      if (!running || !(event.target instanceof HTMLElement) || !event.target.hasAttribute("data-composer-input")) return;
      const now = performance.now();
      const next = now + INPUT_IDLE_MS;
      originTime += next - Math.max(now, resumeAt);
      resumeAt = next;
    };

    const drawAt = (timeMs: number) => {
      const elapsed = (Math.max(timeMs, resumeAt) - originTime) / 1000 + phaseOffset;
      drawThemeBackdrop(ctx, width, height, elapsed, palettePreset, isDark);
    };

    const measureAndResize = () => {
      const rect = canvas.getBoundingClientRect();
      const nextWidth = Math.max(1, Math.round(rect.width));
      const nextHeight = Math.max(1, Math.round(rect.height));
      const nextDpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      const bitmapWidth = Math.max(1, Math.round(nextWidth * nextDpr));
      const bitmapHeight = Math.max(1, Math.round(nextHeight * nextDpr));
      if (
        nextWidth === width &&
        nextHeight === height &&
        nextDpr === dpr &&
        canvas.width === bitmapWidth &&
        canvas.height === bitmapHeight
      ) {
        return false;
      }
      width = nextWidth;
      height = nextHeight;
      dpr = nextDpr;
      canvas.width = bitmapWidth;
      canvas.height = bitmapHeight;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return true;
    };

    const tick = (now: number) => {
      rafId = 0;
      if (!running) return;
      rafId = window.requestAnimationFrame(tick);
      if (resizing || now < resumeAt || now - lastDrawAt < MIN_FRAME_MS - 1) return;
      lastDrawAt = now;
      drawAt(now);
    };

    const resizeAndDraw = () => {
      resizeTimer = 0;
      resizing = false;
      if (document.hidden) return;
      const changed = measureAndResize();
      if (changed) drawAt(running ? performance.now() : pausedAt);
      if (running && !rafId) {
        lastDrawAt = 0;
        rafId = window.requestAnimationFrame(tick);
      }
    };

    // 拖动时先拉伸旧画面。跨屏或缩放改变像素密度时立即重绘，不再等待拖动结束。
    const scheduleResize = () => {
      if (document.hidden) return;
      const rect = canvas.getBoundingClientRect();
      const nextWidth = Math.max(1, Math.round(rect.width));
      const nextHeight = Math.max(1, Math.round(rect.height));
      const nextDpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      if (nextWidth === width && nextHeight === height && nextDpr === dpr) return;
      resizing = true;
      lastDrawAt = 0;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (resizeTimer) window.clearTimeout(resizeTimer);
      if (nextDpr !== dpr) resizeAndDraw();
      else resizeTimer = window.setTimeout(resizeAndDraw, RESIZE_SETTLE_MS);
    };

    const forcedColors = window.matchMedia("(forced-colors: active)");
    const syncPlayback = () => {
      const shouldRun =
        !isMotionReduced() &&
        !document.hidden &&
        document.documentElement.dataset.windowBlur !== "true" &&
        !forcedColors.matches;

      if (shouldRun && !running) {
        // 失焦保留最后一帧，恢复时不把输入停顿与失焦重叠的时间扣两次。
        originTime += Math.max(0, performance.now() - pausedAt);
        running = true;
        if (!resizing) {
          lastDrawAt = 0;
          rafId = window.requestAnimationFrame(tick);
        }
      } else if (!shouldRun && running) {
        pausedAt = Math.max(performance.now(), resumeAt);
        running = false;
        if (rafId) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
      }
    };

    resizeAndDraw();
    syncPlayback();

    const ro =
      typeof ResizeObserver === "function" ? new ResizeObserver(scheduleResize) : null;
    ro?.observe(canvas);
    seat.addEventListener("input", onInput);
    window.addEventListener("resize", scheduleResize);

    const onVisibilityChange = () => {
      scheduleResize();
      syncPlayback();
    };
    const stopWatchingRatio = watchPixelRatio(scheduleResize);
    document.addEventListener("visibilitychange", onVisibilityChange);
    const motionAttrObserver = new MutationObserver(syncPlayback);
    motionAttrObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-motion", "data-window-blur"],
    });
    forcedColors.addEventListener("change", syncPlayback);
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    media?.addEventListener?.("change", syncPlayback);

    return () => {
      running = false;
      if (rafId) window.cancelAnimationFrame(rafId);
      if (resizeTimer) window.clearTimeout(resizeTimer);
      ro?.disconnect();
      seat.removeEventListener("input", onInput);
      window.removeEventListener("resize", scheduleResize);
      stopWatchingRatio();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      motionAttrObserver.disconnect();
      forcedColors.removeEventListener("change", syncPlayback);
      media?.removeEventListener?.("change", syncPlayback);
    };
  }, [palettePreset, resolvedTheme, visible]);

  return (
    <canvas
      ref={canvasRef}
      data-aurora-wave="true"
      data-theme-backdrop={palettePreset}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 -z-[1] size-full"
    />
  );
});

AuroraWaveBackdrop.displayName = "AuroraWaveBackdrop";
