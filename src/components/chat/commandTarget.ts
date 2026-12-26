import { createContext, useContext, useLayoutEffect, useRef } from "react";

// 定位只在所属轮次内传播；挂载目标页后，先展开分组，再将焦点交给输出标题。
export const CommandTarget = createContext<{ id?: string; thinkingKey?: string; excerpt?: string; done?: () => void } | null>(null);

export function useCommandGroup<T extends { resultEntryId?: string }>(calls: readonly T[], expand: (open: boolean) => void, thinkingKeys?: readonly { key: string }[]) {
  const target = useContext(CommandTarget);
  const call = target?.id ? calls.find((item) => item.resultEntryId === target.id) : undefined;
  const locating = !!call || !!(target?.thinkingKey && thinkingKeys?.some((item) => item.key === target.thinkingKey));
  useLayoutEffect(() => {
    if (locating) expand(true);
  }, [locating, expand]);
  return { locating, call };
}

export function useCommandTarget(id: string | undefined, expand: (open: boolean) => void) {
  const target = useContext(CommandTarget);
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!target?.id || target.id !== id || !button.current) return;
    expand(true);
    // 查找由对话页对齐匹配行，不能把焦点从查找框移走。
    const done = target.done;
    if (!done) return;
    const frame = requestAnimationFrame(() => {
      const el = button.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: "center", behavior: "instant" });
      done();
    });
    return () => cancelAnimationFrame(frame);
  }, [target, id, expand]);
  return button;
}
