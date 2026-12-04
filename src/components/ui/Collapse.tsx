import React, { useEffect, useRef, useState } from "react";
import { markCollapseBusy } from "@/lib/layoutIntent";
import { isMotionReduced } from "@/lib/motion";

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
  durationMs = 160,
  className,
  onExited,
  children,
}) => {
  const effectiveDuration = isMotionReduced() ? 0 : Math.max(0, durationMs);
  const [mounted, setMounted] = useState(open);
  const [renderedOpen, setRenderedOpen] = useState(open);
  const mountedRef = useRef(mounted);
  const openRef = useRef(open);
  const onExitedRef = useRef(onExited);
  const exitTimerRef = useRef<number | null>(null);
  openRef.current = open;
  onExitedRef.current = onExited;

  // Mount synchronously during render when opening so `data-open="false"` is
  // committed first, giving CSS a `0fr -> 1fr` transition target.
  if (open && !mounted) {
    setMounted(true);
    if (effectiveDuration <= 0 && !renderedOpen) {
      setRenderedOpen(true);
    }
  }
  mountedRef.current = mounted;

  useEffect(() => {
    if (open) {
      if (effectiveDuration <= 0) {
        setRenderedOpen(true);
        return;
      }
      if (renderedOpen) return;
      markCollapseBusy(effectiveDuration + 32);
      const raf = requestAnimationFrame(() => {
        setRenderedOpen(true);
      });
      return () => cancelAnimationFrame(raf);
    }

    if (!mountedRef.current) {
      setRenderedOpen(false);
      return;
    }

    if (effectiveDuration <= 0) {
      setRenderedOpen(false);
      setMounted(false);
      onExitedRef.current?.();
      return;
    }

    markCollapseBusy(effectiveDuration + 48);
    setRenderedOpen(false);
    // Wait for the CSS transition to paint its final `0px` frame before unmounting
    // (backstop timer covers cases where `transitionend` is skipped).
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
    }
    const timer = window.setTimeout(() => {
      exitTimerRef.current = null;
      if (!openRef.current && mountedRef.current) {
        setMounted(false);
        onExitedRef.current?.();
      }
    }, effectiveDuration + 80);
    exitTimerRef.current = timer;
    return () => {
      if (exitTimerRef.current === timer) {
        exitTimerRef.current = null;
      }
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, effectiveDuration]);

  const handleTransitionEnd = (e: React.TransitionEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || e.propertyName !== "grid-template-rows") return;
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    if (!openRef.current && mountedRef.current) {
      setMounted(false);
      onExitedRef.current?.();
    }
  };

  if (!mounted) return null;

  return (
    <div
      onTransitionEnd={handleTransitionEnd}
      className={`dsh-collapse${className ? ` ${className}` : ""}`}
      data-open={renderedOpen ? "true" : "false"}
      style={{ "--dsh-collapse-ms": `${effectiveDuration}ms` } as React.CSSProperties}
    >
      <div className="dsh-collapse-inner">{children}</div>
    </div>
  );
};

Collapse.displayName = "Collapse";
