import { useEffect, useState } from "react";
import { durations } from "./motionTokens";

/** 数字、图标和状态文案只保留一层旧值。再次变化时同时撤销上一次清理。 */
export function useValueSwap<T extends string>(value: T, duration: number = durations.layout) {
  const [swap, setSwap] = useState({ current: value, previous: null as T | null, gen: 0 });
  if (value !== swap.current) {
    setSwap({ current: value, previous: swap.current, gen: swap.gen + 1 });
  }
  useEffect(() => {
    if (swap.previous === null) return;
    const timer = window.setTimeout(() => {
      setSwap((latest) => latest === swap ? { ...latest, previous: null } : latest);
    }, duration);
    return () => window.clearTimeout(timer);
  }, [duration, swap]);
  return swap;
}
