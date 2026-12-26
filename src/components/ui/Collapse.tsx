import React, { useEffect, useRef, useState } from "react";
import { markCollapseBusy } from "@/lib/layoutIntent";
import { useReducedEffects } from "@/lib/useMotionEnabled";
import { durations } from "@/lib/motionTokens";

interface CollapseProps {
  open: boolean;
  /**
   * Height-transition duration. `0` unmounts immediately (used for blocks that
   * are already off screen, where animating would only cost frames).
   */
  durationMs?: number;
  className?: string;
  /** Called once a closing transition finishes and the content unmounts. */
  onExited?: () => void;
  children: React.ReactNode;
}

/**
 * Height-animated disclosure (both opening and closing).
 *
 * Collapsing used to unmount the content in one commit, which shifted everything
 * below it by the full block height — the "content jumps while streaming" report.
 * Animating `grid-template-rows` keeps the children mounted while the height
 * shrinks, so the chat's scroll reconciliation can follow the movement frame by
 * frame instead of snapping once.
 *
 * Mounting already `open` renders expanded immediately (no animation on initial
 * session load); flipping `false -> true` mounts one frame at `0fr` before
 * expanding to `1fr`.
 */
export const Collapse: React.FC<CollapseProps> = ({
  open,
  durationMs = durations.standard,
  className,
  onExited,
  children,
}) => {
  const effectiveDuration = useReducedEffects() ? 0 : Math.max(0, durationMs);
  const [mounted, setMounted] = useState(open);
  const [renderedOpen, setRenderedOpen] = useState(open);
  const containerRef = useRef<HTMLDivElement>(null);
  const onExitedRef = useRef(onExited);
  onExitedRef.current = onExited;

  // Mount synchronously during render when opening so `data-open="false"` is
  // committed first, giving CSS a `0fr -> 1fr` transition target.
  if (open && !mounted) {
    setMounted(true);
    if (effectiveDuration <= 0 && !renderedOpen) {
      setRenderedOpen(true);
    }
  }

  useEffect(() => {
    if (!mounted) return;
    if (open) {
      if (effectiveDuration <= 0) {
        setRenderedOpen(true);
        return;
      }
      if (renderedOpen) return;
      markCollapseBusy(effectiveDuration + 32);
      // 双 rAF 确保重帧下浏览器先提交 data-open="false" 再启动 0fr -> 1fr 过渡。
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => setRenderedOpen(true));
      });
      return () => {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      };
    }

    const finishExit = () => {
      setMounted(false);
      onExitedRef.current?.();
    };
    if (effectiveDuration <= 0) {
      setRenderedOpen(false);
      finishExit();
      return;
    }
    if (renderedOpen) {
      setRenderedOpen(false);
      return;
    }

    // data-open 已提交后才读取本层的高度过渡；若浏览器未及时注册 transition 则用定时器兜底。
    const transition = containerRef.current?.getAnimations().find(
      (animation) => animation instanceof CSSTransition && animation.transitionProperty === "grid-template-rows"
    );
    markCollapseBusy(effectiveDuration + 48);
    let frame = 0;
    let settled = false;
    const settleOnce = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(fallbackTimer);
      frame = requestAnimationFrame(finishExit);
    };
    const fallbackTimer = window.setTimeout(settleOnce, effectiveDuration + 60);
    if (!transition) {
      settleOnce();
      return () => {
        window.clearTimeout(fallbackTimer);
        cancelAnimationFrame(frame);
      };
    }
    transition.onfinish = settleOnce;
    transition.oncancel = settleOnce;
    return () => {
      window.clearTimeout(fallbackTimer);
      transition.onfinish = null;
      transition.oncancel = null;
      cancelAnimationFrame(frame);
    };
  }, [open, mounted, renderedOpen, effectiveDuration]);

  if (!mounted) return null;

  return (
    <div
      ref={containerRef}
      className={`dsh-collapse${className ? ` ${className}` : ""}`}
      data-open={renderedOpen ? "true" : "false"}
      style={{ "--dsh-collapse-ms": `${effectiveDuration}ms` } as React.CSSProperties}
    >
      <div className="dsh-collapse-inner">{children}</div>
    </div>
  );
};

Collapse.displayName = "Collapse";
