import { memo } from "react";

// 光点跟随圆钮移动，避开底部的档位文字。
export const EffortThumbSparks = memo(function EffortThumbSparks() {
  return (
    <svg viewBox="-15 -15 30 30" className="pragent-effort-thumb-sparks absolute inset-0 size-full overflow-visible" aria-hidden="true">
      {[-156, -132, -105, -81, -52, -30, -5, 23, 48, 138, 161, 181].map((angle, i) => (
        <g key={angle} transform={`rotate(${angle})`}>
          <circle
            className="pragent-effort-particle"
            cx="20"
            r={i % 3 === 1 ? 1.8 : 1.25}
            fill={i % 2 ? "var(--effort-max-start)" : "var(--effort-max-end)"}
            style={{ animationDelay: `${-i * 0.37}s`, animationDuration: `${1.2 + (i % 4) * 0.18}s` }}
          />
        </g>
      ))}
    </svg>
  );
});

/**
 * Palette-specific decoration for the reasoning-effort slider.
 *
 * All motifs share the same 296×28 viewBox so they sit inside the animated fill
 * and are clipped by it as the thumb travels. Colors come from `currentColor`
 * (set per palette in global.css) and the fill gradient follows `--ui-accent`.
 */
export const EffortSliderMotif = memo(function EffortSliderMotif({
  isMax,
}: {
  isMax: boolean;
}) {
  const sparkle = (x: number, y: number, s: number, delay: string, dur: string) => (
    <g transform={`translate(${x} ${y})`} key={`spark-${x}-${y}`}>
      <path
        d={`M 0 ${-s} Q 0 0 ${s} 0 Q 0 0 0 ${s} Q 0 0 ${-s} 0 Q 0 0 0 ${-s} Z`}
        fill="currentColor"
        className="pragent-sparkle-pop"
        style={{ animationDelay: delay, animationDuration: dur }}
      />
    </g>
  );

  return (
    <svg viewBox="0 0 296 28" preserveAspectRatio="none" className="h-full w-full max-w-none" aria-hidden="true">
      {/* Claude — warm embers and soft hand-drawn sparks. */}
      <g className="pragent-effort-motif pragent-effort-motif-claude">
        {Array.from({ length: 14 }, (_, i) => {
          const x = 10 + ((i * 43) % 276);
          const y = 6 + ((i * 11) % 18);
          const r = i % 4 === 0 ? 1.5 : i % 3 === 0 ? 1.05 : 0.65;
          return (
            <circle
              key={`ember-${i}`}
              cx={x}
              cy={y}
              r={r}
              fill="currentColor"
              opacity={i % 3 === 0 ? 0.85 : 0.45}
              className="pragent-effort-ember"
              style={{ animationDelay: `${(i % 5) * 0.4}s`, animationDuration: `${2.6 + (i % 4) * 0.5}s` }}
            />
          );
        })}
        <path
          d="M22 20 C 28 16, 25 11, 31 8"
          stroke="currentColor"
          strokeWidth="0.8"
          strokeLinecap="round"
          fill="none"
          opacity="0.45"
        />
        <path
          d="M246 19 C 252 15, 249 10, 255 7"
          stroke="currentColor"
          strokeWidth="0.8"
          strokeLinecap="round"
          fill="none"
          opacity="0.4"
        />
        {sparkle(62, 9, 3.6, "0.3s", "2.4s")}
        {sparkle(196, 8, 4.2, "1.1s", "2.8s")}
      </g>

      {/* Harness — crisp blue signal points and short technical traces. */}
      <g className="pragent-effort-motif pragent-effort-motif-harness">
        {[12, 29, 52, 69, 91, 113, 137, 158, 181, 203, 227, 248, 272, 287].map((x, i) => {
          const y = [8, 17, 12, 21, 6, 15, 22, 9, 19, 7, 14, 22, 10, 17][i];
          return (
            <circle
              key={`signal-${x}`}
              cx={x}
              cy={y}
              r={i % 5 === 0 ? 1.15 : 0.6}
              fill="currentColor"
              opacity={i % 3 === 0 ? 0.62 : 0.3}
              className="pragent-effort-dust"
              style={{ animationDelay: `${(i % 7) * 0.32}s`, animationDuration: `${2.8 + (i % 4) * 0.4}s` }}
            />
          );
        })}
        {[42, 112, 182, 252].map((x, i) => (
          <path
            key={`trace-${x}`}
            d={`M${x} ${6 + (i % 2) * 10}h10`}
            stroke="currentColor"
            strokeWidth="0.65"
            strokeLinecap="round"
            opacity="0.32"
          />
        ))}
        {sparkle(146, 8, 3.2, "0.4s", "2.3s")}
      </g>

      {/* DeepSeek — layered currents and rising bubbles. */}
      <g className="pragent-effort-motif pragent-effort-motif-deepseek">
        <path
          d="M0 23 Q 12 17 24 23 T 48 23 T 72 23 T 96 23 T 120 23 T 144 23 T 168 23 T 192 23 T 216 23 T 240 23 T 264 23 T 288 23"
          stroke="currentColor"
          strokeWidth="1"
          fill="none"
          opacity="0.28"
        />
        <path
          d="M0 26 Q 14 21 28 26 T 56 26 T 84 26 T 112 26 T 140 26 T 168 26 T 196 26 T 224 26 T 252 26 T 280 26"
          stroke="currentColor"
          strokeWidth="0.8"
          fill="none"
          opacity="0.18"
        />
        {Array.from({ length: 9 }, (_, i) => {
          const x = 18 + ((i * 31) % 264);
          const y = 6 + ((i * 7) % 14);
          const r = i % 3 === 0 ? 2.1 : 1.4;
          return (
            <circle
              key={`bubble-${i}`}
              cx={x}
              cy={y}
              r={r}
              fill="none"
              stroke="currentColor"
              strokeWidth="0.7"
              opacity={i % 2 === 0 ? 0.55 : 0.32}
              className="pragent-effort-bubble"
              style={{ animationDelay: `${(i % 4) * 0.6}s`, animationDuration: `${3 + (i % 3) * 0.7}s` }}
            />
          );
        })}
        {sparkle(78, 8, 3.2, "0.5s", "2.6s")}
      </g>

      {/* Aurora — airy soft bokeh dots and delicate shimmer lines. */}
      <g className="pragent-effort-motif pragent-effort-motif-aurora">
        {Array.from({ length: 30 }, (_, i) => {
          const x = 5 + ((i * 53) % 284);
          const y = 3 + ((i * 17) % 23);
          return (
            <circle
              key={`dust-${i}`}
              cx={x}
              cy={y}
              r={i % 6 === 0 ? 1.15 : 0.55}
              fill="currentColor"
              opacity={i % 4 === 0 ? 0.7 : 0.3}
              className="pragent-effort-dust"
              style={{ animationDelay: `${(i % 6) * 0.35}s`, animationDuration: `${2.8 + (i % 4) * 0.6}s` }}
            />
          );
        })}
        {[34, 94, 154, 214, 274].map((x, i) => (
          <g key={`fiber-${x}`} transform={`translate(${x} ${7 + (i % 2) * 11}) rotate(${-22 + i * 7})`}>
            <path d="M0 0 H 13" stroke="currentColor" strokeWidth="0.6" strokeLinecap="round" opacity="0.32" />
          </g>
        ))}
        {sparkle(124, 9, 3.4, "0.8s", "2.9s")}
        {sparkle(252, 12, 2.8, "0.2s", "2.3s")}
      </g>

      {/* Forest — grass silhouettes at the floor and drifting leaves above. */}
      <g className="pragent-effort-motif pragent-effort-motif-forest">
        {Array.from({ length: 18 }, (_, i) => {
          const x = 6 + ((i * 17) % 282);
          const height = 10 + ((i * 7) % 13);
          const lean = i % 2 === 0 ? 3.5 : -3.5;
          return (
            <path
              key={`blade-${i}`}
              d={`M${x} 28 C ${x + lean} 21, ${x + lean * 0.4} 17, ${x + lean * 1.6} ${28 - height}`}
              stroke="currentColor"
              strokeWidth={i % 4 === 0 ? 1.15 : 0.8}
              strokeLinecap="round"
              fill="none"
              opacity={i % 3 === 0 ? 0.7 : 0.38}
              className="pragent-effort-sway"
              style={{
                animationDelay: `${(i % 6) * 0.35}s`,
                animationDuration: `${3 + (i % 4) * 0.5}s`,
              }}
            />
          );
        })}
        {Array.from({ length: 9 }, (_, i) => {
          const x = 20 + ((i * 33) % 258);
          const y = 5 + ((i * 9) % 13);
          const rotate = -38 + (i % 5) * 19;
          const scale = 0.7 + (i % 3) * 0.24;
          return (
            <g key={`leaf-${i}`} transform={`translate(${x} ${y}) rotate(${rotate}) scale(${scale})`}>
              <path
                d="M0 0 C 3.4 -3.6 8.2 -3.2 10.6 0 C 8.2 3.2 3.4 3.6 0 0 Z"
                fill="currentColor"
                opacity={i % 2 === 0 ? 0.62 : 0.36}
                className="pragent-effort-float"
                style={{
                  animationDelay: `${(i % 5) * 0.5}s`,
                  animationDuration: `${3.4 + (i % 3) * 0.6}s`,
                }}
              />
            </g>
          );
        })}
        {sparkle(146, 7, 3, "0.7s", "2.7s")}
      </g>

      {/* Dusk — the original cosmos, now tinted by the palette accent. */}
      <g className="pragent-effort-motif pragent-effort-motif-dusk">
        <path
          d="M224 5 a 6.5 6.5 0 1 0 8.5 8.5 a 7.5 7.5 0 1 1 -8.5 -8.5 Z"
          fill="currentColor"
          opacity="0.42"
          className="pragent-effort-float"
          style={{ animationDuration: "5s" }}
        />
        {Array.from({ length: 16 }, (_, i) => {
          const x = 14 + ((i * 37) % 268);
          const y = 5 + ((i * 13) % 18);
          return (
            <circle
              key={`star-${i}`}
              cx={x}
              cy={y}
              r={i % 5 === 0 ? 1.35 : 0.8}
              fill="currentColor"
              opacity={i % 3 === 0 ? 0.9 : 0.5}
              className="pragent-star-twinkle"
              style={{
                animationDelay: `${(i % 6) * 0.3}s`,
                animationDuration: `${2.1 + (i % 4) * 0.3}s`,
              }}
            />
          );
        })}
        {sparkle(40, 8, 3.8, "0.2s", "2.2s")}
        {sparkle(104, 13, 3.2, "1s", "2.5s")}
        {sparkle(188, 7, 4.4, "0.6s", "2.8s")}
      </g>

      {/* Rose — drifting petals and a few bright glints. */}
      <g className="pragent-effort-motif pragent-effort-motif-rose">
        {Array.from({ length: 11 }, (_, i) => {
          const x = 16 + ((i * 41) % 266);
          const y = 4 + ((i * 12) % 17);
          const rotate = -45 + (i % 6) * 17;
          return (
            <g key={`petal-${i}`} transform={`translate(${x} ${y}) rotate(${rotate})`}>
              <path
                d="M0 0 C 3.2 -5.4 8.6 -4.4 7.2 0.8 C 6.2 4.8 1.4 5.4 0 0 Z"
                fill="currentColor"
                opacity={i % 3 === 0 ? 0.62 : 0.38}
                className="pragent-effort-float"
                style={{
                  animationDelay: `${(i % 5) * 0.45}s`,
                  animationDuration: `${3.2 + (i % 3) * 0.5}s`,
                }}
              />
            </g>
          );
        })}
        {[58, 138, 218].map((x, i) => (
          <g key={`rose-flower-${x}`} transform={`translate(${x} ${7 + (i % 2) * 12})`}>
            {[0, 72, 144, 216, 288].map((angle) => (
              <ellipse
                key={angle}
                cx="0"
                cy="-3.2"
                rx="1.5"
                ry="2.6"
                fill="currentColor"
                opacity="0.33"
                transform={`rotate(${angle})`}
              />
            ))}
            <circle r="1" fill="currentColor" opacity="0.7" />
          </g>
        ))}
        {sparkle(92, 6, 3.1, "0.4s", "2.4s")}
      </g>

      {isMax && (
        <g className="pragent-effort-max-sparkles" fill="currentColor">
          {sparkle(32, 18, 4.8, "-0.7s", "1.9s")}
          {sparkle(81, 8, 5.2, "-1.6s", "2.1s")}
          {sparkle(139, 19, 4.5, "-0.4s", "1.8s")}
          {sparkle(181, 9, 5, "-1.2s", "2.3s")}
          {sparkle(213, 18, 4.4, "-0.3s", "1.7s")}
          {sparkle(263, 9, 5.6, "-0.9s", "2s")}
          {Array.from({ length: 18 }, (_, i) => (
            <circle
              key={i}
              className="pragent-effort-particle"
              cx={10 + ((i * 47) % 264)}
              cy={5 + ((i * 7) % 19)}
              r={i % 3 === 0 ? 1.65 : 1.1}
              style={{ animationDelay: `${-i * 0.49}s`, animationDuration: `${1.6 + (i % 5) * 0.21}s` }}
            />
          ))}
        </g>
      )}
    </svg>
  );
});
