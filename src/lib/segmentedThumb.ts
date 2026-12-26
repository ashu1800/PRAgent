/**
 * Shared sliding-thumb enhancer for every segmented toggle group across the app
 * (`.dsw-settings-segmented`, `.pragent-send-mode`, `.pragent-segmented`).
 *
 * Uses a single document-level MutationObserver + ResizeObserver so individual
 * controls keep their existing markup, accessibility roles, Tooltip wrappers,
 * and React render paths without layoutId collisions across concurrent modals.
 */

import { isMotionReduced } from "./motion";

const CONTAINER_SELECTOR =
  ".dsw-settings-segmented, .pragent-send-mode, .pragent-segmented";
const ACTIVE_ITEM_SELECTOR =
  'button[data-active="true"], button[aria-pressed="true"], button[aria-selected="true"], [role="tab"][aria-selected="true"]';
const THUMB_CLASS = "pragent-seg-thumb";
const READY_ATTR = "data-seg-ready";
const PLACED_ATTR = "data-seg-placed";
const OBSERVED_ATTR = "data-active, aria-pressed, aria-selected";

interface TrackedState {
  thumb: HTMLSpanElement;
  activeEl: HTMLElement | null;
  lastY: number | null;
}

function findActiveItem(container: HTMLElement): HTMLElement | null {
  const candidates = container.querySelectorAll<HTMLElement>(ACTIVE_ITEM_SELECTOR);
  for (const el of candidates) {
    if (el.closest(CONTAINER_SELECTOR) === container) {
      return el;
    }
  }
  return null;
}

function measureRelativeRect(container: HTMLElement, item: HTMLElement) {
  const cRect = container.getBoundingClientRect();
  const iRect = item.getBoundingClientRect();
  const scaleX = container.offsetWidth > 0 ? cRect.width / container.offsetWidth : 1;
  const scaleY = container.offsetHeight > 0 ? cRect.height / container.offsetHeight : 1;
  const sx = scaleX || 1;
  const sy = scaleY || 1;
  return {
    x: (iRect.left - cRect.left) / sx - container.clientLeft + container.scrollLeft,
    y: (iRect.top - cRect.top) / sy - container.clientTop + container.scrollTop,
    w: iRect.width / sx,
    h: iRect.height / sy,
  };
}

export function installSegmentedThumb(): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {};
  }

  const states = new WeakMap<HTMLElement, TrackedState>();
  const tracked = new Set<HTMLElement>();
  const pending = new Set<HTMLElement>();
  let rafId = 0;

  const resizeObserver =
    typeof ResizeObserver === "function"
      ? new ResizeObserver((entries) => {
          for (const entry of entries) {
            const el = entry.target as HTMLElement;
            if (!el.isConnected) {
              cleanupContainer(el);
              continue;
            }
            syncContainer(el, false);
          }
        })
      : null;

  function ensureState(container: HTMLElement): TrackedState {
    const existing = states.get(container);
    if (existing && existing.thumb.parentElement === container) {
      return existing;
    }
    const thumb = document.createElement("span");
    thumb.className = THUMB_CLASS;
    thumb.setAttribute("aria-hidden", "true");
    container.insertBefore(thumb, container.firstChild);
    const state: TrackedState = { thumb, activeEl: null, lastY: null };
    states.set(container, state);
    tracked.add(container);
    resizeObserver?.observe(container);
    return state;
  }

  function cleanupContainer(container: HTMLElement) {
    resizeObserver?.unobserve(container);
    const state = states.get(container);
    if (state) {
      state.thumb.remove();
      states.delete(container);
    }
    container.removeAttribute(READY_ATTR);
    tracked.delete(container);
    pending.delete(container);
  }

  function applyThumbPosition(
    state: TrackedState,
    container: HTMLElement,
    active: HTMLElement,
    animate: boolean
  ) {
    const { thumb } = state;
    const { x, y, w, h } = measureRelativeRect(container, active);
    if (w <= 0 || h <= 0) return;

    const borderRadius = getComputedStyle(active).borderRadius;
    if (borderRadius) thumb.style.borderRadius = borderRadius;

    // 换行时跳过斜向飞越动画，避免滑块穿过两行文字之间。
    const wrappedRow = state.lastY !== null && Math.abs(y - state.lastY) > h * 0.6;
    const shouldAnimate =
      animate && !wrappedRow && thumb.hasAttribute(PLACED_ATTR) && !isMotionReduced();
    state.lastY = y;

    if (!shouldAnimate) {
      thumb.style.transition = "none";
    } else {
      thumb.style.transition = "";
    }

    thumb.style.width = `${w}px`;
    thumb.style.height = `${h}px`;
    thumb.style.transform = `translate3d(${x}px, ${y}px, 0)`;

    if (!shouldAnimate) {
      // Commit non-animated geometry before re-enabling transitions for future switches.
      void thumb.offsetWidth;
      thumb.style.transition = "";
    }

    thumb.setAttribute(PLACED_ATTR, "true");
    container.setAttribute(READY_ATTR, "true");
  }

  function syncContainer(container: HTMLElement, allowAnimate: boolean) {
    if (!container.isConnected) {
      cleanupContainer(container);
      return;
    }
    const active = findActiveItem(container);
    if (!active) {
      const state = states.get(container);
      if (state) {
        state.activeEl = null;
        state.lastY = null;
        state.thumb.removeAttribute(PLACED_ATTR);
        state.thumb.style.opacity = "0";
      }
      container.removeAttribute(READY_ATTR);
      return;
    }
    const state = ensureState(container);
    const changed = state.activeEl !== null && state.activeEl !== active;
    state.activeEl = active;
    state.thumb.style.opacity = "";
    applyThumbPosition(state, container, active, allowAnimate && changed);
  }

  function scheduleSync(container: HTMLElement) {
    pending.add(container);
    if (rafId !== 0) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      const batch = Array.from(pending);
      pending.clear();
      for (const el of batch) {
        syncContainer(el, true);
      }
    });
  }

  function scanRoot(root: Element | Document) {
    if (root instanceof HTMLElement && root.matches(CONTAINER_SELECTOR)) {
      scheduleSync(root);
    }
    const nodes = root.querySelectorAll<HTMLElement>(CONTAINER_SELECTOR);
    for (const node of nodes) {
      scheduleSync(node);
    }
  }

  const mutationObserver = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === "attributes") {
        const target = mutation.target;
        if (!(target instanceof Element)) continue;
        const container = target.closest<HTMLElement>(CONTAINER_SELECTOR);
        if (container) scheduleSync(container);
        continue;
      }
      if (mutation.type === "childList") {
        for (const node of mutation.addedNodes) {
          if (node instanceof Element) scanRoot(node);
        }
        if (mutation.removedNodes.length > 0 && mutation.target instanceof Element) {
          const parentContainer = mutation.target.closest<HTMLElement>(CONTAINER_SELECTOR);
          if (parentContainer) scheduleSync(parentContainer);
          let mayContainSegmented = false;
          for (const node of mutation.removedNodes) {
            if (node instanceof Element && (node.matches(CONTAINER_SELECTOR) || node.querySelector(CONTAINER_SELECTOR))) {
              mayContainSegmented = true;
              break;
            }
          }
          if (mayContainSegmented) {
            for (const el of Array.from(tracked)) {
              if (!el.isConnected) cleanupContainer(el);
            }
          }
        }
      }
    }
  });

  scanRoot(document);
  mutationObserver.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: OBSERVED_ATTR.split(", "),
  });

  return () => {
    mutationObserver.disconnect();
    resizeObserver?.disconnect();
    if (rafId !== 0) window.cancelAnimationFrame(rafId);
    for (const el of Array.from(tracked)) {
      cleanupContainer(el);
    }
  };
}
