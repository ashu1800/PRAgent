import React, { useId } from "react";
import { formatContextTokens } from "@/lib/contextStats";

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

const TUBE_X = 16;
const TUBE_Y = 8;
const TUBE_W = 32;
const TUBE_H = 164;
const TUBE_R = 16;
const LIQUID_TOP_PAD = 7;
const LIQUID_BOTTOM_PAD = 2;

const BUBBLES = [
  { cx: 24, cy: 162, r: 1.1, op: 0.65, dur: "3.1s", delay: "-0.4s" },
  { cx: 36, cy: 158, r: 1.3, op: 0.58, dur: "3.7s", delay: "-1.6s" },
  { cx: 29, cy: 152, r: 0.9, op: 0.72, dur: "2.9s", delay: "-2.1s" },
  { cx: 25, cy: 138, r: 1.5, op: 0.65, dur: "3.4s", delay: "0s" },
  { cx: 39, cy: 126, r: 1.8, op: 0.55, dur: "4.1s", delay: "-1.1s" },
  { cx: 30, cy: 110, r: 1.2, op: 0.72, dur: "3.6s", delay: "-2.3s" },
  { cx: 41, cy: 96, r: 1.4, op: 0.58, dur: "4.5s", delay: "-0.7s" },
  { cx: 26, cy: 84, r: 1.1, op: 0.62, dur: "3.8s", delay: "-1.9s" },
  { cx: 35, cy: 68, r: 1.5, op: 0.5, dur: "4.8s", delay: "-2.8s" },
  { cx: 30, cy: 52, r: 1.0, op: 0.68, dur: "3.4s", delay: "-1.5s" },
];

export const ContextTestTube: React.FC<ContextTestTubeProps> = ({
  ratio,
  pct,
  contextWindow,
  speedLabel,
}) => {
  const uid = useId().replace(/:/g, "");
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;

  const usableHeight = TUBE_H - LIQUID_TOP_PAD - LIQUID_BOTTOM_PAD;
  const fillHeight = clamped > 0 ? Math.max(8, clamped * usableHeight) : 0;
  const surfaceY = TUBE_Y + TUBE_H - LIQUID_BOTTOM_PAD - fillHeight;

  const tone =
    pct > 85 ? "danger" : pct > 65 ? "warn" : "ok";

  const majorTicks = [0.75, 0.5, 0.25].map((frac) => ({
    frac,
    y: TUBE_Y + LIQUID_TOP_PAD + usableHeight * (1 - frac),
    label: formatContextTokens(contextWindow * frac),
  }));

  const minorTicks = [0.875, 0.625, 0.375, 0.125].map(
    (frac) => TUBE_Y + LIQUID_TOP_PAD + usableHeight * (1 - frac)
  );

  const clipId = `tube-clip-${uid}`;
  const liquidGradId = `tube-liquid-${uid}`;
  const glassGradId = `tube-glass-${uid}`;
  const sheenGradId = `tube-sheen-${uid}`;
  const rimGradId = `tube-rim-${uid}`;

  const liquidBottomColor =
    tone === "danger"
      ? "var(--ui-danger)"
      : tone === "warn"
        ? "var(--ui-warning)"
        : "var(--pragent-tube-liquid-bottom)";
  const liquidTopColor =
    tone === "danger"
      ? "color-mix(in srgb, var(--ui-danger) 68%, white)"
      : tone === "warn"
        ? "color-mix(in srgb, var(--ui-warning) 62%, var(--ui-data-amber, var(--ui-warning)))"
        : "var(--pragent-tube-liquid-top)";
  const meniscusColor =
    tone === "danger"
      ? "color-mix(in srgb, var(--ui-danger) 42%, white)"
      : tone === "warn"
        ? "color-mix(in srgb, var(--ui-warning) 35%, white)"
        : "color-mix(in srgb, var(--pragent-tube-liquid-top) 52%, white)";

  return (
    <div
      data-tone={tone}
      className="pragent-test-tube-col flex w-[118px] shrink-0 flex-col items-center justify-between border-r-[0.5px] border-bd-divider px-3 py-3"
    >
      <div className="flex w-full items-baseline justify-between px-0.5">
        <span className="text-[10.5px] font-medium tracking-[0.06em] text-tx-muted">CTX</span>
        <span className="font-mono text-[13px] font-semibold tabular-nums text-tx-primary">
          {pct}%
        </span>
      </div>

      <svg
        width="92"
        height="182"
        viewBox="0 0 92 182"
        className="my-2 overflow-visible shrink-0"
        aria-hidden="true"
      >
        <defs>
          <clipPath id={clipId}>
            <rect
              x={TUBE_X + 1.5}
              y={TUBE_Y + 1.5}
              width={TUBE_W - 3}
              height={TUBE_H - 3}
              rx={TUBE_R - 1.5}
            />
          </clipPath>

          <linearGradient id={liquidGradId} x1="0" y1="1" x2="0" y2="0">
            <stop offset="0%" stopColor={liquidBottomColor} />
            <stop offset="65%" stopColor={liquidTopColor} />
            <stop offset="100%" stopColor={liquidTopColor} stopOpacity="0.95" />
          </linearGradient>

          <linearGradient id={glassGradId} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="var(--pragent-tube-glass-edge)" stopOpacity="0.22" />
            <stop offset="28%" stopColor="var(--pragent-tube-glass-fill)" stopOpacity="0.10" />
            <stop offset="68%" stopColor="var(--pragent-tube-glass-fill)" stopOpacity="0.04" />
            <stop offset="100%" stopColor="var(--pragent-tube-glass-edge)" stopOpacity="0.16" />
          </linearGradient>

          <linearGradient id={sheenGradId} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="white" stopOpacity="0.58" />
            <stop offset="45%" stopColor="white" stopOpacity="0.18" />
            <stop offset="100%" stopColor="white" stopOpacity="0" />
          </linearGradient>

          <linearGradient id={rimGradId} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="var(--pragent-tube-outline)" stopOpacity="0.95" />
            <stop offset="50%" stopColor="var(--pragent-tube-outline)" stopOpacity="0.65" />
            <stop offset="100%" stopColor="var(--pragent-tube-outline)" stopOpacity="0.92" />
          </linearGradient>
        </defs>

        {/* Subtle outer glass halo */}
        <rect
          x={TUBE_X}
          y={TUBE_Y}
          width={TUBE_W}
          height={TUBE_H}
          rx={TUBE_R}
          fill={`url(#${glassGradId})`}
        />

        {/* Liquid column + bubbles clipped inside the glass bore */}
        <g clipPath={`url(#${clipId})`}>
          {fillHeight > 0 && (
            <>
              <rect
                x={TUBE_X}
                y={surfaceY}
                width={TUBE_W}
                height={TUBE_Y + TUBE_H - surfaceY + 4}
                fill={`url(#${liquidGradId})`}
                className="pragent-tube-liquid-rect"
              />
              {/* Soft horizontal shading inside liquid for cylindrical depth */}
              <rect
                x={TUBE_X + 1}
                y={surfaceY}
                width={7}
                height={TUBE_Y + TUBE_H - surfaceY + 4}
                fill="white"
                fillOpacity="0.16"
              />
              <rect
                x={TUBE_X + TUBE_W - 6}
                y={surfaceY}
                width={6}
                height={TUBE_Y + TUBE_H - surfaceY + 4}
                fill="black"
                fillOpacity="0.14"
              />

              {/* Tiny effervescent bubbles inside the liquid */}
              {BUBBLES.map((b, i) =>
                b.cy > surfaceY + 5 ? (
                  <circle
                    key={i}
                    cx={b.cx}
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
                ) : null
              )}

              {/* Curved meniscus surface */}
              <ellipse
                cx={TUBE_X + TUBE_W / 2}
                cy={surfaceY}
                rx={(TUBE_W - 3) / 2}
                ry={3.1}
                fill={meniscusColor}
                fillOpacity="0.88"
                stroke={liquidBottomColor}
                strokeOpacity="0.42"
                strokeWidth="0.7"
              />
              <ellipse
                cx={TUBE_X + TUBE_W / 2}
                cy={surfaceY - 0.35}
                rx={(TUBE_W - 6.5) / 2}
                ry={1.35}
                fill="white"
                fillOpacity="0.42"
              />
            </>
          )}

          {/* Top lip inner shadow */}
          <rect
            x={TUBE_X}
            y={TUBE_Y}
            width={TUBE_W}
            height={10}
            fill="var(--pragent-tube-outline)"
            fillOpacity="0.08"
          />

          {/* Vertical specular glass reflection streaks */}
          <rect
            x={TUBE_X + 4.5}
            y={TUBE_Y + 6}
            width={4.2}
            height={TUBE_H - 18}
            rx={2.1}
            fill={`url(#${sheenGradId})`}
          />
          <rect
            x={TUBE_X + TUBE_W - 6.8}
            y={TUBE_Y + 12}
            width={1.5}
            height={TUBE_H - 28}
            rx={0.75}
            fill="white"
            fillOpacity="0.22"
          />
        </g>

        {/* Outer glass outline */}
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

        {/* Minor calibration ticks */}
        {minorTicks.map((y, idx) => (
          <line
            key={idx}
            x1={TUBE_X + TUBE_W + 3}
            y1={y}
            x2={TUBE_X + TUBE_W + 5.5}
            y2={y}
            stroke="var(--ui-text-muted)"
            strokeOpacity="0.45"
            strokeWidth="0.9"
            strokeLinecap="round"
          />
        ))}

        {/* Major calibration ticks & labels */}
        {majorTicks.map((tick) => {
          const active = tick.frac <= clamped + 0.005;
          return (
            <g key={tick.frac}>
              <line
                x1={TUBE_X + TUBE_W + 3}
                y1={tick.y}
                x2={TUBE_X + TUBE_W + 7.5}
                y2={tick.y}
                stroke={active ? liquidBottomColor : "var(--ui-text-muted)"}
                strokeOpacity={active ? 0.9 : 0.6}
                strokeWidth="1.15"
                strokeLinecap="round"
              />
              <text
                x={TUBE_X + TUBE_W + 10.5}
                y={tick.y + 3.2}
                fontSize="9.5"
                fontFamily="var(--ui-font-mono)"
                fill={active ? "var(--ui-text-secondary)" : "var(--ui-text-muted)"}
              >
                {tick.label}
              </text>
            </g>
          );
        })}
      </svg>

      <span className="w-full truncate text-center font-mono text-[10.5px] tabular-nums text-tx-secondary">
        {speedLabel}
      </span>
    </div>
  );
};
