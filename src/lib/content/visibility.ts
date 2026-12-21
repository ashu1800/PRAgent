import type { TaskPriority } from "./protocol.ts";

// 读 IntersectionObserver 的异步结果，出队时不强制触发页面布局。多个块可共用消息容器。
const visibility = new Map<Element, { count: number; intersects?: boolean }>();
let observer: IntersectionObserver | undefined;

export function trackContentPriority(element: Element | null, initial: TaskPriority) {
  if (!element || typeof IntersectionObserver === "undefined") {
    return { read: () => initial, release: () => {} };
  }
  observer ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const state = visibility.get(entry.target);
      if (state) state.intersects = entry.isIntersecting;
    }
  });
  let state = visibility.get(element);
  if (!state) {
    state = { count: 0 };
    visibility.set(element, state);
    observer.observe(element);
  }
  state.count++;
  return {
    read(): TaskPriority {
      if (document.hidden || state.intersects === false) return "background";
      return state.intersects ? "visible" : initial;
    },
    release() {
      if (--state.count > 0) return;
      visibility.delete(element);
      observer?.unobserve(element);
    },
  };
}
