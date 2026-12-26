import React, { memo, useEffect, useRef } from "react";
import { useAppStore } from "@/stores/useAppStore";
import { isMotionReduced, watchPixelRatio } from "@/lib/motion";
import type { PalettePreset } from "@/lib/experiencePrefs";
import { geometry, hash1, paletteStops, type Rgb } from "@/lib/backdrop/palettes";
import { createPlayer, type BackdropPlayer, type BackdropState } from "@/lib/backdrop/playback";
import { startAurora } from "@/lib/backdrop/startAurora";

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

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function applyTopFadeMask(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.save();
  ctx.globalCompositeOperation = "destination-in";
  const mask = ctx.createLinearGradient(0, 0, 0, h);
  // 与 backdrop.frag 的 C1 smoothstep 曲线逐段对齐，避免 2D/WebGL2 接管时的亮暗跳变与马赫带。
  const stops = 24;
  for (let i = 0; i <= stops; i += 1) {
    const y = i / stops;
    const s1 = smoothstep(0.0, 0.44, y);
    const s2 = smoothstep(0.42, 1.0, y);
    const a = s1 + (1 - s1) * (0.08 * s2);
    mask.addColorStop(y, `rgba(0, 0, 0, ${a.toFixed(4)})`);
  }
  ctx.fillStyle = mask;
  ctx.fillRect(0, 0, w, h);
  ctx.restore();
}

// 点阵每帧绘制数千个圆。按明暗缓存色带并按 (alphaBucket, colorBucket) 合批，避免数千次独立 fill()。
const AURORA_COLOR_STEPS = 128;
const AURORA_ALPHA_STEPS = 20;
const auroraDarkColors: string[] = [];
const auroraLightColors: string[] = [];
const auroraBuckets = new Map<number, number[]>();

/** 1. 极光磨砂：流动多色光晕 + 精细透视点阵丝绸波纹。 */
function drawAuroraWave(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  isDark: boolean
): void {
  const stops = paletteStops("aurora", isDark);
  drawRadialWash(ctx, w, h, t, stops, isDark ? 0.28 : 0.23, [
    { x: 0.14 + Math.sin(t * 0.28) * 0.14, y: 0.78 + Math.cos(t * 0.22) * 0.1, rx: 0.36, p: 0 },
    { x: 0.48 + Math.cos(t * 0.24) * 0.16, y: 0.84 + Math.sin(t * 0.27) * 0.08, rx: 0.38, p: 0.3 },
    { x: 0.84 + Math.sin(t * 0.21 + 1.4) * 0.14, y: 0.76 + Math.cos(t * 0.25 + 0.7) * 0.1, rx: 0.36, p: 0.64 },
  ]);

  const colors = isDark ? auroraDarkColors : auroraLightColors;
  const cols = geometry.aurora.steps(w);
  const rows = geometry.aurora.rows;
  const dotBaseAlpha = isDark ? 0.62 : 0.5;
  const crestSpread = h * 0.22;

  for (const list of auroraBuckets.values()) list.length = 0;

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
      const rawAlpha = Math.min(1, dotBaseAlpha * depthFade * (0.28 + crest * 0.78) * edgeFade);
      // 与 aurora.vert 的平滑淡出一致，消除 0.04 硬截断导致的边缘颗粒差异。
      const alpha = rawAlpha * smoothstep(0.0, 0.08, rawAlpha);
      if (alpha < 0.008) continue;

      const alphaBucket = Math.max(1, Math.min(AURORA_ALPHA_STEPS, Math.round(alpha * AURORA_ALPHA_STEPS)));
      const radius = (0.68 + d * 0.46) * (0.72 + crest * 0.48);
      const phase = u * 0.95 + d * 0.14 - t * 0.085 + wave * 0.08;
      const colorIndex = Math.round(phase * AURORA_COLOR_STEPS) & (AURORA_COLOR_STEPS - 1);
      const key = (alphaBucket << 8) | colorIndex;
      let list = auroraBuckets.get(key);
      if (!list) {
        list = [];
        auroraBuckets.set(key, list);
      }
      list.push(x, y, radius);
    }
  }

  ctx.save();
  for (const [key, list] of auroraBuckets) {
    if (!list.length) continue;
    const alphaBucket = key >> 8;
    const colorIndex = key & 0xff;
    colors[colorIndex] ??= `rgb(${samplePalette(stops, colorIndex / AURORA_COLOR_STEPS).join(",")})`;
    ctx.fillStyle = colors[colorIndex];
    ctx.globalAlpha = alphaBucket / AURORA_ALPHA_STEPS;
    ctx.beginPath();
    for (let i = 0; i < list.length; i += 3) {
      const x = list[i];
      const y = list[i + 1];
      const r = list[i + 2];
      ctx.moveTo(x + r, y);
      ctx.arc(x, y, r, 0, Math.PI * 2);
    }
    ctx.fill();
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
  const stops = paletteStops("claude", isDark);
  drawRadialWash(ctx, w, h, t, stops, isDark ? 0.24 : 0.18, [
    { x: 0.18 + Math.sin(t * 0.22) * 0.1, y: 0.8 + Math.cos(t * 0.19) * 0.07, rx: 0.34, p: 0.05 },
    { x: 0.56 + Math.cos(t * 0.17) * 0.12, y: 0.86 + Math.sin(t * 0.21) * 0.06, rx: 0.38, p: 0.38 },
    { x: 0.86 + Math.sin(t * 0.2 + 1.1) * 0.08, y: 0.72 + Math.cos(t * 0.18) * 0.08, rx: 0.3, p: 0.72 },
  ]);

  // 缓动等高线丝痕，仿手工铜版画与棉纸纹理
  const lines = geometry.claude.rows;
  const steps = geometry.claude.steps(w);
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
  const dustCount = geometry.claude.particles;
  for (let i = 0; i < dustCount; i += 1) {
    const seedX = hash1(i * geometry.claude.stride + 1);
    const seedY = hash1(i * geometry.claude.stride + 2);
    const seedS = hash1(i * geometry.claude.stride + 3);
    const xFrac = ((seedX + t * (0.008 + seedS * 0.009) + Math.sin(t * 0.4 + i) * 0.015) % 1 + 1) % 1;
    const x = xFrac * w;
    const riseRaw = ((seedY - t * (0.016 + seedS * 0.014)) % 1 + 1) % 1;
    const y = riseRaw * h * 0.82 + h * 0.14;
    const edgeFade = Math.sin(riseRaw * Math.PI) * Math.min(1, Math.min(xFrac, 1 - xFrac) * 8);
    const pulse = 0.5 + 0.5 * Math.sin(t * (1.1 + seedS * 1.2) + i * 2.1);
    const [cr, cg, cb] = samplePalette(stops, seedS * 0.8 + 0.1);
    const alpha = (isDark ? 0.48 : 0.36) * (0.25 + pulse * 0.75) * edgeFade;
    if (alpha < 0.01) continue;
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
  const stops = paletteStops("deepseek", isDark);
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
  const steps = geometry.deepseek.steps(w);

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

    // 沿信号线巡航的遥测脉冲点（接近左右边界时平滑淡出，避免硬跳回起点）。
    for (let k = 0; k < 2; k += 1) {
      const u = ((t * (0.095 + wi * 0.022) + k * 0.5 + wi * 0.27) % 1 + 1) % 1;
      const edgeFade = Math.min(1, Math.min(u, 1 - u) * 10);
      if (edgeFade < 0.02) continue;
      const px = u * w;
      const py = evalY(u);
      const glow = ctx.createRadialGradient(px, py, 0, px, py, 9.5);
      glow.addColorStop(0, `rgba(${cr}, ${cg}, ${cb}, ${((isDark ? 0.85 : 0.72) * edgeFade).toFixed(3)})`);
      glow.addColorStop(0.35, `rgba(${cr}, ${cg}, ${cb}, ${(0.28 * edgeFade).toFixed(3)})`);
      glow.addColorStop(1, `rgba(${cr}, ${cg}, ${cb}, 0)`);
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(px, py, 9.5, 0, Math.PI * 2);
      ctx.fill();

      ctx.globalAlpha = edgeFade;
      ctx.fillStyle = isDark ? "#e0f2fe" : "#2563eb";
      ctx.beginPath();
      ctx.arc(px, py, 1.9, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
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
  const stops = paletteStops("forest", isDark);
  drawRadialWash(ctx, w, h, t, stops, isDark ? 0.26 : 0.2, [
    { x: 0.16 + Math.sin(t * 0.19) * 0.12, y: 0.76 + Math.cos(t * 0.16) * 0.08, rx: 0.36, p: 0.02 },
    { x: 0.5 + Math.cos(t * 0.16) * 0.14, y: 0.86 + Math.sin(t * 0.18) * 0.07, rx: 0.4, p: 0.36 },
    { x: 0.84 + Math.sin(t * 0.17 + 1.2) * 0.12, y: 0.74 + Math.cos(t * 0.2 + 0.5) * 0.09, rx: 0.34, p: 0.68 },
  ]);

  // 柔和重叠的苔绿薄雾帷幕（仿林间晨雾起伏）
  const veils = geometry.forest.rows;
  const steps = geometry.forest.steps(w);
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
  const fireflies = geometry.forest.particles;
  for (let i = 0; i < fireflies; i += 1) {
    const sx = hash1(i * geometry.forest.stride + 1);
    const sy = hash1(i * geometry.forest.stride + 2);
    const sp = hash1(i * geometry.forest.stride + 3);
    const sr = hash1(i * geometry.forest.stride + 4);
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
  const stops = paletteStops("dusk", isDark);
  drawRadialWash(ctx, w, h, t, stops, isDark ? 0.28 : 0.2, [
    { x: 0.14 + Math.sin(t * 0.2) * 0.12, y: 0.74 + Math.cos(t * 0.18) * 0.08, rx: 0.36, p: 0.05 },
    { x: 0.52 + Math.cos(t * 0.18) * 0.16, y: 0.8 + Math.sin(t * 0.22) * 0.08, rx: 0.42, p: 0.36 },
    { x: 0.86 + Math.sin(t * 0.23 + 1.5) * 0.1, y: 0.72 + Math.cos(t * 0.19 + 0.6) * 0.08, rx: 0.35, p: 0.72 },
  ]);

  // 漂浮的星座节点
  const starCount = geometry.dusk.particles;
  const nodes: Array<{ x: number; y: number; a: number; r: number; c: Rgb }> = [];
  for (let i = 0; i < starCount; i += 1) {
    const sx = hash1(i * geometry.dusk.stride + 1);
    const sy = hash1(i * geometry.dusk.stride + 2);
    const sp = hash1(i * geometry.dusk.stride + 3);
    const sr = hash1(i * geometry.dusk.stride + 4);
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
  const stops = paletteStops("rose", isDark);
  drawRadialWash(ctx, w, h, t, stops, isDark ? 0.25 : 0.19, [
    { x: 0.18 + Math.sin(t * 0.21) * 0.12, y: 0.78 + Math.cos(t * 0.19) * 0.08, rx: 0.36, p: 0 },
    { x: 0.52 + Math.cos(t * 0.2) * 0.14, y: 0.84 + Math.sin(t * 0.22) * 0.07, rx: 0.38, p: 0.32 },
    { x: 0.84 + Math.sin(t * 0.18 + 1.0) * 0.12, y: 0.76 + Math.cos(t * 0.21 + 0.4) * 0.08, rx: 0.34, p: 0.68 },
  ]);

  // 三层交叠的蔷薇缎带
  const ribbons = geometry.rose.rows;
  const steps = geometry.rose.steps(w);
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
  const petals = geometry.rose.particles;
  for (let i = 0; i < petals; i += 1) {
    const sx = hash1(i * geometry.rose.stride + 1);
    const sy = hash1(i * geometry.rose.stride + 2);
    const sp = hash1(i * geometry.rose.stride + 3);
    const sr = hash1(i * geometry.rose.stride + 4);
    const drift = ((sy + t * (0.042 + sp * 0.032)) % 1 + 1) % 1;
    const xFrac = (((sx + t * (0.018 + sp * 0.016) + Math.sin(t * 0.7 + i * 2.1) * 0.028) % 1) + 1) % 1;
    const x = xFrac * w;
    const y = h * (0.12 + drift * 0.86);
    const angle = t * (0.45 + sp * 0.4) * (i % 2 === 0 ? 1 : -1) + i * 1.2;
    const [cr, cg, cb] = samplePalette(stops, sp * 0.85);
    const edgeFade = Math.min(1, Math.min(xFrac, 1 - xFrac) * 10);
    const alpha = Math.sin(drift * Math.PI) * edgeFade * (isDark ? 0.48 : 0.38);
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

export const AuroraWaveBackdrop: React.FC<{ paused?: boolean }> = memo(({ paused = false }) => {
  const palettePreset = useAppStore((s) => s.experience.palettePreset);
  const hostRef = useRef<HTMLDivElement>(null);
  // 长任务开始和结束时仅切换时钟，不重建 Worker、画布和着色器。
  const pauseRef = useRef(paused);
  const syncRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    pauseRef.current = paused;
    syncRef.current?.();
  }, [paused]);

  useEffect(() => {
    if (palettePreset === "harness") return;
    const host = hostRef.current!;
    const seat = host.parentElement!;
    const forcedColors = window.matchMedia("(forced-colors: active)");
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let canvas: HTMLCanvasElement;
    // 等待 Worker 或主线程 WebGL 接管时，首帧仍需跟随主题、尺寸和像素密度。
    let preview: BackdropPlayer | undefined;
    let player: BackdropPlayer | undefined;
    let state: BackdropState;
    let inputTimer = 0;
    let resizeTimer = 0;

    const show = (next: HTMLCanvasElement) => {
      next.dataset.auroraWave = "true";
      next.dataset.themeBackdrop = palettePreset;
      const previousCanvas = canvas;
      preview = undefined;
      canvas = next;
      observer.disconnect();
      if (previousCanvas && previousCanvas !== next && previousCanvas.parentElement === host && !isMotionReduced()) {
        // 剥离退场画布的数据属性，避免交叉淡入期间出现重复的 [data-aurora-wave] / [data-theme-backdrop]。
        delete previousCanvas.dataset.auroraWave;
        delete previousCanvas.dataset.themeBackdrop;
        // 2D 首帧与 WebGL2 就绪画布叠层交叉淡入，消除硬切换闪跳。
        next.className = "absolute inset-0 block size-full opacity-0 transition-opacity duration-[200ms] ease-[var(--ui-ease-out)]";
        host.appendChild(next);
        let removed = false;
        const cleanupPrev = () => {
          if (removed) return;
          removed = true;
          window.clearTimeout(fallbackTimer);
          previousCanvas.remove();
          next.className = "block size-full";
        };
        const fallbackTimer = window.setTimeout(cleanupPrev, 260);
        next.addEventListener("transitionend", cleanupPrev, { once: true });
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            next.classList.remove("opacity-0");
            next.classList.add("opacity-100");
          });
        });
      } else {
        next.className = "block size-full";
        host.replaceChildren(next);
      }
      observer.observe(next);
    };
    const startCanvas = (): BackdropPlayer => {
      const el = document.createElement("canvas");
      const ctx = el.getContext("2d");
      el.dataset.renderer = "canvas2d";
      show(el);
      if (!ctx) return { update() {}, dispose() {} };
      return createPlayer({
        configure({ width, height, dpr }) {
          el.width = Math.round(width * dpr);
          el.height = Math.round(height * dpr);
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        },
        draw(seconds) {
          drawThemeBackdrop(ctx, state.width, state.height, seconds, palettePreset, state.dark);
        },
      }, 30);
    };

    const isVisible = () => useAppStore.getState().activeMainView === "chat" && !document.hidden && !forcedColors.matches;
    const pixelRatio = () => Math.min(window.devicePixelRatio || 1, 1.5);
    const sync = () => {
      if (!isVisible() || inputTimer) {
        if (player && state.running) {
          state = { ...state, running: false };
          player.update(state);
        }
        return;
      }
      // 同 DPR 缩放期间保留旧位图并保持动画时钟运转，仅延后重分配位图尺寸。
      if (resizeTimer) return;
      const rect = (canvas ?? host).getBoundingClientRect();
      state = {
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
        dpr: pixelRatio(),
        dark: useAppStore.getState().resolvedTheme === "dark",
        running: !pauseRef.current && !isMotionReduced(),
      };
      if (!player) {
        // 用当前主题的 2D 首帧覆盖 Worker 启动和着色器编译时间。
        preview = startCanvas();
        preview.update({ ...state, running: false });
        player = startAurora(palettePreset, state, show, () => {
          const canvasPlayer = preview ?? startCanvas();
          preview = undefined;
          return canvasPlayer;
        });
        return;
      }
      preview?.update({ ...state, running: false });
      player.update(state);
    };

    const onInput = (event: Event) => {
      // 离屏绘制不占用编辑器的主线程，连续输入时无需暂停背景。
      if (canvas?.dataset.renderer === "worker-webgl2") return;
      if (!(event.target instanceof HTMLElement) || !event.target.hasAttribute("data-composer-input")) return;
      const wasTyping = Boolean(inputTimer);
      window.clearTimeout(inputTimer);
      inputTimer = window.setTimeout(() => {
        inputTimer = 0;
        sync();
      }, 180);
      if (!wasTyping) sync();
    };
    // 普通拖动拉伸最后一帧，跨屏/缩放则立即按新密度绘制。
    const scheduleResize = () => {
      if (!player || !isVisible()) return;
      const rect = canvas.getBoundingClientRect();
      const dpr = pixelRatio();
      if (dpr === state.dpr && Math.round(rect.width) === state.width && Math.round(rect.height) === state.height) return;
      window.clearTimeout(resizeTimer);
      resizeTimer = 0;
      if (dpr === state.dpr) {
        resizeTimer = window.setTimeout(() => {
          resizeTimer = 0;
          sync();
        }, 120);
      }
      sync();
    };
    const observer = new ResizeObserver(scheduleResize);
    const motionObserver = new MutationObserver(sync);
    motionObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-motion"] });
    const stopWatchingRatio = watchPixelRatio(scheduleResize);
    const unsubscribe = useAppStore.subscribe((next, prev) => {
      if (next.activeMainView !== prev.activeMainView || next.resolvedTheme !== prev.resolvedTheme) sync();
    });
    seat.addEventListener("input", onInput);
    window.addEventListener("resize", scheduleResize);
    document.addEventListener("visibilitychange", sync);
    forcedColors.addEventListener("change", sync);
    motion.addEventListener("change", sync);
    syncRef.current = sync;
    sync();
    return () => {
      syncRef.current = undefined;
      unsubscribe();
      stopWatchingRatio();
      window.clearTimeout(inputTimer);
      window.clearTimeout(resizeTimer);
      observer.disconnect();
      motionObserver.disconnect();
      seat.removeEventListener("input", onInput);
      window.removeEventListener("resize", scheduleResize);
      document.removeEventListener("visibilitychange", sync);
      forcedColors.removeEventListener("change", sync);
      motion.removeEventListener("change", sync);
      player?.dispose();
      host.replaceChildren();
    };
  }, [palettePreset]);

  return <div ref={hostRef} aria-hidden="true" className="pointer-events-none absolute inset-0 -z-[1]" />;
});

AuroraWaveBackdrop.displayName = "AuroraWaveBackdrop";
