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

/** Short enough to feel instant, long enough to read as a deliberate glide. */
export const SEND_FLIGHT_DURATION_MS = durations.page;
/** How long the destination bubble takes to fade in under the flying card. */
export const SEND_FLIGHT_CROSSFADE_MS = 170;
/** The card is opaque almost immediately; the fade only softens its first frame. */
export const SEND_FLIGHT_FADE_IN_MS = durations.fast;
/** Where the copy stops following the pointer and starts settling into the slot. */
export const SEND_FLIGHT_CROSSFADE_AT = 0.4;

const FLIGHT_VIEWPORT_MARGIN_PX = 8;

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
