import React, { useCallback, useEffect, useId, useRef } from "react";
import { formatContextTokens } from "@/lib/contextStats";
import { useReducedEffects } from "@/lib/useMotionEnabled";

interface ContextTestTubeProps {
  /** Context usage ratio clamped to [0, 1]. */
  ratio: number;
  /** Rounded percentage [0, 100]. */
  pct: number;
  /** Full context window size in tokens (used for 25%/50%/75% tick labels). */
  contextWindow: number;
  /** Formatted speed readout shown underneath the tube (e.g. "89.9 tok/s" or "—"). */
  speedLabel: string;
}

const SVG_W = 122;
const SVG_H = 218;
const TUBE_W = 36;
const TUBE_H = 200;
const TUBE_R = 18;
// 玻璃管严格处于 SVG 与左侧列正中，右侧刻度自然排布在管壁外侧。
const TUBE_X = (SVG_W - TUBE_W) / 2;
const TUBE_Y = 9;
const INNER_PAD = 2.2;
const LIQUID_TOP_PAD = 10;
const LIQUID_BOTTOM_PAD = 2.5;
const WAVE_STEPS = 24;

// 使用相对管宽比例 fx，确保玻璃管位置调整时气泡始终居于管内。
const BUBBLES = [
  { fx: 0.18, cy: 198, r: 0.75, op: 0.58, dur: "3.2s", delay: "-0.3s" },
  { fx: 0.50, cy: 193, r: 0.95, op: 0.72, dur: "3.9s", delay: "-1.7s" },
  { fx: 0.84, cy: 188, r: 0.65, op: 0.52, dur: "2.8s", delay: "-0.9s" },
  { fx: 0.28, cy: 180, r: 1.15, op: 0.68, dur: "3.5s", delay: "-2.2s" },
  { fx: 0.68, cy: 173, r: 0.72, op: 0.58, dur: "4.1s", delay: "-1.2s" },
  { fx: 0.44, cy: 164, r: 1.3, op: 0.76, dur: "3.3s", delay: "-0.1s" },
  { fx: 0.86, cy: 156, r: 0.85, op: 0.6, dur: "4.4s", delay: "-2.6s" },
  { fx: 0.22, cy: 147, r: 0.95, op: 0.66, dur: "3.7s", delay: "-1.4s" },
  { fx: 0.60, cy: 139, r: 1.4, op: 0.74, dur: "4.2s", delay: "-0.6s" },
  { fx: 0.80, cy: 130, r: 0.72, op: 0.54, dur: "3.1s", delay: "-2.0s" },
  { fx: 0.34, cy: 121, r: 1.1, op: 0.7, dur: "3.8s", delay: "-0.8s" },
  { fx: 0.64, cy: 112, r: 0.85, op: 0.62, dur: "4.5s", delay: "-2.9s" },
  { fx: 0.20, cy: 103, r: 1.2, op: 0.68, dur: "3.6s", delay: "-1.1s" },
  { fx: 0.88, cy: 94, r: 0.9, op: 0.56, dur: "4.3s", delay: "-0.4s" },
  { fx: 0.52, cy: 85, r: 1.25, op: 0.74, dur: "3.9s", delay: "-2.4s" },
  { fx: 0.28, cy: 76, r: 0.78, op: 0.58, dur: "3.4s", delay: "-1.8s" },
  { fx: 0.76, cy: 67, r: 1.1, op: 0.66, dur: "4.6s", delay: "-0.5s" },
  { fx: 0.46, cy: 58, r: 0.88, op: 0.62, dur: "3.2s", delay: "-2.7s" },
  { fx: 0.66, cy: 49, r: 1.05, op: 0.66, dur: "4.0s", delay: "-1.5s" },
  { fx: 0.24, cy: 40, r: 0.72, op: 0.52, dur: "3.5s", delay: "-0.9s" },
  { fx: 0.56, cy: 32, r: 0.92, op: 0.62, dur: "3.7s", delay: "-2.1s" },
];

type TubeTone = "ok" | "warn" | "high" | "danger";

function resolveTubeTone(pct: number): TubeTone {
  if (pct >= 96) return "danger";
  if (pct >= 80) return "high";
  if (pct > 60) return "warn";
  return "ok";
}

function computeWavePoints(
  baseY: number,
  tilt: number,
  ripple: number,
  phase: number,
  backOffset: number,
  meniscusBow: number
): Array<[number, number]> {
  const xStart = TUBE_X - 2;
  const xEnd = TUBE_X + TUBE_W + 2;
  const span = xEnd - xStart;
  const pts: Array<[number, number]> = [];
  for (let i = 0; i <= WAVE_STEPS; i += 1) {
    const frac = i / WAVE_STEPS;
    const u = frac * 2 - 1; // -1 (左壁) .. +1 (右壁)
    const x = xStart + frac * span;
    const slosh = u * tilt;
    const osc =
      (Math.sin(u * Math.PI * 1.35 + phase + backOffset) * 3.8 +
        Math.cos(u * Math.PI * 2.15 - phase * 0.74 + backOffset * 1.4) * 1.5) *
      ripple;
    const bow = (1 - u * u) * meniscusBow;
    pts.push([x, baseY + slosh + osc + bow]);
  }
  return pts;
}

function pointsToLinePath(pts: Array<[number, number]>): string {
  if (pts.length < 2) return "";
  let d = `M${pts[0][0].toFixed(2)},${pts[0][1].toFixed(2)}`;
  for (let i = 1; i < pts.length - 1; i += 1) {
    const mx = (pts[i][0] + pts[i + 1][0]) * 0.5;
    const my = (pts[i][1] + pts[i + 1][1]) * 0.5;
    d += ` Q${pts[i][0].toFixed(2)},${pts[i][1].toFixed(2)} ${mx.toFixed(2)},${my.toFixed(2)}`;
  }
  const last = pts[pts.length - 1];
  return `${d} L${last[0].toFixed(2)},${last[1].toFixed(2)}`;
}

function pointsToFillPath(pts: Array<[number, number]>): string {
  const bottomY = TUBE_Y + TUBE_H + 6;
  const xStart = TUBE_X - 2;
  const xEnd = TUBE_X + TUBE_W + 2;
  return `${pointsToLinePath(pts)} L${xEnd.toFixed(2)},${bottomY} L${xStart.toFixed(2)},${bottomY} Z`;
}

export const ContextTestTube: React.FC<ContextTestTubeProps> = ({
  ratio,
  pct,
  contextWindow,
  speedLabel,
}) => {
  const uid = useId().replace(/:/g, "");
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;

  const usableHeight = TUBE_H - LIQUID_TOP_PAD - LIQUID_BOTTOM_PAD;
  const fillHeight = clamped > 0 ? Math.max(12, clamped * usableHeight) : 0;
  const surfaceY = TUBE_Y + TUBE_H - LIQUID_BOTTOM_PAD - fillHeight;
  const tone = resolveTubeTone(pct);

  const surfaceYRef = useRef(surfaceY);
  surfaceYRef.current = surfaceY;

  const fillHeightRef = useRef(fillHeight);
  fillHeightRef.current = fillHeight;

  const physicsRef = useRef({
    displaySurfaceY: surfaceY,
    surfaceVel: 0,
    tilt: 0,
    tiltVel: 0,
    ripple: 0,
    phase: 0,
    rafId: 0,
    lastFrame: 0,
    lastPointerX: null as number | null,
    lastPointerY: null as number | null,
    lastPointerTime: 0,
    smoothedVx: 0,
  });

  const backFillRef = useRef<SVGPathElement>(null);
  const frontFillRef = useRef<SVGPathElement>(null);
  const frontClipPathRef = useRef<SVGPathElement>(null);
  const frontRimRef = useRef<SVGPathElement>(null);
  const frontGlowRef = useRef<SVGPathElement>(null);
  const backRimRef = useRef<SVGPathElement>(null);
  const bubblesGroupRef = useRef<SVGGElement>(null);

  const applyFrame = useCallback(() => {
    const p = physicsRef.current;
    const baseY = p.displaySurfaceY;
    const frontPts = computeWavePoints(baseY, p.tilt, p.ripple, p.phase, 0, 1.5);
    const backPts = computeWavePoints(baseY - 1.3, -p.tilt * 0.42, p.ripple * 0.9, p.phase * 1.06, 2.3, -2.35);

    const frontFillD = pointsToFillPath(frontPts);
    const frontRimD = pointsToLinePath(frontPts);
    const backFillD = pointsToFillPath(backPts);
    const backRimD = pointsToLinePath(backPts);

    backFillRef.current?.setAttribute("d", backFillD);
    backRimRef.current?.setAttribute("d", backRimD);
    frontFillRef.current?.setAttribute("d", frontFillD);
    frontClipPathRef.current?.setAttribute("d", frontFillD);
    frontRimRef.current?.setAttribute("d", frontRimD);
    frontGlowRef.current?.setAttribute("d", frontRimD);

    if (bubblesGroupRef.current) {
      const sway = (p.tilt * 0.35).toFixed(2);
      bubblesGroupRef.current.setAttribute("transform", `translate(${sway}, 0)`);
    }
  }, []);

  const reduced = useReducedEffects();
  const ensureLoop = useCallback(() => {
    const p = physicsRef.current;
    if (p.rafId || fillHeightRef.current <= 0) return;
    p.lastFrame = performance.now();
    const step = (now: number) => {
      const totalDt = Math.min(0.032, Math.max(0.001, (now - p.lastFrame) / 1000));
      p.lastFrame = now;

      // Sub-step integration so 60Hz and 144Hz share consistent liquid slosh physics.
      const SUBSTEP = 1 / 120;
      let rem = totalDt;
      const targetY = surfaceYRef.current;
      while (rem > 0) {
        const dt = Math.min(rem, SUBSTEP);
        rem -= dt;

        const stiffness = 60;
        const damping = 3.7;
        const accel = -stiffness * p.tilt - damping * p.tiltVel;
        p.tiltVel += accel * dt;
        p.tilt += p.tiltVel * dt;
        if (p.tilt > 12) {
          p.tilt = 12;
          if (p.tiltVel > 0) p.tiltVel *= -0.35;
        } else if (p.tilt < -12) {
          p.tilt = -12;
          if (p.tiltVel < 0) p.tiltVel *= -0.35;
        }

        const levelAccel = -95 * (p.displaySurfaceY - targetY) - 16 * p.surfaceVel;
        p.surfaceVel += levelAccel * dt;
        p.displaySurfaceY += p.surfaceVel * dt;
      }

      p.phase += totalDt * 7.6;
      p.ripple *= Math.exp(-totalDt * 1.36);

      applyFrame();

      const levelErr = Math.abs(p.displaySurfaceY - targetY) + Math.abs(p.surfaceVel) * 0.05;
      const energy = Math.abs(p.tilt) + Math.abs(p.tiltVel) * 0.14 + p.ripple * 2.4 + levelErr;
      if (energy > 0.03) {
        p.rafId = window.requestAnimationFrame(step);
      } else {
        p.rafId = 0;
        p.tilt = 0;
        p.tiltVel = 0;
        p.ripple = 0;
        p.displaySurfaceY = targetY;
        p.surfaceVel = 0;
        applyFrame();
      }
    };
    p.rafId = window.requestAnimationFrame(step);
  }, [applyFrame]);

  const excite = useCallback(
    (tiltImpulse: number, rippleBoost: number) => {
      if (fillHeightRef.current <= 0 || reduced) return;
      const p = physicsRef.current;
      p.tiltVel = Math.max(-72, Math.min(72, p.tiltVel + tiltImpulse));
      p.ripple = Math.min(1.25, Math.max(p.ripple, rippleBoost));
      ensureLoop();
    },
    [ensureLoop, reduced]
  );

  useEffect(() => {
    const p = physicsRef.current;
    if (reduced || fillHeight <= 0) {
      if (p.rafId) window.cancelAnimationFrame(p.rafId);
      p.rafId = p.tilt = p.tiltVel = p.ripple = p.surfaceVel = 0;
      p.displaySurfaceY = surfaceY;
    } else {
      excite(10, 0.35);
    }
    applyFrame();
  }, [applyFrame, excite, fillHeight, surfaceY, reduced]);

  useEffect(() => {
    const p = physicsRef.current;
    return () => {
      if (p.rafId) {
        window.cancelAnimationFrame(p.rafId);
        p.rafId = 0;
      }
    };
  }, []);

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const p = physicsRef.current;
      const now = performance.now();
      if (p.lastPointerX !== null && p.lastPointerY !== null && now > p.lastPointerTime) {
        const dt = Math.max(0.012, (now - p.lastPointerTime) / 1000);
        const rawVx = (e.clientX - p.lastPointerX) / dt;
        const vy = (e.clientY - p.lastPointerY) / dt;
        // Low-pass filter velocity spikes so mouse jitter doesn't slam the meniscus against ±12.
        p.smoothedVx = p.smoothedVx * 0.55 + rawVx * 0.45;
        const speed = Math.hypot(p.smoothedVx, vy);
        const impulse = Math.max(-36, Math.min(36, -p.smoothedVx * 0.075));
        const rippleBoost = Math.min(1.12, Math.max(0.28, speed * 0.0014));
        excite(impulse, rippleBoost);
      }
      p.lastPointerX = e.clientX;
      p.lastPointerY = e.clientY;
      p.lastPointerTime = now;
    },
    [excite]
  );

  const handlePointerEnter = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const p = physicsRef.current;
      p.lastPointerX = e.clientX;
      p.lastPointerY = e.clientY;
      p.lastPointerTime = performance.now();
      p.smoothedVx = 0;
      const rect = e.currentTarget.getBoundingClientRect();
      const enteredFromRight = e.clientX >= rect.left + rect.width / 2;
      excite(enteredFromRight ? -20 : 20, 0.6);
    },
    [excite]
  );

  const handlePointerLeave = useCallback(() => {
    const p = physicsRef.current;
    p.lastPointerX = null;
    p.lastPointerY = null;
    p.smoothedVx = 0;
  }, []);

  const handleClick = useCallback(() => {
    const dir = physicsRef.current.tilt >= 0 ? -1 : 1;
    excite(dir * 48, 1.1);
  }, [excite]);

  const majorTicks = [0.75, 0.5, 0.25].map((frac) => ({
    frac,
    y: TUBE_Y + LIQUID_TOP_PAD + usableHeight * (1 - frac),
    label: formatContextTokens(contextWindow * frac),
  }));

  const minorTicks = [0.875, 0.625, 0.375, 0.125].map(
    (frac) => TUBE_Y + LIQUID_TOP_PAD + usableHeight * (1 - frac)
  );

  const clipId = `tube-clip-${uid}`;
  const liquidClipId = `tube-liquid-clip-${uid}`;
  const liquidGradId = `tube-liquid-${uid}`;
  const liquidCoreGradId = `tube-liquid-core-${uid}`;
  const backWaveGradId = `tube-back-wave-${uid}`;
  const glassGradId = `tube-glass-${uid}`;
  const domeShadowId = `tube-dome-shadow-${uid}`;
  const sheenGradId = `tube-sheen-${uid}`;
  const rimGradId = `tube-rim-${uid}`;
  const outerGlowId = `tube-glow-${uid}`;

  // 四段式水位配色：常规（随主题蓝/绿/粉）→ 偏高（琥珀金黄）→ 接近满（焦糖琥珀→香槟亮金）→ 临界（绯红珊瑚）。
  const liquidBottomColor =
    tone === "danger"
      ? "var(--pragent-tube-danger-bottom)"
      : tone === "high"
        ? "var(--pragent-tube-high-bottom)"
        : tone === "warn"
          ? "var(--pragent-tube-warn-bottom)"
          : "var(--pragent-tube-liquid-bottom)";
  const liquidMidColor =
    tone === "danger"
      ? "var(--pragent-tube-danger-mid)"
      : tone === "high"
        ? "var(--pragent-tube-high-mid)"
        : tone === "warn"
          ? "var(--pragent-tube-warn-mid)"
          : "color-mix(in srgb, var(--pragent-tube-liquid-bottom) 46%, var(--pragent-tube-liquid-top))";
  const liquidTopColor =
    tone === "danger"
      ? "var(--pragent-tube-danger-top)"
      : tone === "high"
        ? "var(--pragent-tube-high-top)"
        : tone === "warn"
          ? "var(--pragent-tube-warn-top)"
          : "var(--pragent-tube-liquid-top)";
  const meniscusGlowColor =
    tone === "danger"
      ? "color-mix(in srgb, var(--pragent-tube-danger-top) 38%, white)"
      : tone === "high"
        ? "color-mix(in srgb, var(--pragent-tube-high-top) 48%, white)"
        : tone === "warn"
          ? "color-mix(in srgb, var(--pragent-tube-warn-top) 44%, white)"
          : "color-mix(in srgb, var(--pragent-tube-liquid-top) 42%, white)";

  const tickAccentColor =
    tone === "danger"
      ? "var(--pragent-tube-danger-mid)"
      : tone === "high" || tone === "warn"
        ? "var(--pragent-tube-high-mid)"
        : liquidTopColor;

  const pctColorClass =
    tone === "danger"
      ? "text-danger"
      : tone === "high" || tone === "warn"
        ? "text-[var(--pragent-tube-high-label)]"
        : "text-tx-primary";

  const initFrontPts = computeWavePoints(surfaceY, 0, 0, 0, 0, 1.5);
  const initBackPts = computeWavePoints(surfaceY - 1.3, 0, 0, 0, 2.3, -2.35);
  const initFrontFillD = pointsToFillPath(initFrontPts);
  const initFrontRimD = pointsToLinePath(initFrontPts);
  const initBackFillD = pointsToFillPath(initBackPts);
  const initBackRimD = pointsToLinePath(initBackPts);

  return (
    <div
      data-tone={tone}
      onPointerEnter={handlePointerEnter}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onClick={handleClick}
      className="pragent-test-tube-col flex w-[138px] shrink-0 cursor-pointer flex-col items-center justify-between border-r border-bd-divider px-2 py-3.5 select-none"
    >
      <div className="flex w-full items-baseline justify-between px-2">
        <span className="text-[11px] font-medium tracking-[0.06em] text-tx-secondary">CTX</span>
        <span className={`font-mono text-[13.5px] font-semibold tabular-nums ${pctColorClass}`}>
          {pct}%
        </span>
      </div>

      <svg
        width={SVG_W}
        height={SVG_H}
        viewBox={`0 0 ${SVG_W} ${SVG_H}`}
        className="my-2 min-h-0 overflow-visible"
        aria-hidden="true"
      >
        <defs>
          <clipPath id={clipId}>
            <rect
              x={TUBE_X + INNER_PAD}
              y={TUBE_Y + INNER_PAD}
              width={TUBE_W - INNER_PAD * 2}
              height={TUBE_H - INNER_PAD * 2}
              rx={TUBE_R - INNER_PAD}
            />
          </clipPath>

          <clipPath id={liquidClipId}>
            <path ref={frontClipPathRef} d={initFrontFillD} />
          </clipPath>

          <linearGradient id={liquidGradId} x1="0" y1="1" x2="0" y2="0">
            <stop offset="0%" stopColor={liquidBottomColor} stopOpacity="0.98" />
            <stop offset="46%" stopColor={liquidMidColor} stopOpacity="0.96" />
            <stop offset="86%" stopColor={liquidTopColor} stopOpacity="0.96" />
            <stop offset="100%" stopColor={meniscusGlowColor} stopOpacity="0.99" />
          </linearGradient>

          <linearGradient id={liquidCoreGradId} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="black" stopOpacity="0.30" />
            <stop offset="22%" stopColor="white" stopOpacity="0.06" />
            <stop offset="46%" stopColor="white" stopOpacity="0.16" />
            <stop offset="72%" stopColor="white" stopOpacity="0.03" />
            <stop offset="100%" stopColor="black" stopOpacity="0.36" />
          </linearGradient>

          <linearGradient id={backWaveGradId} x1="0" y1="1" x2="0" y2="0">
            <stop offset="0%" stopColor={liquidMidColor} stopOpacity="0.46" />
            <stop offset="100%" stopColor={meniscusGlowColor} stopOpacity="0.72" />
          </linearGradient>

          <linearGradient id={glassGradId} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="var(--pragent-tube-glass-edge)" stopOpacity="0.32" />
            <stop offset="20%" stopColor="var(--pragent-tube-glass-fill)" stopOpacity="0.10" />
            <stop offset="56%" stopColor="var(--pragent-tube-glass-fill)" stopOpacity="0.03" />
            <stop offset="84%" stopColor="var(--pragent-tube-glass-fill)" stopOpacity="0.08" />
            <stop offset="100%" stopColor="var(--pragent-tube-glass-edge)" stopOpacity="0.26" />
          </linearGradient>

          <linearGradient id={domeShadowId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--pragent-tube-dome-shade)" stopOpacity="1" />
            <stop offset="55%" stopColor="var(--pragent-tube-dome-shade)" stopOpacity="0.35" />
            <stop offset="100%" stopColor="var(--pragent-tube-dome-shade)" stopOpacity="0" />
          </linearGradient>

          <linearGradient id={sheenGradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="white" stopOpacity="0.78" />
            <stop offset="14%" stopColor="white" stopOpacity="0.36" />
            <stop offset="52%" stopColor="white" stopOpacity="0.20" />
            <stop offset="88%" stopColor="white" stopOpacity="0.30" />
            <stop offset="100%" stopColor="white" stopOpacity="0.60" />
          </linearGradient>

          <linearGradient id={rimGradId} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="var(--pragent-tube-outline)" stopOpacity="0.96" />
            <stop offset="50%" stopColor="var(--pragent-tube-outline)" stopOpacity="0.55" />
            <stop offset="100%" stopColor="var(--pragent-tube-outline)" stopOpacity="0.94" />
          </linearGradient>

          <radialGradient id={outerGlowId} cx="50%" cy="55%" r="54%">
            <stop offset="0%" stopColor={liquidMidColor} stopOpacity="0.18" />
            <stop offset="100%" stopColor={liquidMidColor} stopOpacity="0" />
          </radialGradient>
        </defs>

        {fillHeight > 0 && (
          <ellipse
            cx={TUBE_X + TUBE_W / 2}
            cy={Math.max(TUBE_Y + 46, surfaceY + fillHeight * 0.45)}
            rx={30}
            ry={Math.max(28, fillHeight * 0.62)}
            fill={`url(#${outerGlowId})`}
          />
        )}

        <rect
          x={TUBE_X}
          y={TUBE_Y}
          width={TUBE_W}
          height={TUBE_H}
          rx={TUBE_R}
          fill={`url(#${glassGradId})`}
        />

        <g clipPath={`url(#${clipId})`}>
          <rect
            x={TUBE_X}
            y={TUBE_Y}
            width={TUBE_W}
            height={32}
            fill={`url(#${domeShadowId})`}
          />

          {fillHeight > 0 && (
            <>
              <path
                ref={backFillRef}
                d={initBackFillD}
                fill={`url(#${backWaveGradId})`}
              />
              <path
                ref={backRimRef}
                d={initBackRimD}
                fill="none"
                stroke={meniscusGlowColor}
                strokeOpacity="0.46"
                strokeWidth="0.95"
              />

              <path
                ref={frontFillRef}
                d={initFrontFillD}
                fill={`url(#${liquidGradId})`}
              />
              <g clipPath={`url(#${liquidClipId})`}>
                <rect
                  x={TUBE_X}
                  y={TUBE_Y}
                  width={TUBE_W}
                  height={TUBE_H + 4}
                  fill={`url(#${liquidCoreGradId})`}
                />
                <g ref={bubblesGroupRef}>
                  {BUBBLES.map((b, i) => (
                    <circle
                      key={i}
                      cx={TUBE_X + 6 + b.fx * (TUBE_W - 12)}
                      cy={b.cy}
                      r={b.r}
                      fill="white"
                      fillOpacity={b.op}
                      className="pragent-tube-bubble"
                      style={{
                        animationDuration: b.dur,
                        animationDelay: b.delay,
                      }}
                    />
                  ))}
                </g>
              </g>

              <path
                ref={frontGlowRef}
                d={initFrontRimD}
                fill="none"
                stroke={liquidTopColor}
                strokeOpacity="0.50"
                strokeWidth="3.2"
                strokeLinecap="round"
              />
              <path
                ref={frontRimRef}
                d={initFrontRimD}
                fill="none"
                stroke="white"
                strokeOpacity="0.86"
                strokeWidth="1.15"
                strokeLinecap="round"
              />
            </>
          )}

          {/* 顶部圆顶内弧玻璃反光 */}
          <path
            d={`M${TUBE_X + 6.5},${TUBE_Y + 13} C${TUBE_X + 8.5},${TUBE_Y + 4.5} ${TUBE_X + TUBE_W - 8.5},${TUBE_Y + 4.5} ${TUBE_X + TUBE_W - 6.5},${TUBE_Y + 13}`}
            fill="none"
            stroke="white"
            strokeOpacity="0.46"
            strokeWidth="1.75"
            strokeLinecap="round"
          />

          {/* 左侧主高光玻璃折射带 */}
          <rect
            x={TUBE_X + 4}
            y={TUBE_Y + 12}
            width={2.9}
            height={TUBE_H - 24}
            rx={1.45}
            fill={`url(#${sheenGradId})`}
          />
          <rect
            x={TUBE_X + 8.2}
            y={TUBE_Y + 18}
            width={1.0}
            height={TUBE_H - 36}
            rx={0.5}
            fill="white"
            fillOpacity="0.20"
          />

          {/* 右侧细壁高光 */}
          <rect
            x={TUBE_X + TUBE_W - 5.4}
            y={TUBE_Y + 16}
            width={1.35}
            height={TUBE_H - 32}
            rx={0.675}
            fill="white"
            fillOpacity="0.34"
          />

          {/* 底部半球玻璃厚底折射月牙 */}
          <path
            d={`M${TUBE_X + 6},${TUBE_Y + TUBE_H - 12.5} C${TUBE_X + 10},${TUBE_Y + TUBE_H - 3.8} ${TUBE_X + TUBE_W - 10},${TUBE_Y + TUBE_H - 3.8} ${TUBE_X + TUBE_W - 6},${TUBE_Y + TUBE_H - 12.5}`}
            fill="none"
            stroke="white"
            strokeOpacity="0.64"
            strokeWidth="2.0"
            strokeLinecap="round"
          />
        </g>

        <rect
          x={TUBE_X + 1.0}
          y={TUBE_Y + 1.0}
          width={TUBE_W - 2.0}
          height={TUBE_H - 2.0}
          rx={TUBE_R - 1.0}
          fill="none"
          stroke="white"
          strokeOpacity="0.36"
          strokeWidth="0.8"
        />
        <rect
          x={TUBE_X}
          y={TUBE_Y}
          width={TUBE_W}
          height={TUBE_H}
          rx={TUBE_R}
          fill="none"
          stroke={`url(#${rimGradId})`}
          strokeWidth="1.25"
        />

        {minorTicks.map((y, idx) => (
          <line
            key={idx}
            x1={TUBE_X + TUBE_W + 4}
            y1={y}
            x2={TUBE_X + TUBE_W + 6.5}
            y2={y}
            stroke="var(--ui-text-muted)"
            strokeOpacity="0.42"
            strokeWidth="0.95"
            strokeLinecap="round"
          />
        ))}

        {majorTicks.map((tick) => {
          const active = tick.frac <= clamped + 0.005;
          return (
            <g key={tick.frac}>
              <line
                x1={TUBE_X + TUBE_W + 4}
                y1={tick.y}
                x2={TUBE_X + TUBE_W + 8.8}
                y2={tick.y}
                stroke={active ? tickAccentColor : "var(--ui-text-muted)"}
                strokeOpacity={active ? 0.94 : 0.56}
                strokeWidth="1.25"
                strokeLinecap="round"
              />
              <text
                x={TUBE_X + TUBE_W + 12}
                y={tick.y + 3.4}
                fontSize="10"
                fontWeight={active ? 600 : 500}
                fontFamily="var(--ui-font-mono)"
                fill={active ? "var(--ui-text-primary)" : "var(--ui-text-secondary)"}
              >
                {tick.label}
              </text>
            </g>
          );
        })}
      </svg>

      <span className="w-full shrink-0 truncate text-center font-mono text-[11px] tabular-nums text-tx-secondary">
        {speedLabel}
      </span>
    </div>
  );
};
