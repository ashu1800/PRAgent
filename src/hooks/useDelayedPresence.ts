import { useEffect, useRef, useState } from "react";
import { durations } from "@/lib/motionTokens";
import { isMotionReduced } from "@/lib/motion";

export type PresenceState = "open" | "closing";

/**
 * 延迟卸载以允许 CSS [data-state="closing"] 退场动画完整播放。
 * 减弱动态效果时直接卸载；退场期间若重新打开则取消销毁定时器。
 */
export function useDelayedPresence(
  open: boolean,
  exitMs: number = durations.fast + 20
): { mounted: boolean; state: PresenceState } {
  const [mounted, setMounted] = useState(open);
  const timerRef = useRef<number | null>(null);

  if (open && !mounted) {
    setMounted(true);
  }

  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (open) {
      setMounted(true);
      return;
    }
    if (!mounted) return;
    if (isMotionReduced()) {
      setMounted(false);
      return;
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setMounted(false);
    }, exitMs);
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [exitMs, mounted, open]);

  return { mounted: open || mounted, state: open ? "open" : "closing" };
}
