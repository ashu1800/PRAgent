import React, { useEffect, useRef, useState } from "react";
import { useReducedEffects } from "@/lib/useMotionEnabled";

interface AnimatedNumberProps {
  value: number;
  format: (n: number) => string;
  durationMs?: number;
}

/**
 * 克制的数字滚动组件：仅用于统计摘要卡片在刷新/切换筛选时做短时数值过渡（默认 300ms）。
 * 减弱动效时立即显示目标值，不用于实时流式速率等高频跳动指标。
 */
export const AnimatedNumber: React.FC<AnimatedNumberProps> = ({
  value,
  format,
  durationMs = 300,
}) => {
  const reduced = useReducedEffects();
  const safeTarget = Number.isFinite(value) ? value : 0;
  const [display, setDisplay] = useState(safeTarget);
  const currentRef = useRef(safeTarget);

  useEffect(() => {
    const startValue = currentRef.current;
    if (reduced || durationMs <= 0 || startValue === safeTarget) {
      currentRef.current = safeTarget;
      setDisplay(safeTarget);
      return;
    }
    let raf = 0;
    const startAt = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - startAt) / durationMs);
      const eased = 1 - (1 - t) ** 3;
      const next = startValue + (safeTarget - startValue) * eased;
      currentRef.current = next;
      setDisplay(t >= 1 ? safeTarget : next);
      if (t < 1) raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [safeTarget, durationMs, reduced]);

  return <>{format(reduced ? safeTarget : display)}</>;
};
