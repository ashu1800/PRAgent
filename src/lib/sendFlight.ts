/**
 * Capture-and-fly composer-to-user-bubble transition (`send-flight.ts`).
 *
 * When the user submits a message, `captureSendFlightSource()` records where the typed
 * text was rendered. Once the optimistic user bubble mounts, `launchSendFlight()` lifts a
 * pixel-identical copy of that bubble from the input's text origin to the bubble's slot.
 *
 * Why the copy is full-size instead of a scaled ghost of the composer:
 * - The old version morphed the whole `[data-composer-box]` (toolbar included) into the
 *   bubble with a non-uniform `scale(sx, sy)`, which stretched the text and flashed a big
 *   tinted rectangle over the input.
 * - Here the flying card already has the bubble's exact width, height, typography and
 *   radius, so the hand-off at the end is pixel-identical: only a compositor-friendly
 *   `translate3d` moves, and the text never distorts or reflows.
 *
 * The launch waits two animation frames because the optimistic bubble often mounts in the
 * same React commit as ChatView's stick-to-bottom scroll correction; measuring the target
 * before that scroll settles would land the card at a stale position.
 *
 * Flight state lives at module scope (not in the effect closure) because React StrictMode
 * runs mount effects twice in development: the first pass schedules the launch and is
 * cleaned up before it starts, and the second pass must be able to pick the same capture
 * back up without a second copy of the card fighting for it.
 */

import { isMotionReduced } from "./motion";
import {
  computeSendFlightGeometry,
  FlightRect,
  SEND_FLIGHT_CROSSFADE_AT,
  SEND_FLIGHT_CROSSFADE_MS,
  SEND_FLIGHT_DURATION_MS,
  SEND_FLIGHT_FADE_IN_MS,
} from "./sendFlightGeometry";

interface FlightSourceSnapshot {
  rect: FlightRect;
  capturedAt: number;
}

interface ActiveFlight {
  target: HTMLElement;
  source: FlightSourceSnapshot;
  /** Created after the two warm-up frames; before that the launch can still be retried. */
  ghost: HTMLDivElement | null;
  frame1: number;
  frame2: number;
  fade: Animation | null;
  crossfadeTimer: number;
}

let pendingFlight: FlightSourceSnapshot | null = null;
let activeFlight: ActiveFlight | null = null;
let flightLockUntil = 0;

function rectOf(el: Element): FlightRect {
  const rect = el.getBoundingClientRect();
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
  };
}

function clearPendingFlightLock(untilMs = 0): void {
  flightLockUntil = Math.max(flightLockUntil, performance.now() + untilMs);
}

function cancelScheduledFrames(flight: ActiveFlight): void {
  if (flight.frame1) window.cancelAnimationFrame(flight.frame1);
  if (flight.frame2) window.cancelAnimationFrame(flight.frame2);
  flight.frame1 = 0;
  flight.frame2 = 0;
}

/** Ends the flight, leaving the real bubble visible right where the card disappeared. */
function finishFlight(flight: ActiveFlight, holdLock = true): void {
  if (flight.fade) flight.fade.cancel();
  flight.fade = null;
  window.clearTimeout(flight.crossfadeTimer);
  flight.ghost?.remove();
  flight.ghost = null;
  flight.target.style.removeProperty("opacity");
  flight.target.classList.remove("dsh-bubble-enter-grow");
  cancelScheduledFrames(flight);
  if (activeFlight === flight) activeFlight = null;
  if (holdLock) {
    // Hold the scroll-slide guard until the first frame after reveal, so the growth
    // animation cannot start mid-flight and fight the landing.
    clearPendingFlightLock(60);
  }
}

export function captureSendFlightSource(text: string): void {
  if (typeof document === "undefined" || isMotionReduced() || !text.trim()) {
    pendingFlight = null;
    return;
  }
  // A new send supersedes any card still in the air; snap it home instead of stacking.
  if (activeFlight) finishFlight(activeFlight, false);

  // Prefer the text area: the composer chrome (toolbar, attachments) is not part of the
  // message, so lifting it would put the card somewhere the user never typed.
  const input =
    document.querySelector<HTMLElement>("[data-composer-input]") ??
    document.querySelector<HTMLElement>('[data-composer-box="true"]');
  if (!input) {
    pendingFlight = null;
    return;
  }
  const rect = rectOf(input);
  if (rect.width <= 0 || rect.height <= 0) {
    pendingFlight = null;
    return;
  }
  pendingFlight = { rect, capturedAt: performance.now() };
  flightLockUntil = performance.now() + SEND_FLIGHT_DURATION_MS + 80;
}

export function isSendFlightLocked(): boolean {
  return performance.now() < flightLockUntil;
}

/**
 * Takes over the pending bubble's entrance.
 *
 * Call from a layout effect with the freshly mounted user bubble. The returned cleanup
 * hands the capture back if the launch has not started yet, which is what makes a
 * StrictMode double effect (or a re-render) retry instead of silently dropping the flight.
 * Once the card exists it owns the animation and cleans itself up on finish.
 *
 * When no flight is pending (feature off, reduced motion, expired capture) the bubble is
 * left untouched and gets the normal CSS entrance instead.
 */
export function launchSendFlight(targetEl: HTMLElement | null): (() => void) | void {
  if (!targetEl) return;
  if (activeFlight) {
    // Same bubble: an effect re-run while the card is already scheduled/airborne.
    if (activeFlight.target === targetEl) return;
    // A different bubble is flying; let this one use the plain entrance.
    targetEl.classList.add("dsh-bubble-enter-grow");
    return;
  }

  const source = pendingFlight;
  if (!source || isMotionReduced() || performance.now() - source.capturedAt > 1200) {
    targetEl.classList.add("dsh-bubble-enter-grow");
    return;
  }

  // Claim the capture: the card appears two frames later, once the list scroll has settled.
  pendingFlight = null;
  const flight: ActiveFlight = {
    target: targetEl,
    source,
    ghost: null,
    frame1: 0,
    frame2: 0,
    fade: null,
    crossfadeTimer: 0,
  };
  activeFlight = flight;

  // Hide the real bubble immediately so it cannot flash at the destination while we wait.
  targetEl.style.opacity = "0";

  flight.frame1 = window.requestAnimationFrame(() => {
    flight.frame1 = 0;
    flight.frame2 = window.requestAnimationFrame(() => {
      flight.frame2 = 0;
      if (activeFlight !== flight) return;
      if (!targetEl.isConnected) {
        finishFlight(flight);
        return;
      }
      const target = rectOf(targetEl);
      if (target.width <= 0 || target.height <= 0) {
        finishFlight(flight);
        return;
      }

      const computed = getComputedStyle(targetEl);
      const padLeft = Number.parseFloat(computed.paddingLeft) || 0;
      const padTop = Number.parseFloat(computed.paddingTop) || 0;
      const geometry = computeSendFlightGeometry(
        source.rect,
        target,
        { left: padLeft, top: padTop },
        { width: window.innerWidth, height: window.innerHeight }
      );

      const ghost = targetEl.cloneNode(true) as HTMLDivElement;
      ghost.removeAttribute("data-user-bubble");
      ghost.removeAttribute("id");
      ghost.setAttribute("aria-hidden", "true");
      ghost.setAttribute("data-send-flight-ghost", "true");
      ghost.classList.remove("dsh-bubble-enter-grow");
      ghost.style.position = "fixed";
      ghost.style.left = `${geometry.startLeft}px`;
      ghost.style.top = `${geometry.startTop}px`;
      ghost.style.width = `${target.width}px`;
      ghost.style.height = `${target.height}px`;
      ghost.style.maxWidth = "none";
      ghost.style.maxHeight = "none";
      ghost.style.margin = "0";
      ghost.style.flexShrink = "0";
      ghost.style.overflow = "hidden";
      ghost.style.transformOrigin = "top left";
      ghost.style.pointerEvents = "none";
      ghost.style.zIndex = "60";
      ghost.style.opacity = "0";
      ghost.style.willChange = "transform, opacity";
      ghost.style.contain = "layout paint style";
      ghost.style.backfaceVisibility = "hidden";
      document.body.appendChild(ghost);
      flight.ghost = ghost;

      // Drive the card from rAF instead of one WAAPI keyframe run: the transcript can still
      // grow (the reply starts streaming) or scroll while the card is airborne, and the
      // landing must follow the bubble wherever it ends up. Re-measuring each frame keeps
      // the hand-off pixel-exact; the card's text never reflows because only its transform
      // changes.
      const startedAt = performance.now();
      const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
      const frame = (now: number) => {
        if (activeFlight !== flight || !flight.ghost) return;
        // The entry can be replaced by its persisted version mid-flight; stop instead of
        // letting a disconnected element report a zero rect and yank the card to the corner.
        if (!targetEl.isConnected) {
          finishFlight(flight);
          return;
        }
        const raw = Math.min(1, (now - startedAt) / SEND_FLIGHT_DURATION_MS);
        const eased = easeOutCubic(raw);
        const live = rectOf(targetEl);
        const dx = live.left - geometry.startLeft;
        const dy = live.top - geometry.startTop;
        ghost.style.transform = `translate3d(${dx * eased}px, ${dy * eased}px, 0)`;
        ghost.style.opacity = String(
          Math.min(1, (now - startedAt) / Math.max(1, SEND_FLIGHT_FADE_IN_MS))
        );

        if (raw < 1) {
          flight.frame2 = window.requestAnimationFrame(frame);
          return;
        }
        flight.frame2 = 0;
        finishFlight(flight);
      };
      flight.frame2 = window.requestAnimationFrame(frame);

      // Start revealing the real bubble before the card lands: the card covers it exactly,
      // so the fade is invisible, but the bubble is already painted when the card leaves.
      flight.crossfadeTimer = window.setTimeout(() => {
        if (activeFlight !== flight) return;
        targetEl.style.opacity = "0";
        flight.fade = targetEl.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: SEND_FLIGHT_CROSSFADE_MS,
          easing: "ease-out",
          fill: "forwards",
        });
      }, Math.round(SEND_FLIGHT_DURATION_MS * SEND_FLIGHT_CROSSFADE_AT));
    });
  });

  return () => {
    // Airborne: let it land. Scheduled: hand the capture back so a re-run can retry.
    if (activeFlight !== flight || flight.ghost) return;
    cancelScheduledFrames(flight);
    activeFlight = null;
    pendingFlight = source;
    targetEl.style.removeProperty("opacity");
    targetEl.classList.remove("dsh-bubble-enter-grow");
  };
}
