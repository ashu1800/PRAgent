/**
 * Capture-and-fly composer-to-user-bubble transition (`send-flight.ts`).
 *
 * When the user submits a message, `captureSendFlightSource()` records the current
 * `[data-composer-box="true"]` rect and prompt snippet. Once the new pending user
 * bubble mounts inside the chat list, `launchSendFlight()` morphs a `position: fixed`
 * ghost across the viewport into the target bubble and unlocks scroll/slide guards.
 */

import { isMotionReduced } from "./motion";

interface FlightSourceSnapshot {
  rect: DOMRect;
  text: string;
  capturedAt: number;
}

let pendingFlight: FlightSourceSnapshot | null = null;
let flightLockUntil = 0;

export function captureSendFlightSource(text: string): void {
  if (typeof document === "undefined" || isMotionReduced()) {
    pendingFlight = null;
    return;
  }
  const box = document.querySelector<HTMLElement>('[data-composer-box="true"]');
  if (!box) {
    pendingFlight = null;
    return;
  }
  const rect = box.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    pendingFlight = null;
    return;
  }
  pendingFlight = {
    rect,
    text: text.trim(),
    capturedAt: performance.now(),
  };
  flightLockUntil = performance.now() + 520;
}

export function isSendFlightLocked(): boolean {
  return performance.now() < flightLockUntil;
}

export function launchSendFlight(targetBubbleEl: HTMLElement | null): void {
  if (!pendingFlight || !targetBubbleEl || isMotionReduced()) {
    pendingFlight = null;
    return;
  }
  const source = pendingFlight;
  pendingFlight = null;
  if (performance.now() - source.capturedAt > 1200) {
    return;
  }

  const dest = targetBubbleEl.getBoundingClientRect();
  if (dest.width <= 0 || dest.height <= 0) return;

  const ghost = document.createElement("div");
  const styles = getComputedStyle(targetBubbleEl);
  ghost.style.position = "fixed";
  ghost.style.left = `${source.rect.left}px`;
  ghost.style.top = `${source.rect.top}px`;
  ghost.style.width = `${source.rect.width}px`;
  ghost.style.height = `${source.rect.height}px`;
  ghost.style.borderRadius = styles.borderRadius || "14px";
  ghost.style.background = styles.backgroundColor || "var(--ui-bg-user-bubble)";
  ghost.style.color = styles.color || "var(--ui-text-primary)";
  ghost.style.padding = "8px 14px";
  ghost.style.fontSize = "14px";
  ghost.style.lineHeight = "22px";
  ghost.style.overflow = "hidden";
  ghost.style.whiteSpace = "pre-wrap";
  ghost.style.pointerEvents = "none";
  ghost.style.zIndex = "60";
  ghost.style.boxShadow = "0 8px 24px -8px rgba(0, 0, 0, 0.16)";
  ghost.textContent = source.text;

  document.body.appendChild(ghost);
  targetBubbleEl.style.opacity = "0";
  targetBubbleEl.classList.add("dsh-bubble-enter-grow");

  const dx = dest.left - source.rect.left;
  const dy = dest.top - source.rect.top;
  const sx = dest.width / Math.max(1, source.rect.width);
  const sy = dest.height / Math.max(1, source.rect.height);

  ghost.style.transformOrigin = "top left";
  const anim = ghost.animate(
    [
      { transform: "translate(0px, 0px) scale(1, 1)", opacity: 0.96 },
      { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`, opacity: 0.92 },
    ],
    {
      duration: 380,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      fill: "forwards",
    }
  );

  const settle = () => {
    targetBubbleEl.style.transition = "opacity 120ms ease";
    targetBubbleEl.style.opacity = "1";
    ghost.remove();
    flightLockUntil = 0;
  };
  anim.onfinish = settle;
  anim.oncancel = settle;
}
