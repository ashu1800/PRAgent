import { useEffect, useState } from "react";
import { durations } from "./motionTokens";
import { useReducedEffects } from "./useMotionEnabled";

/** 数字、图标和状态文案只保留一层旧值。再次变化或切换偏好时同时撤销上一次清理。 */
export function useValueSwap<T extends string>(value: T, duration: number = durations.layout) {
  const reduced = useReducedEffects();
  const [swap, setSwap] = useState({ current: value, previous: null as T | null, gen: 0 });
  if (value !== swap.current || (reduced && swap.previous !== null)) {
    setSwap({ current: value, previous: reduced ? null : swap.current, gen: reduced ? 0 : swap.gen + 1 });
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
