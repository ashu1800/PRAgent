import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { durations } from "@/lib/motionTokens";
import { useReducedEffects } from "@/lib/useMotionEnabled";

// 共享同一次收折触发的动画时长，确保 TitleBar 与 LeftSidebar 反向连点时仍同步收尾。
let sharedSidebarTransition: { collapsed: boolean; duration: number; time: number } | null = null;

// 侧栏和标题栏同步改变真实宽度。手动调整宽度时直接结束当前过渡，
// 反向收放则先读取当前帧，再撤销旧动画并测量新的布局终点。
export function useSidebarWidth<T extends HTMLElement>(collapsed: boolean, surface?: RefObject<HTMLElement | null>) {
  const ref = useRef<T>(null);
  const previous = useRef(collapsed);
  const lastWidth = useRef(0);
  const running = useRef<Animation[]>([]);
  const [animating, setAnimating] = useState(false);
  const reduced = useReducedEffects();

  useLayoutEffect(() => {
    const element = ref.current!;
    const sync = () => {
      if (!running.current.length) lastWidth.current = element.getBoundingClientRect().width;
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    const finish = () => running.current.forEach((animation) => animation.finish());
    const takeOver = (event: PointerEvent | KeyboardEvent) => {
      if (running.current.length && event.target instanceof Element && event.target.closest(".pragent-desktop-sidebar [role=separator]")) finish();
    };
    window.addEventListener("resize", finish);
    document.addEventListener("pointerdown", takeOver, true);
    document.addEventListener("keydown", takeOver, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", finish);
      document.removeEventListener("pointerdown", takeOver, true);
      document.removeEventListener("keydown", takeOver, true);
      running.current.forEach((animation) => animation.cancel());
      running.current = [];
    };
  }, []);

  useLayoutEffect(() => {
    const element = ref.current!;
    const content = surface?.current;
    const wasCollapsed = previous.current;
    previous.current = collapsed;
    const reversing = running.current.length > 0;
    const from = reversing ? element.getBoundingClientRect().width : lastWidth.current;
    const style = reversing && content ? getComputedStyle(content) : null;
    const start = {
      opacity: style?.opacity ?? (wasCollapsed ? 0 : 1),
      transform: style?.transform ?? (wasCollapsed ? "translate3d(-8px, 0, 0)" : "none"),
    };
    running.current.forEach((animation) => animation.cancel());
    running.current = [];
    const to = element.getBoundingClientRect().width;
    lastWidth.current = to;
    if (wasCollapsed === collapsed || reduced || typeof element.animate !== "function" || Math.abs(to - from) < 0.5) {
      setAnimating(false);
      return;
    }
    const distance = Math.abs(to - from);
    const fullDistance = Math.max(216, to, from);
    const now = performance.now();
    const computedDuration = reversing
      ? Math.max(120, Math.round(durations.panel * Math.min(1, distance / fullDistance)))
      : durations.panel;
    let scaledDuration = computedDuration;
    if (sharedSidebarTransition && sharedSidebarTransition.collapsed === collapsed && now - sharedSidebarTransition.time < 50) {
      scaledDuration = sharedSidebarTransition.duration;
    } else {
      sharedSidebarTransition = { collapsed, duration: computedDuration, time: now };
    }
    const timing = {
      duration: scaledDuration,
      easing: getComputedStyle(element).getPropertyValue("--ui-ease-snap").trim() || "ease-out",
    };
    const width = element.animate([{ width: `${from}px` }, { width: `${to}px` }], timing);
    running.current = [width];
    if (content) {
      const end = { opacity: collapsed ? 0 : 1, transform: collapsed ? "translate3d(-8px, 0, 0)" : "none" };
      running.current.push(content.animate([start, end], timing));
      setAnimating(true);
    }
    const settle = () => {
      if (running.current[0] !== width) return;
      running.current = [];
      lastWidth.current = element.getBoundingClientRect().width;
      setAnimating(false);
    };
    width.onfinish = settle;
    width.oncancel = settle;
  }, [collapsed, reduced, surface]);

  return { ref, animating };
}
