import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/lib/i18n";
import {
  PROGRESS_STATES,
  formatProgress,
  type ProgressParts,
  type ProgressStateKey,
} from "@/lib/timeline";
import type { TimelineTaskStatus } from "@/types/ipc";

const VIEWPORT_PADDING = 8;
const TOOLTIP_GAP = 6;

const PART_LABEL_KEYS: Record<
  ProgressStateKey,
  "tl.completedWork" | "tl.activeWork" | "tl.pendingWork" | "tl.blockedWork"
> = {
  done: "tl.completedWork",
  active: "tl.activeWork",
  pending: "tl.pendingWork",
  blocked: "tl.blockedWork",
};

const PART_COLORS: Record<ProgressStateKey, string> = {
  done: "bg-success",
  active: "bg-accent",
  pending: "bg-tx-muted/25",
  blocked: "bg-warning",
};

const STATUS_SINGLE_COLOR: Record<TimelineTaskStatus, string> = {
  done: "bg-success",
  active: "bg-accent",
  blocked: "bg-warning",
  paused: "bg-tx-tertiary/60",
  pending: "bg-tx-muted/40",
  retired: "bg-tx-muted/25",
};

interface SegmentedProgressProps {
  value: number;
  status: TimelineTaskStatus;
  label: string;
  decimals?: 0 | 1 | 2 | 3;
  parts?: ProgressParts;
  compact?: boolean;
}

export const SegmentedProgress: React.FC<SegmentedProgressProps> = ({
  value,
  status,
  label,
  decimals = 2,
  parts,
  compact = false,
}) => {
  const { t } = useI18n();
  const [hovered, setHovered] = useState<{ part: ProgressStateKey; expanded: boolean } | null>(
    null
  );
  const [dismissed, setDismissed] = useState(false);
  const [coords, setCoords] = useState<{ left: number; top: number; ready: boolean }>({
    left: 0,
    top: 0,
    ready: false,
  });
  const barRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);

  const segmented = parts !== undefined;

  useEffect(() => {
    if (!segmented && (hovered !== null || dismissed)) {
      setHovered(null);
      setDismissed(false);
      return;
    }
    if (hovered === null || hovered.expanded || !segmented || dismissed) return;
    const timer = window.setTimeout(() => {
      setHovered((curr) => (curr === hovered ? { ...curr, expanded: true } : curr));
    }, 500);
    return () => window.clearTimeout(timer);
  }, [hovered, segmented, dismissed]);

  const describe = (state: ProgressStateKey): string => {
    const part = parts?.[state];
    if (!part) return "";
    const percent =
      state === "done"
        ? formatProgress(part.fraction, decimals)
        : (part.fraction * 100).toFixed(decimals);
    return t(PART_LABEL_KEYS[state], { count: part.leaves, percent });
  };

  const breakdown = PROGRESS_STATES.map(describe).filter(Boolean).join("\n");
  const activePart = hovered ? parts?.[hovered.part] : undefined;
  const titles =
    activePart?.titles
      .slice(0, activePart.leaves > 6 ? 5 : 6)
      .map((title) => `- ${title.replace(/\s+/gu, " ").trim()}`) ?? [];
  if (activePart && activePart.leaves > 6) titles.push("- ...");

  const tooltip =
    hovered === null
      ? breakdown
      : [describe(hovered.part), ...(hovered.expanded ? titles : [])].filter(Boolean).join("\n");
  const tooltipOpen = segmented && hovered !== null && !dismissed && Boolean(tooltip);

  const clear = () => {
    setHovered(null);
    setDismissed(false);
  };

  useEffect(() => {
    if (!tooltipOpen) return;
    const hide = () => {
      setHovered(null);
      setDismissed(false);
    };
    // Keep the fixed-position tooltip from drifting away from its anchor while
    // the page or a scroll container moves underneath it.
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
    };
  }, [tooltipOpen]);

  useLayoutEffect(() => {
    if (!tooltipOpen || !tooltipRef.current || !barRef.current) return;
    const barRect = barRef.current.getBoundingClientRect();
    const tipRect = tooltipRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let top = barRect.top - tipRect.height - TOOLTIP_GAP;
    if (
      top < VIEWPORT_PADDING &&
      barRect.bottom + TOOLTIP_GAP + tipRect.height <= vh - VIEWPORT_PADDING
    ) {
      top = barRect.bottom + TOOLTIP_GAP;
    }
    const clampedTop = Math.max(
      VIEWPORT_PADDING,
      Math.min(Math.max(VIEWPORT_PADDING, vh - tipRect.height - VIEWPORT_PADDING), top)
    );
    const clampedLeft = Math.max(
      VIEWPORT_PADDING,
      Math.min(vw - tipRect.width - VIEWPORT_PADDING, barRect.left)
    );

    setCoords({ left: clampedLeft, top: clampedTop, ready: true });
  }, [tooltip, tooltipOpen]);

  return (
    <div className="w-full">
      <div
        ref={barRef}
        className={`pragent-progress-bar group/prog flex w-full items-center overflow-hidden rounded-full bg-[var(--ui-track)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-accent ${
          compact ? "h-1.5" : "h-2"
        }`}
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Number(formatProgress(value, decimals))}
        aria-valuetext={
          parts === undefined
            ? `${formatProgress(value, decimals)}%`
            : `${formatProgress(value, decimals)}% · ${breakdown.replace(/\n/g, ", ")}`
        }
        tabIndex={parts === undefined ? undefined : 0}
        onMouseLeave={clear}
        onBlur={clear}
        onFocus={() => {
          if (!parts) return;
          setDismissed(false);
          const first = PROGRESS_STATES.find((s) => (parts[s]?.fraction ?? 0) > 0);
          if (first) setHovered({ part: first, expanded: false });
        }}
        onKeyDown={(e) => {
          if (!segmented) return;
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setHovered(null);
            setDismissed(true);
            return;
          }
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          const visible = PROGRESS_STATES.filter((s) => (parts?.[s]?.fraction ?? 0) > 0);
          if (visible.length === 0) return;
          e.preventDefault();
          setDismissed(false);
          const current = hovered ? visible.indexOf(hovered.part) : -1;
          const dir = e.key === "ArrowRight" ? 1 : -1;
          const idx =
            current < 0
              ? dir === 1
                ? 0
                : visible.length - 1
              : (current + dir + visible.length) % visible.length;
          setHovered({ part: visible[idx], expanded: false });
        }}
      >
        {parts === undefined ? (
          <span
            className={`pragent-progress-part h-full rounded-full transition-all duration-300 ${STATUS_SINGLE_COLOR[status]}`}
            style={{ width: `${Math.max(0, Math.min(1, value)) * 100}%` }}
          />
        ) : (
          PROGRESS_STATES.map((state) => {
            const frac = parts[state].fraction;
            if (frac <= 0) return null;
            const isActivePart = hovered?.part === state;
            return (
              <span
                key={state}
                data-part={state}
                aria-hidden="true"
                onMouseEnter={() => {
                  setDismissed(false);
                  setHovered({ part: state, expanded: false });
                }}
                className={`pragent-progress-part h-full transition-all duration-300 ${PART_COLORS[state]} ${
                  state === "active" && status === "active" ? "animate-pulse" : ""
                } ${hovered && !isActivePart ? "opacity-65" : ""}`}
                style={{ width: `${frac * 100}%` }}
              />
            );
          })
        )}
      </div>
      {tooltipOpen && typeof document !== "undefined" &&
        createPortal(
          <div
            ref={tooltipRef}
            role="tooltip"
            style={{ left: coords.left, top: coords.top }}
            className={`pragent-tooltip pointer-events-none fixed z-[120] max-w-xs whitespace-pre-line rounded-lg border border-bd-strong bg-elevated px-2.5 py-1.5 text-[11px] text-tx-primary dsw-shadow-popover transition-opacity duration-100 ${
              coords.ready ? "opacity-100" : "opacity-0"
            }`}
          >
            {tooltip}
          </div>,
          document.body
        )}
    </div>
  );
};
