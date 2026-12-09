import React, { useId } from "react";

export interface BrandLogoProps {
  /**
   * - `badge`: Rounded dark squircle app badge matching the desktop icon.
   * - `glyph`: Borderless monogram mark adapting `P`/`R` to `currentColor` and `R` leg to accent blue.
   */
  variant?: "badge" | "glyph";
  size?: number;
  className?: string;
}

const P_PATH =
  "M 232 268 L 344 268 A 142 142 0 0 1 344 552 L 318 552 L 318 756 L 232 756 Z " +
  "M 318 354 L 344 354 A 56 56 0 0 1 344 466 L 318 466 Z";

const R_BODY_PATH =
  "M 429.98 268 L 626 268 A 142 142 0 0 1 626 552 L 492 552 L 492 756 L 406 756 L 406 563.99 A 166 166 0 0 0 429.98 268 Z " +
  "M 576 354 L 626 354 A 56 56 0 0 1 626 466 L 576 466 Z";

const R_LEG_PATH = "M 562 563.17 A 166 166 0 0 0 668 570.60 L 782 756 L 676 756 Z";

export const BrandLogo: React.FC<BrandLogoProps> = ({
  variant = "badge",
  size = 24,
  className = "",
}) => {
  const uid = useId().replace(/:/g, "");
  const bgId = `pragent-bg-${uid}`;
  const blueId = `pragent-blue-${uid}`;

  if (variant === "glyph") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="192 228 632 568"
        fill="none"
        className={`shrink-0 ${className}`}
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={blueId} x1="562" y1="550" x2="782" y2="756" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#d97757" style={{ stopColor: "var(--ui-logo-leg-start)" }} />
            <stop offset="100%" stopColor="#c46343" style={{ stopColor: "var(--ui-logo-leg-end)" }} />
          </linearGradient>
        </defs>
        <path fillRule="evenodd" clipRule="evenodd" d={P_PATH} fill="currentColor" />
        <path fillRule="evenodd" clipRule="evenodd" d={R_BODY_PATH} fill="currentColor" />
        <path d={R_LEG_PATH} fill={`url(#${blueId})`} />
      </svg>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 1024 1024"
      fill="none"
      className={`shrink-0 ${className}`}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={bgId} x1="160" y1="64" x2="864" y2="960" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#231d1a" style={{ stopColor: "var(--ui-logo-badge-bg-start)" }} />
          <stop offset="100%" stopColor="#161210" style={{ stopColor: "var(--ui-logo-badge-bg-end)" }} />
        </linearGradient>
        <linearGradient id={blueId} x1="562" y1="550" x2="782" y2="756" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#d97757" style={{ stopColor: "var(--ui-logo-leg-start)" }} />
          <stop offset="100%" stopColor="#c46343" style={{ stopColor: "var(--ui-logo-leg-end)" }} />
        </linearGradient>
      </defs>
      <rect
        x="48"
        y="48"
        width="928"
        height="928"
        rx="212"
        fill={`url(#${bgId})`}
        stroke="#3d312b"
        style={{ stroke: "var(--ui-logo-badge-border)" }}
        strokeWidth="12"
      />
      <path fillRule="evenodd" clipRule="evenodd" d={P_PATH} fill="#F1F5F9" />
      <path fillRule="evenodd" clipRule="evenodd" d={R_BODY_PATH} fill="#F1F5F9" />
      <path d={R_LEG_PATH} fill={`url(#${blueId})`} />
    </svg>
  );
};
