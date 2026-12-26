import type { ComponentProps, ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, useIsPresent } from "motion/react";
import * as m from "motion/react-m";
import { durations, exitTransition, springs } from "@/lib/motionTokens";
import { useMotionEnabled } from "@/lib/useMotionEnabled";

export function MenuPortal({ children }: { children: ReactNode }) {
  return createPortal(<AnimatePresence>{children}</AnimatePresence>, document.body);
}

// 接管面板的入退场。定位、键盘导航和焦点归还仍由各自的菜单管理。
export function MenuSurface({ above, style, ...props }: ComponentProps<typeof m.div> & { above: boolean }) {
  const enabled = useMotionEnabled();
  const present = useIsPresent();
  const offset = above ? 4 : -4;
  return (
    <m.div
      {...props}
      style={{
        transformOrigin: above ? "bottom center" : "top center",
        ...style,
      }}
      inert={!present}
      aria-hidden={!present || undefined}
      initial={enabled ? { opacity: 0, y: offset, scale: 0.975 } : false}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={enabled ? { opacity: 0, y: offset * 0.75, scale: 0.98, transition: exitTransition } : undefined}
      transition={enabled ? { y: springs.snappy, scale: springs.snappy, opacity: { duration: durations.fast / 1000 } } : { duration: 0 }}
    />
  );
}
