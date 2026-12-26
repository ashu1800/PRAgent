import React, { useEffect, useRef, useState } from "react";
import { durations } from "@/lib/motionTokens";
import { useValueSwap } from "@/lib/useValueSwap";

/**
 * Rolling counter / summary text that slides changed digit characters vertically
 * (`dsh-roll-digit-exit` / `dsh-roll-digit-enter`).
 */
export const RollingSummaryText: React.FC<{
  text: string;
  className?: string;
}> = ({ text, className = "" }) => {
  const { previous, gen } = useValueSwap(text, durations.standard);
  if (previous === null) {
    return <span className={`whitespace-nowrap ${className}`}>{text}</span>;
  }

  // Diff common prefix and common suffix so digits roll cleanly without shifting surrounding words.
  const a = previous;
  const b = text;
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const head = b.slice(0, prefix);
  const oldMid = a.slice(prefix, a.length - suffix);
  const newMid = b.slice(prefix, b.length - suffix);
  const tail = b.slice(b.length - suffix);

  // Only roll short numeric/counter tokens vertically; full-phrase swaps overlap awkwardly under `inset-0`.
  if (oldMid.length > 12 || newMid.length > 12 || oldMid.includes("\n") || newMid.includes("\n")) {
    return <span className={`whitespace-nowrap ${className}`}>{text}</span>;
  }

  return (
    <span className={`whitespace-nowrap ${className}`}>
      {head}
      <span
        key={gen}
        className="relative inline-grid min-w-0 items-baseline overflow-hidden align-baseline"
      >
        {oldMid ? (
          <span
            aria-hidden="true"
            className="dsh-roll-digit-exit pointer-events-none col-start-1 row-start-1 inline-block whitespace-nowrap"
          >
            {oldMid}
          </span>
        ) : null}
        <span className="dsh-roll-digit-enter col-start-1 row-start-1 inline-block whitespace-nowrap">
          {newMid || "\u200b"}
        </span>
      </span>
      {tail}
    </span>
  );
};

/** Per-digit 3D roll; exported for live line counters outside the diff stat. */
export const FlipNumber: React.FC<{
  prefix: string;
  value: number;
  className?: string;
}> = ({ prefix, value, className = "" }) => {
  const formatted = `${prefix}${value}`;
  const { previous, gen } = useValueSwap(formatted, durations.standard);
  const prevFormatted = previous ?? formatted;
  const chars = formatted.split("");
  const prevChars = prevFormatted.split("");
  const offset = chars.length - prevChars.length;

  return (
    <span className={className}>
      {chars.map((ch, idx) => {
        const prevIdx = idx - offset;
        const oldCh = prevIdx >= 0 && prevIdx < prevChars.length ? prevChars[prevIdx] : "";
        const changed = gen > 0 && oldCh !== ch && oldCh !== "" && prevFormatted !== formatted;
        if (!changed || !/\d/.test(ch)) {
          return <span key={`${idx}-${ch}`}>{ch}</span>;
        }
        return (
          <span key={`${idx}-${gen}`} className="dsh-file-roll-digit">
            <span aria-hidden="true" className="dsh-file-roll-out">
              {oldCh}
            </span>
            <span className="dsh-file-roll-in">{ch}</span>
          </span>
        );
      })}
    </span>
  );
};

/**
 * 3D flip digit counter for diff line counts (`+N -M`).
 */
export const FlipDiffDigits: React.FC<{
  added?: number;
  removed?: number;
  className?: string;
}> = ({ added = 0, removed = 0, className = "" }) => {
  if (added <= 0 && removed <= 0) return null;
  return (
    <span className={`pragent-diff-stat ${className}`}>
      {added > 0 && (
        <FlipNumber prefix="+" value={added} className="text-[var(--diff-add-ink)] font-medium" />
      )}
      {removed > 0 && (
        <FlipNumber prefix="-" value={removed} className="text-[var(--diff-del-ink)] font-medium" />
      )}
    </span>
  );
};

/**
 * Soft blur + nudge vertical swap for changing verb/status labels.
 */
export const SwappingText: React.FC<{
  text: string;
  className?: string;
}> = ({ text, className = "" }) => {
  const { previous, gen } = useValueSwap(text, durations.standard);
  return (
    <span className={`relative inline-flex items-center overflow-hidden ${className}`}>
      {previous !== null && (
        <span
          key={`out-${gen}`}
          aria-hidden="true"
          className="dsh-swap-out pointer-events-none absolute inset-0 inline-flex items-center overflow-hidden text-ellipsis whitespace-nowrap"
        >
          {previous}
        </span>
      )}
      <span
        key={`in-${gen}`}
        className={
          gen > 0
            ? "dsh-swap-in inline-flex items-center overflow-hidden text-ellipsis whitespace-nowrap"
            : "inline-flex items-center overflow-hidden text-ellipsis whitespace-nowrap"
        }
      >
        {text}
      </span>
    </span>
  );
};

/**
 * Sweeping highlight band rendered over active status text (`.dsh-sweep-band`).
 */
export const TextShimmer: React.FC<{
  active: boolean;
  shimmerText: string;
  className?: string;
  children: React.ReactNode;
}> = ({ active, shimmerText, className = "", children }) => {
  const [swapping, setSwapping] = useState(false);
  const prevTextRef = useRef(shimmerText);
  useEffect(() => {
    if (prevTextRef.current === shimmerText) return;
    prevTextRef.current = shimmerText;
    setSwapping(true);
    const timer = window.setTimeout(() => setSwapping(false), durations.standard);
    return () => window.clearTimeout(timer);
  }, [shimmerText]);

  if (!active || !shimmerText) {
    return <span className={className}>{children}</span>;
  }

  return (
    <span className={`relative inline-block max-w-full overflow-hidden align-bottom ${className}`}>
      {children}
      <span
        aria-hidden="true"
        className={`dsh-sweep-band transition-opacity duration-[var(--ui-dur-fast)] ${
          swapping ? "opacity-0" : "opacity-100"
        }`}
      >
        <span className="dsh-sweep-glyphs">{shimmerText}</span>
      </span>
    </span>
  );
};

/**
 * Dual-layout process list wrapper (`column` card with top/bottom scroll fades + auto-follow,
 * or `flat` left-ruled timeline). Shared by `ProcessSegmentRow` and `ToolCallGroup`.
 */
export const ProcessColumnContainer: React.FC<{
  layout: "column" | "flat";
  open: boolean;
  running: boolean;
  itemCount: number;
  children: React.ReactNode;
}> = ({ layout, open, running, itemCount, children }) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const autoFollowRef = useRef(true);
  const [scrollEdges, setScrollEdges] = useState<{ up: boolean; down: boolean }>({
    up: false,
    down: false,
  });

  const syncEdges = () => {
    const el = scrollRef.current;
    if (!el) return;
    const up = el.scrollTop > 4;
    const down = el.scrollTop + el.clientHeight < el.scrollHeight - 4;
    setScrollEdges((prev) =>
      prev.up === up && prev.down === down ? prev : { up, down }
    );
  };

  useEffect(() => {
    if (open) {
      autoFollowRef.current = true;
    }
  }, [open]);

  useEffect(() => {
    if (!open || layout !== "column") return;
    const el = scrollRef.current;
    if (!el) return;
    if (running && autoFollowRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    syncEdges();
  }, [open, layout, running, itemCount]);

  useEffect(() => {
    if (!open || layout !== "column") return;
    const el = scrollRef.current;
    const inner = innerRef.current;
    if (!el || !inner || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (running && autoFollowRef.current) {
        el.scrollTop = el.scrollHeight;
      }
      syncEdges();
    });
    ro.observe(inner);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, layout, running]);

  if (layout === "flat") {
    return (
      <div className="mt-1 mb-1 ml-[10px] pl-3 border-l border-bd-subtle flex flex-col gap-0.5">
        {children}
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      onScroll={() => {
        const el = scrollRef.current;
        if (!el) return;
        const nearBottom = el.scrollHeight - (el.scrollTop + el.clientHeight) <= 16;
        autoFollowRef.current = nearBottom;
        syncEdges();
      }}
      data-scroll-up={scrollEdges.up ? "true" : undefined}
      data-scroll-down={scrollEdges.down ? "true" : undefined}
      data-has-rail={itemCount > 1 ? "true" : undefined}
      className="dsh-process-column-body mt-1.5 mb-1.5"
    >
      <div ref={innerRef} className="flex flex-col">
        {children}
      </div>
    </div>
  );
};
