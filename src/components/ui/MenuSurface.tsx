import type { ComponentProps, ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, useIsPresent } from "motion/react";
import * as m from "motion/react-m";
import { durations, springs } from "@/lib/motionTokens";
import { useMotionEnabled } from "@/lib/useMotionEnabled";

export function MenuPortal({ children }: { children: ReactNode }) {
  return createPortal(<AnimatePresence>{children}</AnimatePresence>, document.body);
}

// 接管面板的入退场。定位、键盘导航和焦点归还仍由各自的菜单管理。
export function MenuSurface({ above, ...props }: ComponentProps<typeof m.div> & { above: boolean }) {
  const enabled = useMotionEnabled();
  const present = useIsPresent();
  const offset = above ? 4 : -4;
  return (
    <m.div
      {...props}
      inert={!present}
      aria-hidden={!present || undefined}
      initial={enabled ? { opacity: 0, y: offset } : false}
      animate={{ opacity: 1, y: 0 }}
      exit={enabled ? { opacity: 0, y: offset, transition: { duration: durations.press / 1000 } } : undefined}
      transition={enabled ? { y: springs.snappy, opacity: { duration: durations.fast / 1000 } } : { duration: 0 }}
    />
  );
}
