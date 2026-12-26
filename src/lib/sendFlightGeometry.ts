import { durations } from "./motionTokens.ts";

/**
 * Pure geometry for the composer-to-bubble send flight.
 *
 * Kept free of DOM imports so the landing math can be unit-tested in Node and reused by
 * `sendFlight.ts` without pulling browser-only helpers into the test process.
 */

export interface FlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SendFlightGeometry {
  startLeft: number;
  startTop: number;
  /** Translation needed to land exactly on the target bubble. */
  dx: number;
  dy: number;
}

export interface SendFlightPoint {
  x: number;
  y: number;
}

/** Short enough to feel instant, long enough to read as a crisp bow launch + rebound. */
export const SEND_FLIGHT_DURATION_MS = durations.page;
/** Fast reveal right inside the damped cushion before final lock. */
export const SEND_FLIGHT_CROSSFADE_MS = 72;
/** The card is opaque almost immediately; the fade only softens its first frame. */
export const SEND_FLIGHT_FADE_IN_MS = durations.fast;
/** Reveal only after the card peaks past the target and rebounds into its slot. */
export const SEND_FLIGHT_CROSSFADE_AT = 0.78;

const FLIGHT_VIEWPORT_MARGIN_PX = 8;

export interface ArrowLaunchOrigin {
  startLeft: number;
  startTop: number;
  /** Horizontal center on the composer top rim where the bowstring pulls and releases. */
  anchorX: number;
  /** Top edge Y of the composer box. */
  anchorY: number;
}

export interface ArrowOffsetSample {
  /** Vertical offset relative to the live destination top edge (negative = overshot upward). */
  offsetY: number;
  /** Normalized progress along the vertical chord (`0` at start, `1` at target, `>1` past target). */
  progress: number;
  /** Bowstring deflection in px (positive = pulled downward, negative = snapped upward). */
  bowDeflection: number;
  /** `0..1` release flash intensity at the bowstring notch right on launch. */
  notchPulse: number;
}

/**
 * Computes the straight-up arrow launch origin from the composer's top edge,
 * horizontally aligned with the destination user bubble.
 */
export function computeArrowLaunchOrigin(
  composer: FlightRect,
  target: FlightRect,
  viewport: { width: number; height: number }
): ArrowLaunchOrigin {
  const maxLeft = Math.max(
    FLIGHT_VIEWPORT_MARGIN_PX,
    viewport.width - target.width - FLIGHT_VIEWPORT_MARGIN_PX
  );
  const maxTop = Math.max(
    FLIGHT_VIEWPORT_MARGIN_PX,
    viewport.height - target.height - FLIGHT_VIEWPORT_MARGIN_PX
  );
  const startLeft = Math.min(maxLeft, Math.max(FLIGHT_VIEWPORT_MARGIN_PX, target.left));
  const startTop = Math.min(maxTop, Math.max(FLIGHT_VIEWPORT_MARGIN_PX, composer.top - target.height * 0.25));
  return {
    startLeft,
    startTop,
    anchorX: startLeft + target.width / 2,
    anchorY: composer.top,
  };
}

/**
 * Samples an analytical underdamped bow-and-arrow spring curve at `raw` (`0..1`):
 * - `0.00..0.11`: taut smooth draw-back pulling slightly below the launch rim
 * - `0.11..1.00`: crisp high-velocity release that whips cleanly past the target,
 *   hits one sharp peak with zero flat plateau, rebounds with a tiny damped cushion,
 *   and locks onto exact rest (`0px`). Overshoot is bounded for both short and long hops.
 */
export function sampleArrowFlight(
  raw: number,
  distanceY: number
): ArrowOffsetSample {
  const t = Math.min(1, Math.max(0, raw));
  const drawRatio = 0.11;
  const drawBackPx = distanceY > 12 ? Math.min(9, Math.max(5, distanceY * 0.048)) : 0;

  if (distanceY <= 12) {
    const ease = 1 - Math.pow(1 - t, 3);
    return {
      offsetY: distanceY * (1 - ease),
      progress: ease,
      bowDeflection: 0,
      notchPulse: 0,
    };
  }

  if (t <= drawRatio) {
    const p = t / drawRatio;
    const pull = p * p * (3 - 2 * p);
    return {
      offsetY: distanceY + drawBackPx * pull,
      progress: 0,
      bowDeflection: drawBackPx * 1.35 * pull,
      notchPulse: p * 0.65,
    };
  }

  const u = (t - drawRatio) / (1 - drawRatio);
  const zeta = 0.57;
  const omega = 10.6;
  const sq = Math.sqrt(1 - zeta * zeta);
  const wd = omega * sq;
  const env = Math.exp(-zeta * omega * u);
  const envEnd = Math.exp(-zeta * omega);
  const resp = 1 - env * (Math.cos(wd * u) + (zeta / sq) * Math.sin(wd * u));
  const respEnd = 1 - envEnd * (Math.cos(wd) + (zeta / sq) * Math.sin(wd));
  const rawNorm = resp / respEnd;

  // Use a smooth C1 blend when clamping overshoot so crossing the target line never kinks velocity.
  const naturalPeak = Math.exp((-Math.PI * zeta) / sq);
  const startOffset = distanceY + drawBackPx;
  const desiredOvershoot = Math.min(24, Math.max(10, distanceY * 0.095));
  const maxAllowed = desiredOvershoot / Math.max(1, startOffset);
  let shaped = rawNorm;
  if (naturalPeak * startOffset > desiredOvershoot && maxAllowed > 0) {
    const excess = rawNorm - 1;
    // Softly compress positive overshoot with tanh so derivative at rawNorm = 1 stays continuous (1.0).
    shaped = excess > 0 ? 1 + maxAllowed * Math.tanh(excess / maxAllowed) : rawNorm;
  }

  const offsetY = startOffset * (1 - shaped);
  const bowDeflection = drawBackPx * 1.35 * Math.exp(-5.6 * u) * Math.cos(u * Math.PI * 5.2);
  // Start notchPulse continuously from 0.65 (matching draw phase end), flare quickly to 1, then fade.
  const notchPulse =
    u < 0.04 ? 0.65 + (u / 0.04) * 0.35 : u < 0.24 ? 1 - (u - 0.04) / 0.2 : 0;

  return {
    offsetY,
    progress: Math.min(1, shaped),
    bowDeflection,
    notchPulse,
  };
}

/**
 * Computes where the flying card starts and how far it must travel.
 *
 * The card is already target-sized, so only its top-left moves. It starts with its text
 * (its content box, past the bubble's own padding) on the first line of the typed text,
 * which makes the hand-off from input to card look like the text lifting out. The start
 * position is clamped into the viewport so a tall folded message cannot start off-screen.
 */
export function computeSendFlightGeometry(
  source: FlightRect,
  target: FlightRect,
  targetPadding: { left: number; top: number },
  viewport: { width: number; height: number }
): SendFlightGeometry {
  const maxLeft = Math.max(
    FLIGHT_VIEWPORT_MARGIN_PX,
    viewport.width - target.width - FLIGHT_VIEWPORT_MARGIN_PX
  );
  const maxTop = Math.max(
    FLIGHT_VIEWPORT_MARGIN_PX,
    viewport.height - target.height - FLIGHT_VIEWPORT_MARGIN_PX
  );
  const startLeft = Math.min(
    maxLeft,
    Math.max(FLIGHT_VIEWPORT_MARGIN_PX, source.left - targetPadding.left)
  );
  const startTop = Math.min(
    maxTop,
    Math.max(FLIGHT_VIEWPORT_MARGIN_PX, source.top - targetPadding.top)
  );
  return {
    startLeft,
    startTop,
    dx: target.left - startLeft,
    dy: target.top - startTop,
  };
}

/** Height of the upward bow for the guide ribbon, bounded for short and long hops. */
export function computeSendFlightArch(dx: number, dy: number): number {
  const distance = Math.hypot(dx, dy);
  if (distance < 1) return 0;
  return Math.min(84, Math.max(0, distance * 0.18));
}

/** Quadratic control point that lifts the card off the input and bows it toward the chat center. */
export function computeSendFlightControlPoint(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  arch: number
): SendFlightPoint {
  const dx = endX - startX;
  return {
    x: startX + dx * 0.44 - Math.sign(dx || 1) * arch * 0.35,
    y: startY + (endY - startY) * 0.5 - arch,
  };
}

/** Point on the flight's quadratic Bezier at normalized progress `t`. */
export function sendFlightCurvePoint(
  startX: number,
  startY: number,
  control: SendFlightPoint,
  endX: number,
  endY: number,
  t: number
): SendFlightPoint {
  const inv = 1 - t;
  return {
    x: inv * inv * startX + 2 * inv * t * control.x + t * t * endX,
    y: inv * inv * startY + 2 * inv * t * control.y + t * t * endY,
  };
}
