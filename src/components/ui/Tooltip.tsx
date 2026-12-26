import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type TooltipSide = "top" | "bottom" | "left" | "right";

interface TriggerElementProps {
  "aria-describedby"?: string;
  onMouseEnter?: React.MouseEventHandler<HTMLElement>;
  onMouseLeave?: React.MouseEventHandler<HTMLElement>;
  onFocus?: React.FocusEventHandler<HTMLElement>;
  onBlur?: React.FocusEventHandler<HTMLElement>;
  onPointerDown?: React.PointerEventHandler<HTMLElement>;
}

export interface TooltipProps {
  content: React.ReactNode;
  side?: TooltipSide;
  delayMs?: number;
  disabled?: boolean;
  wrapperClassName?: string;
  children: React.ReactElement<TriggerElementProps>;
}

interface AnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

const VIEWPORT_PADDING = 8;
const GAP = 6;
const WARMUP_WINDOW_MS = 400;
const EXIT_MS = 85;
// 连续在工具栏按钮间滑动时跳过 220ms 冷却延迟，体感更连贯。
let lastTooltipHideAt = 0;

function nudgeTransform(side: TooltipSide, active: boolean): string {
  if (active) return "translate3d(0, 0, 0)";
  if (side === "top") return "translate3d(0, 3px, 0)";
  if (side === "bottom") return "translate3d(0, -3px, 0)";
  if (side === "left") return "translate3d(3px, 0, 0)";
  return "translate3d(-3px, 0, 0)";
}

export const Tooltip: React.FC<TooltipProps> = ({
  content,
  side = "top",
  delayMs = 220,
  disabled = false,
  wrapperClassName,
  children,
}) => {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number; ready: boolean }>({
    left: 0,
    top: 0,
    ready: false,
  });
  const timerRef = useRef<number | null>(null);
  const exitTimerRef = useRef<number | null>(null);
  const anchorElRef = useRef<HTMLElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const tooltipId = useId();

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    clearTimer();
    setOpen((wasOpen) => {
      if (wasOpen) lastTooltipHideAt = performance.now();
      return false;
    });
    setCoords((prev) => (prev.ready ? { ...prev, ready: false } : prev));
    const reduced = document.documentElement.dataset.motion === "reduced";
    if (reduced) {
      setMounted(false);
      setAnchor(null);
      anchorElRef.current = null;
      return;
    }
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      setMounted(false);
      setAnchor(null);
      anchorElRef.current = null;
    }, EXIT_MS);
  }, [clearTimer]);

  const scheduleShow = useCallback(
    (el: HTMLElement) => {
      if (disabled || content === null || content === undefined || content === "") return;
      const rect = el.getBoundingClientRect();
      clearTimer();
      anchorElRef.current = el;
      setAnchor({
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      });
      const warm = performance.now() - lastTooltipHideAt < WARMUP_WINDOW_MS;
      const effectiveDelay = warm ? 0 : delayMs;
      if (effectiveDelay <= 0) {
        setMounted(true);
        setOpen(true);
      } else {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setMounted(true);
          setOpen(true);
        }, effectiveDelay);
      }
    },
    [clearTimer, content, delayMs, disabled]
  );

  useEffect(() => clearTimer, [clearTimer]);

  useEffect(() => {
    if (disabled) hide();
  }, [disabled, hide]);

  useEffect(() => {
    if (!open && !anchor) return;
    const onScroll = (e: Event) => {
      const target = e.target;
      // 忽略与当前锚点无关的容器滚动（例如流式对话自动滚底）。
      if (target instanceof Node && anchorElRef.current && !target.contains(anchorElRef.current)) return;
      hide();
    };
    const onResize = () => hide();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
    };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [anchor, hide, open]);

  useLayoutEffect(() => {
    if (!mounted || !open || !anchor || !tooltipRef.current) return;
    const tipRect = tooltipRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let top =
      side === "top" ? anchor.top - tipRect.height - GAP : anchor.bottom + GAP;
    if (side === "left" || side === "right") {
      top = anchor.top + (anchor.height - tipRect.height) / 2;
    } else if (side === "top" && top < VIEWPORT_PADDING && anchor.bottom + GAP + tipRect.height <= vh - VIEWPORT_PADDING) {
      top = anchor.bottom + GAP;
    } else if (
      side === "bottom" &&
      top + tipRect.height > vh - VIEWPORT_PADDING &&
      anchor.top - tipRect.height - GAP >= VIEWPORT_PADDING
    ) {
      top = anchor.top - tipRect.height - GAP;
    }
    const clampedTop = Math.max(
      VIEWPORT_PADDING,
      Math.min(Math.max(VIEWPORT_PADDING, vh - tipRect.height - VIEWPORT_PADDING), top)
    );

    const left = side === "left"
      ? anchor.left - tipRect.width - GAP
      : side === "right"
        ? anchor.right + GAP
        : anchor.left + (anchor.width - tipRect.width) / 2;
    const clampedLeft = Math.max(
      VIEWPORT_PADDING,
      Math.min(vw - tipRect.width - VIEWPORT_PADDING, left)
    );

    setCoords({ left: clampedLeft, top: clampedTop, ready: true });
  }, [anchor, content, mounted, open, side]);

  const childProps = children.props;
  const activeTooltipId =
    open && !disabled && content !== null && content !== undefined && content !== ""
      ? tooltipId
      : undefined;
  // Both branches gate on the element that actually holds keyboard focus matching :focus-visible.
  const focusShowsTooltip = (target: EventTarget | null) =>
    target instanceof Element && target.matches(":focus-visible");
  const trigger = wrapperClassName ? (
    <span
      className={wrapperClassName}
      onMouseEnter={(e) => scheduleShow(e.currentTarget)}
      onMouseLeave={() => hide()}
      onFocus={(e) => {
        if (focusShowsTooltip(e.target)) {
          scheduleShow(e.currentTarget);
        }
      }}
      onBlur={() => hide()}
      onPointerDown={() => hide()}
    >
      {React.cloneElement(children, {
        "aria-describedby": childProps["aria-describedby"] || activeTooltipId,
      })}
    </span>
  ) : (
    React.cloneElement(children, {
      "aria-describedby": childProps["aria-describedby"] || activeTooltipId,
      onMouseEnter: (e) => {
        childProps.onMouseEnter?.(e);
        scheduleShow(e.currentTarget);
      },
      onMouseLeave: (e) => {
        childProps.onMouseLeave?.(e);
        hide();
      },
      onFocus: (e) => {
        childProps.onFocus?.(e);
        if (focusShowsTooltip(e.target)) {
          scheduleShow(e.currentTarget);
        }
      },
      onBlur: (e) => {
        childProps.onBlur?.(e);
        hide();
      },
      onPointerDown: (e) => {
        childProps.onPointerDown?.(e);
        hide();
      },
    })
  );

  const visible = open && coords.ready;

  return (
    <>
      {trigger}
      {mounted &&
        !disabled &&
        content !== null &&
        content !== undefined &&
        content !== "" &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            style={{
              left: coords.left,
              top: coords.top,
              transform: nudgeTransform(side, visible),
            }}
            className={`pragent-tooltip pointer-events-none fixed z-[120] max-w-[min(300px,calc(100vw-16px))] border px-2.5 py-1.5 text-[12px] text-tx-primary [overflow-wrap:anywhere] transition-[opacity,transform] duration-[var(--ui-dur-fast)] ease-[var(--ui-ease-out)] ${
              visible ? "opacity-100" : "opacity-0"
            }`}
          >
            {content}
          </div>,
          document.body
        )}
    </>
  );
};
