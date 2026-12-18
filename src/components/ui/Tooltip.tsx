import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type TooltipSide = "top" | "bottom" | "left";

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

export const Tooltip: React.FC<TooltipProps> = ({
  content,
  side = "top",
  delayMs = 220,
  disabled = false,
  wrapperClassName,
  children,
}) => {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number; ready: boolean }>({
    left: 0,
    top: 0,
    ready: false,
  });
  const timerRef = useRef<number | null>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const tooltipId = useId();

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    clearTimer();
    setOpen(false);
    setAnchor(null);
    setCoords((prev) => (prev.ready ? { ...prev, ready: false } : prev));
  }, [clearTimer]);

  const scheduleShow = useCallback(
    (el: HTMLElement) => {
      if (disabled || content === null || content === undefined || content === "") return;
      const rect = el.getBoundingClientRect();
      clearTimer();
      setAnchor({
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      });
      if (delayMs <= 0) {
        setOpen(true);
      } else {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setOpen(true);
        }, delayMs);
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
    const onScrollOrResize = () => hide();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
    };
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [anchor, hide, open]);

  useLayoutEffect(() => {
    if (!open || !anchor || !tooltipRef.current) return;
    const tipRect = tooltipRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let top =
      side === "top" ? anchor.top - tipRect.height - GAP : anchor.bottom + GAP;
    if (side === "left") {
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
      : anchor.left + (anchor.width - tipRect.width) / 2;
    const clampedLeft = Math.max(
      VIEWPORT_PADDING,
      Math.min(vw - tipRect.width - VIEWPORT_PADDING, left)
    );

    setCoords({ left: clampedLeft, top: clampedTop, ready: true });
  }, [anchor, content, open, side]);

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

  return (
    <>
      {trigger}
      {open &&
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
            style={{ left: coords.left, top: coords.top }}
            className={`pragent-tooltip pointer-events-none fixed z-[120] max-w-[min(300px,calc(100vw-16px))] rounded-[8px] border border-bd-strong bg-elevated px-2.5 py-1.5 text-[12px] leading-[1.45] text-tx-primary [overflow-wrap:anywhere] dsw-shadow-popover transition-opacity duration-100 ${
              coords.ready ? "opacity-100" : "opacity-0"
            }`}
          >
            {content}
          </div>,
          document.body
        )}
    </>
  );
};
