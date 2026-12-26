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
 * The card glides along a swept quadratic Bezier while a transient SVG guide ribbon
 * (gradient core + soft glow) draws ahead and retracts behind it, a diagonal sheen picks
 * up the accent color across the card, and landing blooms a one-shot outline ring before
 * the bubble's subtle settle. Every companion layer is removed with the ghost.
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
  computeArrowLaunchOrigin,
  FlightRect,
  sampleArrowFlight,
  SEND_FLIGHT_CROSSFADE_AT,
  SEND_FLIGHT_CROSSFADE_MS,
  SEND_FLIGHT_DURATION_MS,
  SEND_FLIGHT_FADE_IN_MS,
} from "./sendFlightGeometry";

interface FlightSourceSnapshot {
  rect: FlightRect;
  composerRect: FlightRect;
  capturedAt: number;
}

interface FlightRibbon {
  svg: SVGSVGElement;
  glow: SVGPathElement;
  main: SVGPathElement;
  gradient: SVGLinearGradientElement;
  bowstring: SVGPathElement;
  bowGradient: SVGLinearGradientElement;
  notch: SVGCircleElement;
}

interface ActiveFlight {
  target: HTMLElement;
  /** Created after the two warm-up frames; before that the launch can still be retried. */
  ghost: HTMLDivElement | null;
  ribbon: FlightRibbon | null;
  /** 预备帧和飞行帧串行执行，取消时只需撤销下一帧。 */
  frame: number;
  fade: Animation | null;
  crossfadeStarted: boolean;
}

let pendingFlight: FlightSourceSnapshot | null = null;
let activeFlight: ActiveFlight | null = null;
let flightLockUntil = 0;
let ribbonSequence = 0;
let cancelLanding: (() => void) | undefined;

const SVG_NS = "http://www.w3.org/2000/svg";
const LANDING_RING_MS = SEND_FLIGHT_DURATION_MS;

function appendSheen(ghost: HTMLDivElement, aurora: boolean): void {
  const sheen = document.createElement("span");
  sheen.setAttribute("aria-hidden", "true");
  sheen.setAttribute("data-send-flight-sheen", "true");
  sheen.style.cssText = "position:absolute;inset:0;border-radius:inherit;pointer-events:none;";
  // 极光由飞行卡片统一裁切，避免倾斜扫光再合成一层相同的圆角。
  if (!aurora) sheen.style.overflow = "hidden";
  const band = document.createElement("span");
  band.style.cssText =
    "position:absolute;top:-30%;bottom:-30%;left:0;width:34%;background:linear-gradient(105deg, transparent, color-mix(in srgb, var(--ui-accent) 18%, rgba(255, 255, 255, 0.9)) 46%, transparent);opacity:0;transform:translateX(-180%) skewX(-18deg);";
  sheen.appendChild(band);
  ghost.appendChild(sheen);
  band.animate(
    [
      { transform: "translateX(-180%) skewX(-18deg)", opacity: 0 },
      { transform: "translateX(-60%) skewX(-18deg)", opacity: 0.55, offset: 0.22 },
      { transform: "translateX(180%) skewX(-18deg)", opacity: 0.55, offset: 0.62 },
      { transform: "translateX(360%) skewX(-18deg)", opacity: 0 },
    ],
    { duration: 280, delay: 36, easing: "cubic-bezier(0.22, 0.61, 0.36, 1)", fill: "none" }
  );
}

function createRibbon(startX: number, startY: number, aurora: boolean): FlightRibbon {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("data-send-flight-ribbon", "true");
  svg.style.cssText =
    "position:fixed;inset:0;width:100vw;height:100vh;overflow:visible;pointer-events:none;z-index:44;color:var(--ui-accent);opacity:0;";

  const defs = document.createElementNS(SVG_NS, "defs");
  const gradient = document.createElementNS(SVG_NS, "linearGradient");
  const gradientId = `pragent-send-ribbon-${++ribbonSequence}`;
  gradient.setAttribute("id", gradientId);
  gradient.setAttribute("gradientUnits", "userSpaceOnUse");
  gradient.setAttribute("x1", String(startX));
  gradient.setAttribute("y1", String(startY));
  (
    [
      ["0", "0.08"],
      ["0.5", "0.86"],
      ["1", "0.12"],
    ] as const
  ).forEach(([offset, opacity]) => {
    const stop = document.createElementNS(SVG_NS, "stop");
    stop.setAttribute("offset", offset);
    stop.setAttribute("stop-color", aurora ? "white" : "currentColor");
    stop.setAttribute("stop-opacity", opacity);
    gradient.appendChild(stop);
  });
  defs.appendChild(gradient);
  svg.appendChild(defs);

  const makePath = (stroke: string, width: string, opacity: string) => {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", stroke);
    path.setAttribute("stroke-width", width);
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-opacity", opacity);
    path.setAttribute("pathLength", "1");
    return path;
  };
  const glow = makePath("currentColor", "8", "0.16");
  const paint = `url(#${gradientId})`;
  const main = makePath(aurora ? "currentColor" : paint, "1.6", "1");
  if (aurora) {
    // 极光用原渐变控制实色细线的透明度，避免 WebView2 首次栅格化渐变曲线时卡顿。
    const mask = document.createElementNS(SVG_NS, "mask");
    mask.id = `${gradientId}-mask`;
    mask.setAttribute("maskUnits", "userSpaceOnUse");
    mask.setAttribute("mask-type", "alpha");
    const rect = document.createElementNS(SVG_NS, "rect");
    rect.setAttribute("width", "100%");
    rect.setAttribute("height", "100%");
    rect.setAttribute("fill", paint);
    mask.appendChild(rect);
    defs.appendChild(mask);
    main.setAttribute("mask", `url(#${mask.id})`);
  }
  const bowGradient = document.createElementNS(SVG_NS, "linearGradient");
  const bowGradId = `${gradientId}-bow`;
  bowGradient.setAttribute("id", bowGradId);
  bowGradient.setAttribute("gradientUnits", "userSpaceOnUse");
  bowGradient.setAttribute("x1", String(startX - 48));
  bowGradient.setAttribute("y1", String(startY));
  bowGradient.setAttribute("x2", String(startX + 48));
  bowGradient.setAttribute("y2", String(startY));
  (
    [
      ["0", "0"],
      ["0.28", "0.75"],
      ["0.5", "1"],
      ["0.72", "0.75"],
      ["1", "0"],
    ] as const
  ).forEach(([offset, opacity]) => {
    const stop = document.createElementNS(SVG_NS, "stop");
    stop.setAttribute("offset", offset);
    stop.setAttribute("stop-color", "currentColor");
    stop.setAttribute("stop-opacity", opacity);
    bowGradient.appendChild(stop);
  });
  defs.appendChild(bowGradient);

  const bowstring = document.createElementNS(SVG_NS, "path");
  bowstring.setAttribute("fill", "none");
  bowstring.setAttribute("stroke", `url(#${bowGradId})`);
  bowstring.setAttribute("stroke-width", "1.75");
  bowstring.setAttribute("stroke-linecap", "round");
  bowstring.setAttribute("stroke-opacity", "0.9");

  const notch = document.createElementNS(SVG_NS, "circle");
  notch.setAttribute("cx", String(startX));
  notch.setAttribute("cy", String(startY));
  notch.setAttribute("r", "0");
  notch.setAttribute("fill", "currentColor");
  notch.setAttribute("opacity", "0");

  svg.appendChild(glow);
  svg.appendChild(main);
  svg.appendChild(bowstring);
  svg.appendChild(notch);
  document.body.appendChild(svg);
  return { svg, glow, main, gradient, bowstring, bowGradient, notch };
}

function updateRibbon(
  ribbon: FlightRibbon,
  anchorX: number,
  anchorY: number,
  bowHalfSpan: number,
  bowDeflection: number,
  notchPulse: number,
  tipX: number,
  tipY: number,
  head: number,
  tail: number,
  opacity: number,
  bowOpacity: number
): void {
  const controlX = (anchorX + tipX) / 2;
  const controlY = (anchorY + tipY) / 2;
  const d = `M ${anchorX} ${anchorY} Q ${controlX} ${controlY} ${tipX} ${tipY}`;
  ribbon.gradient.setAttribute("x1", String(anchorX));
  ribbon.gradient.setAttribute("y1", String(anchorY));
  ribbon.gradient.setAttribute("x2", String(tipX));
  ribbon.gradient.setAttribute("y2", String(tipY));
  const length = Math.max(0, head - tail);
  const dash = `${length.toFixed(4)} 2`;
  const offset = (-tail).toFixed(4);
  const visible = length > 0.002;
  for (const path of [ribbon.glow, ribbon.main]) {
    path.setAttribute("d", d);
    path.setAttribute("stroke-dasharray", dash);
    path.setAttribute("stroke-dashoffset", offset);
    path.style.opacity = visible ? "1" : "0";
  }
  const bowLeft = anchorX - bowHalfSpan;
  const bowRight = anchorX + bowHalfSpan;
  ribbon.bowGradient.setAttribute("x1", String(bowLeft));
  ribbon.bowGradient.setAttribute("y1", String(anchorY));
  ribbon.bowGradient.setAttribute("x2", String(bowRight));
  ribbon.bowGradient.setAttribute("y2", String(anchorY));
  ribbon.bowstring.setAttribute(
    "d",
    `M ${bowLeft} ${anchorY} Q ${anchorX} ${anchorY + bowDeflection} ${bowRight} ${anchorY}`
  );
  ribbon.bowstring.setAttribute("stroke-opacity", bowOpacity.toFixed(3));
  ribbon.notch.setAttribute("cx", String(anchorX));
  ribbon.notch.setAttribute("cy", String(anchorY + bowDeflection));
  ribbon.notch.setAttribute("r", (notchPulse * 3.2).toFixed(2));
  ribbon.notch.setAttribute("opacity", (notchPulse * 0.72).toFixed(3));
  ribbon.svg.style.opacity = opacity.toFixed(3);
}

function spawnLandingEffects(targetEl: HTMLElement, rect: FlightRect): void {
  if (isMotionReduced()) return;
  const ring = document.createElement("div");
  ring.setAttribute("aria-hidden", "true");
  ring.setAttribute("data-send-flight-ring", "true");
  ring.style.cssText = `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;box-sizing:border-box;border-radius:var(--ui-radius-user-bubble);border:1.5px solid var(--ui-accent);pointer-events:none;z-index:46;opacity:0;will-change:transform,opacity;`;
  document.body.appendChild(ring);
  const duration = Math.min(280, LANDING_RING_MS);
  const ringAnimation = ring.animate(
    [
      { opacity: 0, transform: "scale(0.992)" },
      { opacity: 0.48, transform: "scale(1.004)", offset: 0.18 },
      { opacity: 0, transform: "scale(1.02)" },
    ],
    { duration, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
  );
  // Track target bubble scroll position so the ring never detaches if the user scrolls mid-bloom.
  let trackRaf = 0;
  const syncPos = () => {
    if (!targetEl.isConnected) return;
    const live = targetEl.getBoundingClientRect();
    ring.style.left = `${live.left}px`;
    ring.style.top = `${live.top}px`;
    if (ringAnimation.playState === "running") trackRaf = window.requestAnimationFrame(syncPos);
  };
  trackRaf = window.requestAnimationFrame(syncPos);
  // The damped arrow spring already cushions into place; keep the target bubble flat on hand-off.
  const removeRing = () => {
    window.clearTimeout(timer);
    window.cancelAnimationFrame(trackRaf);
    ringAnimation.onfinish = null;
    ringAnimation.oncancel = null;
    ringAnimation.cancel();
    ring.remove();
    if (cancelLanding === removeRing) cancelLanding = undefined;
  };
  const timer = window.setTimeout(removeRing, LANDING_RING_MS + 80);
  ringAnimation.onfinish = removeRing;
  ringAnimation.oncancel = removeRing;
  cancelLanding = removeRing;
}

/** Ends the flight, leaving the real bubble visible right where the card disappeared. */
function finishFlight(flight: ActiveFlight, holdLock = true): void {
  if (flight.fade) flight.fade.cancel();
  flight.fade = null;
  flight.ribbon?.svg.remove();
  flight.ribbon = null;
  flight.ghost?.remove();
  flight.ghost = null;
  flight.target.style.removeProperty("opacity");
  flight.target.classList.remove("dsh-bubble-enter-grow");
  window.cancelAnimationFrame(flight.frame);
  if (activeFlight === flight) activeFlight = null;
  if (holdLock) {
    // Hold the scroll-slide guard until the first frame after reveal, so the growth
    // animation cannot start mid-flight and fight the landing.
    flightLockUntil = Math.max(flightLockUntil, performance.now() + 60);
  }
}

/** 减弱动效、隐藏窗口和连续发送时，立即交回真实气泡。 */
export function cancelSendFlight(): void {
  pendingFlight = null;
  if (activeFlight) finishFlight(activeFlight, false);
  cancelLanding?.();
  flightLockUntil = 0;
}

export function captureSendFlightSource(text: string): void {
  cancelSendFlight();
  if (typeof document === "undefined" || document.hidden || isMotionReduced() || !text.trim()) return;

  // Prefer the text area for validity checks while recording the composer box top rim
  // so the arrow launches straight up from directly beneath the destination bubble.
  const input =
    document.querySelector<HTMLElement>("[data-composer-input]") ??
    document.querySelector<HTMLElement>('[data-composer-box="true"]');
  const composerBox = document.querySelector<HTMLElement>('[data-composer-box="true"]') ?? input;
  if (!input || !composerBox) {
    pendingFlight = null;
    return;
  }
  const rect = input.getBoundingClientRect();
  const composerRect = composerBox.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || composerRect.width <= 0 || composerRect.height <= 0) {
    pendingFlight = null;
    return;
  }
  pendingFlight = { rect, composerRect, capturedAt: performance.now() };
  flightLockUntil = performance.now() + SEND_FLIGHT_DURATION_MS + 80;
}

export function isSendFlightLocked(): boolean {
  return Boolean(activeFlight) || performance.now() < flightLockUntil;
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
    ghost: null,
    ribbon: null,
    frame: 0,
    fade: null,
    crossfadeStarted: false,
  };
  activeFlight = flight;

  // Hide the real bubble immediately so it cannot flash at the destination while we wait.
  targetEl.style.opacity = "0";

  flight.frame = window.requestAnimationFrame(() => {
    flight.frame = window.requestAnimationFrame(() => {
      if (activeFlight !== flight) return;
      if (!targetEl.isConnected) {
        finishFlight(flight);
        return;
      }
      const target = targetEl.getBoundingClientRect();
      if (target.width <= 0 || target.height <= 0) {
        finishFlight(flight);
        return;
      }

      const origin = computeArrowLaunchOrigin(
        source.composerRect,
        target,
        { width: window.innerWidth, height: window.innerHeight }
      );

      const ghost = targetEl.cloneNode(true) as HTMLDivElement;
      ghost.removeAttribute("data-user-bubble");
      ghost.removeAttribute("id");
      ghost.setAttribute("aria-hidden", "true");
      ghost.setAttribute("data-send-flight-ghost", "true");
      ghost.classList.remove("dsh-bubble-enter-grow");
      ghost.style.position = "fixed";
      ghost.style.left = `${origin.startLeft}px`;
      ghost.style.top = `${origin.startTop}px`;
      ghost.style.width = `${target.width}px`;
      ghost.style.height = `${target.height}px`;
      ghost.style.maxWidth = "none";
      ghost.style.maxHeight = "none";
      ghost.style.margin = "0";
      ghost.style.flexShrink = "0";
      ghost.style.overflow = "hidden";
      ghost.style.transformOrigin = "center center";
      ghost.style.pointerEvents = "none";
      ghost.style.zIndex = "45";
      ghost.style.opacity = "0";
      ghost.style.willChange = "transform, opacity";
      ghost.style.contain = "layout paint style";
      ghost.style.backfaceVisibility = "hidden";
      const aurora = document.documentElement.dataset.palette === "aurora";
      appendSheen(ghost, aurora);
      document.body.appendChild(ghost);
      flight.ghost = ghost;

      const ribbon = createRibbon(origin.anchorX, origin.anchorY, aurora);
      flight.ribbon = ribbon;
      const bowHalfSpan = Math.min(72, Math.max(36, target.width * 0.62));

      // Drive the arrow card, vertical guide trail, and composer bowstring from rAF so
      // the overshoot rebound still tracks the live bubble position if the transcript scrolls.
      const startedAt = performance.now();
      const initialDistanceY = Math.max(0, origin.startTop - target.top);
      const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
      const easeInOutCubic = (t: number) =>
        t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      const smoothstep = (edge0: number, edge1: number, value: number) => {
        const t = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)));
        return t * t * (3 - 2 * t);
      };
      const frame = (now: number) => {
        if (activeFlight !== flight || !flight.ghost) return;
        // The entry can be replaced by its persisted version mid-flight; stop instead of
        // letting a disconnected element report a zero rect and yank the card to the corner.
        if (!targetEl.isConnected) {
          finishFlight(flight);
          return;
        }
        const raw = Math.min(1, (now - startedAt) / SEND_FLIGHT_DURATION_MS);
        const live = targetEl.getBoundingClientRect();
        // Snapshot the flight arc distance to avoid regime kinks while still tracking live bubble position.
        const sample = sampleArrowFlight(raw, initialDistanceY);
        const curX = live.left + (origin.startLeft - live.left) * (1 - sample.progress);
        const curY = live.top + sample.offsetY;
        ghost.style.transform = `translate3d(${curX - origin.startLeft}px, ${curY - origin.startTop}px, 0)`;
        ghost.style.opacity = String(
          Math.min(1, (now - startedAt) / Math.max(1, SEND_FLIGHT_FADE_IN_MS))
        );

        // Start revealing the real bubble from the same rAF timeline so slow frames never double-flash.
        if (!flight.crossfadeStarted && raw >= SEND_FLIGHT_CROSSFADE_AT) {
          flight.crossfadeStarted = true;
          targetEl.style.opacity = "0";
          flight.fade = targetEl.animate([{ opacity: 0 }, { opacity: 1 }], {
            duration: SEND_FLIGHT_CROSSFADE_MS,
            easing: "ease-out",
            fill: "forwards",
          });
        }

        const head = easeOutCubic(Math.min(1, Math.max(0, (raw - 0.10) / 0.28)));
        const tail = Math.min(
          head,
          easeInOutCubic(Math.min(1, Math.max(0, (raw - 0.22) / 0.54)))
        );
        const ribbonOpacity = raw < 0.11 ? 0.72 : 1 - smoothstep(0.68, 0.94, raw);
        const bowOpacity = raw < 0.11 ? 0.92 : (1 - smoothstep(0.32, 0.66, raw)) * 0.92;
        updateRibbon(
          ribbon,
          origin.anchorX,
          origin.anchorY,
          bowHalfSpan,
          sample.bowDeflection,
          sample.notchPulse,
          curX + live.width / 2,
          curY + live.height,
          head,
          tail,
          ribbonOpacity,
          bowOpacity
        );

        if (raw < 1) {
          flight.frame = window.requestAnimationFrame(frame);
          return;
        }
        finishFlight(flight);
        spawnLandingEffects(targetEl, live);
      };
      flight.frame = window.requestAnimationFrame(frame);
    });
  });

  return () => {
    // Airborne: let it land. Scheduled: hand the capture back so a re-run can retry.
    if (activeFlight !== flight || flight.ghost) return;
    finishFlight(flight, false);
    pendingFlight = source;
  };
}
