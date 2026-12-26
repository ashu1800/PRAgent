import { createContext, useContext, useLayoutEffect, useRef } from "react";

// 定位只在所属轮次内传播；挂载目标页后，先展开分组，再将焦点交给输出标题。
export const CommandTarget = createContext<{ id: string; done: () => void } | null>(null);

export function useCommandGroup(calls: readonly { resultEntryId?: string }[], expand: (open: boolean) => void) {
  const target = useContext(CommandTarget);
  const locating = !!target && calls.some((call) => call.resultEntryId === target.id);
  useLayoutEffect(() => {
    if (locating) expand(true);
  }, [locating, expand]);
  return locating;
}

export function useCommandTarget(id: string | undefined, expand: (open: boolean) => void) {
  const target = useContext(CommandTarget);
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!target || target.id !== id || !button.current) return;
    expand(true);
    const frame = requestAnimationFrame(() => {
      const el = button.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: "center", behavior: "instant" });
      target.done();
    });
    return () => cancelAnimationFrame(frame);
  }, [target, id, expand]);
  return button;
}
