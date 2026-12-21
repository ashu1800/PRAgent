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
  computeSendFlightArch,
  computeSendFlightControlPoint,
  computeSendFlightGeometry,
  FlightRect,
  SEND_FLIGHT_CROSSFADE_AT,
  SEND_FLIGHT_CROSSFADE_MS,
  SEND_FLIGHT_DURATION_MS,
  SEND_FLIGHT_FADE_IN_MS,
  sendFlightCurvePoint,
} from "./sendFlightGeometry";

interface FlightSourceSnapshot {
  rect: FlightRect;
  capturedAt: number;
}

interface FlightRibbon {
  svg: SVGSVGElement;
  glow: SVGPathElement;
  main: SVGPathElement;
  gradient: SVGLinearGradientElement;
}

interface ActiveFlight {
  target: HTMLElement;
  /** Created after the two warm-up frames; before that the launch can still be retried. */
  ghost: HTMLDivElement | null;
  ribbon: FlightRibbon | null;
  /** 预备帧和飞行帧串行执行，取消时只需撤销下一帧。 */
  frame: number;
  fade: Animation | null;
  crossfadeTimer: number;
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
    { duration: 300, delay: 20, easing: "cubic-bezier(0.22, 0.61, 0.36, 1)", fill: "none" }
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
  svg.appendChild(glow);
  svg.appendChild(main);
  document.body.appendChild(svg);
  return { svg, glow, main, gradient };
}

function updateRibbon(
  ribbon: FlightRibbon,
  startX: number,
  startY: number,
  control: { x: number; y: number },
  end: FlightRect,
  head: number,
  tail: number,
  opacity: number
): void {
  const d = `M ${startX} ${startY} Q ${control.x} ${control.y} ${end.left} ${end.top}`;
  // 起点固定，只有终点随滚动中的气泡移动。
  ribbon.gradient.setAttribute("x2", String(end.left));
  ribbon.gradient.setAttribute("y2", String(end.top));
  const length = Math.max(0, head - tail);
  const dash = `${length.toFixed(4)} 2`;
  const offset = (-tail).toFixed(4);
  for (const path of [ribbon.glow, ribbon.main]) {
    path.setAttribute("d", d);
    path.setAttribute("stroke-dasharray", dash);
    path.setAttribute("stroke-dashoffset", offset);
  }
  ribbon.svg.style.opacity = opacity.toFixed(3);
}

function spawnLandingEffects(rect: FlightRect, targetEl: HTMLElement): void {
  if (isMotionReduced()) return;
  const ring = document.createElement("div");
  ring.setAttribute("aria-hidden", "true");
  ring.setAttribute("data-send-flight-ring", "true");
  ring.style.cssText = `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;box-sizing:border-box;border-radius:var(--ui-radius-user-bubble);border:1.5px solid var(--ui-accent);box-shadow:0 0 12px color-mix(in srgb, var(--ui-accent) 22%, transparent);pointer-events:none;z-index:46;opacity:0;`;
  document.body.appendChild(ring);
  const ringAnimation = ring.animate(
    [
      { opacity: 0, transform: "scale(0.985)" },
      { opacity: 0.55, transform: "scale(1.004)", offset: 0.24 },
      { opacity: 0, transform: "scale(1.028)" },
    ],
    { duration: LANDING_RING_MS, easing: "cubic-bezier(0.22, 0.61, 0.36, 1)" }
  );
  const settle = targetEl.animate(
    [{ transform: "scale(1.012)" }, { transform: "scale(1)" }],
    { duration: Math.min(260, LANDING_RING_MS), easing: "cubic-bezier(0.22, 0.61, 0.36, 1)" }
  );
  const removeRing = () => {
    window.clearTimeout(timer);
    ringAnimation.onfinish = null;
    ringAnimation.oncancel = null;
    ringAnimation.cancel();
    settle.cancel();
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
  window.clearTimeout(flight.crossfadeTimer);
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

  // Prefer the text area: the composer chrome (toolbar, attachments) is not part of the
  // message, so lifting it would put the card somewhere the user never typed.
  const input =
    document.querySelector<HTMLElement>("[data-composer-input]") ??
    document.querySelector<HTMLElement>('[data-composer-box="true"]');
  if (!input) {
    pendingFlight = null;
    return;
  }
  const rect = input.getBoundingClientRect();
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
    ghost: null,
    ribbon: null,
    frame: 0,
    fade: null,
    crossfadeTimer: 0,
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
      ghost.style.zIndex = "45";
      ghost.style.opacity = "0";
      ghost.style.willChange = "transform, opacity";
      ghost.style.contain = "layout paint style";
      ghost.style.backfaceVisibility = "hidden";
      const aurora = document.documentElement.dataset.palette === "aurora";
      appendSheen(ghost, aurora);
      document.body.appendChild(ghost);
      flight.ghost = ghost;

      const ribbon = createRibbon(geometry.startLeft, geometry.startTop, aurora);
      flight.ribbon = ribbon;

      // Drive the card and guide ribbon from rAF instead of one WAAPI keyframe run: the
      // transcript can still grow (the reply starts streaming) or scroll while the card is
      // airborne, and the curved landing must follow the bubble wherever it ends up. The
      // card's text never reflows because only its transform changes.
      const startedAt = performance.now();
      const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
      const easeInOutCubic = (t: number) =>
        t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      const smoothstep = (edge0: number, edge1: number, value: number) => {
        const t = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)));
        return t * t * (3 - 2 * t);
      };
      const arch = computeSendFlightArch(geometry.dx, geometry.dy);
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
        const live = targetEl.getBoundingClientRect();
        const control = computeSendFlightControlPoint(
          geometry.startLeft,
          geometry.startTop,
          live.left,
          live.top,
          arch
        );
        const point = sendFlightCurvePoint(
          geometry.startLeft,
          geometry.startTop,
          control,
          live.left,
          live.top,
          eased
        );
        ghost.style.transform = `translate3d(${point.x - geometry.startLeft}px, ${point.y - geometry.startTop}px, 0)`;
        ghost.style.opacity = String(
          Math.min(1, (now - startedAt) / Math.max(1, SEND_FLIGHT_FADE_IN_MS))
        );

        const drawHead = easeOutCubic(Math.min(1, raw / 0.42));
        const head = Math.max(drawHead, Math.min(1, eased + 0.04));
        const tail = Math.min(
          head,
          easeInOutCubic(Math.min(1, Math.max(0, (raw - 0.16) / 0.72)))
        );
        const ribbonOpacity = 1 - smoothstep(0.82, 1, raw);
        updateRibbon(ribbon, geometry.startLeft, geometry.startTop, control, live, head, tail, ribbonOpacity);

        if (raw < 1) {
          flight.frame = window.requestAnimationFrame(frame);
          return;
        }
        finishFlight(flight);
        spawnLandingEffects(live, targetEl);
      };
      flight.frame = window.requestAnimationFrame(frame);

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
    finishFlight(flight, false);
    pendingFlight = source;
  };
}
