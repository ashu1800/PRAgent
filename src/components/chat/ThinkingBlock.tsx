import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Atom, ChevronUp } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { markUserLayoutIntent } from "@/lib/layoutIntent";
import { isMotionReduced } from "@/lib/motion";
import { extractThinkingPreview, formatThinkingDuration } from "@/lib/agentHelpers";
import { useSmoothStreamText } from "@/lib/useSmoothStreamText";
import { useAppStore } from "@/stores/useAppStore";
import { Collapse } from "@/components/ui/Collapse";
import { TextShimmer } from "@/components/chat/MotionPrimitives";

interface ThinkingBlockProps {
  thinking: string;
  isStreaming?: boolean;
  /** Epoch timestamp (ms) when this thinking block began streaming. */
  startedAt?: number;
  /** Recorded total thinking duration (ms) once thinking finished. */
  durationMs?: number;
  /** Render inside a process-column card row. */
  inProcessColumn?: boolean;
}

/**
 * Extract the first line of the latest completed paragraph (`\n\n`-delimited)
 * without markdown emphasis, matching DSH `ReasoningRow.latestCompletedParagraphFirstLine`.
 */
function latestCompletedParagraphFirstLine(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  const lastDouble = normalized.lastIndexOf("\n\n");
  if (lastDouble === -1) {
    return extractThinkingPreview(normalized);
  }
  const completedPart = normalized.slice(0, lastDouble).trimEnd();
  if (!completedPart) {
    return extractThinkingPreview(normalized);
  }
  const paragraphs = completedPart.split(/\n{2,}/);
  for (let i = paragraphs.length - 1; i >= 0; i--) {
    const firstLine = paragraphs[i]
      .split("\n")[0]
      ?.replace(/\*\*/g, "")
      .replace(/^[#>*\-\s]+/, "")
      .trim();
    if (firstLine) return firstLine;
  }
  return extractThinkingPreview(normalized);
}

const DeepThinkingGlyph: React.FC<{ className?: string }> = ({ className = "w-3.5 h-3.5" }) => (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.45}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M2.5 5.5 7.5 3l3.2 3.2L13.5 5l-2 5.2-4.8 2.8-2.4-2.4z" />
    <path d="M7.5 3v4.8l3.2-1.6" />
  </svg>
);

export const ThinkingBlock: React.FC<ThinkingBlockProps> = memo(
  ({ thinking, isStreaming = false, startedAt, durationMs, inProcessColumn = false }) => {
    // Default expanded while streaming; automatically collapsed once completed.
    const [expanded, setExpanded] = useState(isStreaming);
    // Keep the collapsed summary hidden until the close animation finishes so the
    // expanded and collapsed headers never render at the same time.
    const [contentSettled, setContentSettled] = useState(!isStreaming);
    const [manualScrollMode, setManualScrollMode] = useState(false);
    const [scrolledFromTop, setScrolledFromTop] = useState(false);
    const [nowMs, setNowMs] = useState(() => Date.now());

    const reasoningStepped = useAppStore((s) => s.experience.reasoningStepped);
    useEffect(() => {
      // Covers both user opens and the automatic expand when streaming starts.
      if (expanded) setContentSettled(false);
    }, [expanded]);

    const wasStreaming = useRef(isStreaming);
    const scrollRef = useRef<HTMLDivElement>(null);
    const manualScrollModeRef = useRef(false);
    const programmaticScrollTopRef = useRef<number | null>(null);
    const programmaticScrollUntilRef = useRef(0);
    const lastScrollTopRef = useRef(0);
    const scrollRafRef = useRef<number | null>(null);

    const { t, locale } = useI18n();
    const renderedThinking = useSmoothStreamText(thinking, isStreaming);
    const useSteppedWindow =
      isStreaming && expanded && reasoningStepped && !isMotionReduced() && !manualScrollMode;

    const setManualPaused = (paused: boolean) => {
      manualScrollModeRef.current = paused;
      setManualScrollMode((prev) => (prev === paused ? prev : paused));
    };

    const writeScrollTopProgrammatically = (el: HTMLElement, nextTop: number) => {
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      const clamped = Math.max(0, Math.min(nextTop, maxTop));
      programmaticScrollTopRef.current = clamped;
      programmaticScrollUntilRef.current = performance.now() + 250;
      lastScrollTopRef.current = clamped;
      el.scrollTop = clamped;
      setScrolledFromTop((prev) => (prev === (clamped > 2) ? prev : clamped > 2));
    };

    useLayoutEffect(() => {
      if (isStreaming && !wasStreaming.current) {
        setManualPaused(false);
        programmaticScrollTopRef.current = null;
        lastScrollTopRef.current = 0;
        setScrolledFromTop(false);
        setExpanded(true);
      } else if (!isStreaming && wasStreaming.current) {
        if (scrollRafRef.current !== null) {
          cancelAnimationFrame(scrollRafRef.current);
          scrollRafRef.current = null;
        }
        setManualPaused(false);
        programmaticScrollTopRef.current = null;
        lastScrollTopRef.current = 0;
        setScrolledFromTop(false);
        setExpanded(false);
      }
      wasStreaming.current = isStreaming;
    }, [isStreaming]);

    useEffect(() => {
      if (!isStreaming) return;
      setNowMs(Date.now());
      const timer = window.setInterval(() => setNowMs(Date.now()), 250);
      return () => window.clearInterval(timer);
    }, [isStreaming]);

    // Auto-follow live reasoning output to the bottom unless the user scrolled up to read.
    // Instant mode pins directly; stepped mode smoothly glides to maxOffset without ever lagging behind.
    useLayoutEffect(() => {
      const el = scrollRef.current;
      if (!el || !expanded) return;

      if (!isStreaming || manualScrollModeRef.current) {
        if (scrollRafRef.current !== null) {
          cancelAnimationFrame(scrollRafRef.current);
          scrollRafRef.current = null;
        }
        setScrolledFromTop((prev) => (prev === (el.scrollTop > 2) ? prev : el.scrollTop > 2));
        return;
      }

      const maxOffset = Math.max(0, el.scrollHeight - el.clientHeight);
      if (!useSteppedWindow) {
        if (scrollRafRef.current !== null) {
          cancelAnimationFrame(scrollRafRef.current);
          scrollRafRef.current = null;
        }
        writeScrollTopProgrammatically(el, maxOffset);
        return;
      }

      if (maxOffset - el.scrollTop <= 1.5) {
        if (maxOffset > el.scrollTop) {
          writeScrollTopProgrammatically(el, maxOffset);
        }
        return;
      }

      if (scrollRafRef.current !== null) return;

      let lastTs = performance.now();
      const stepFrame = (now: number) => {
        const node = scrollRef.current;
        if (!node || !expanded || !isStreaming || manualScrollModeRef.current) {
          scrollRafRef.current = null;
          return;
        }
        const dt = Math.min(64, Math.max(8, now - lastTs));
        lastTs = now;
        const target = Math.max(0, node.scrollHeight - node.clientHeight);
        const gap = target - node.scrollTop;
        if (gap <= 1.5) {
          if (gap > 0) {
            writeScrollTopProgrammatically(node, target);
          }
          scrollRafRef.current = null;
          return;
        }
        // Exponential catch-up keeps fast bursts glued near the latest line with smooth gliding motion.
        const step = Math.max(2, gap * (1 - Math.exp(-dt / 80)));
        writeScrollTopProgrammatically(node, Math.min(target, node.scrollTop + step));
        scrollRafRef.current = requestAnimationFrame(stepFrame);
      };

      scrollRafRef.current = requestAnimationFrame(stepFrame);
    }, [renderedThinking, thinking, isStreaming, expanded, manualScrollMode, useSteppedWindow]);

    useEffect(() => {
      return () => {
        if (scrollRafRef.current !== null) {
          cancelAnimationFrame(scrollRafRef.current);
          scrollRafRef.current = null;
        }
      };
    }, []);

    const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
      if (!isStreaming) return;
      const el = e.currentTarget;
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (maxTop <= 4) return;
      if (e.deltaY < -0.5 && el.scrollTop > 0) {
        if (scrollRafRef.current !== null) {
          cancelAnimationFrame(scrollRafRef.current);
          scrollRafRef.current = null;
        }
        programmaticScrollTopRef.current = null;
        setManualPaused(true);
      }
    };

    const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
      const el = e.currentTarget;
      const curTop = el.scrollTop;
      const prevTop = lastScrollTopRef.current;
      lastScrollTopRef.current = curTop;
      setScrolledFromTop((prev) => (prev === (curTop > 2) ? prev : curTop > 2));
      if (!isStreaming) return;

      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      const distFromBottom = maxTop - curTop;
      if (distFromBottom <= 16) {
        if (manualScrollModeRef.current) setManualPaused(false);
        return;
      }

      // Programmatic tracking never scrolls upward, so any decrease in scrollTop is a user scroll.
      if (curTop < prevTop - 1) {
        if (scrollRafRef.current !== null) {
          cancelAnimationFrame(scrollRafRef.current);
          scrollRafRef.current = null;
        }
        programmaticScrollTopRef.current = null;
        if (!manualScrollModeRef.current) setManualPaused(true);
        return;
      }

      const withinProgrammaticWindow =
        programmaticScrollTopRef.current !== null &&
        performance.now() <= programmaticScrollUntilRef.current &&
        Math.abs(curTop - programmaticScrollTopRef.current) <= 6;

      if (!withinProgrammaticWindow && !manualScrollModeRef.current) {
        setManualPaused(true);
      }
    };

    // Prefer the latest completed paragraph heading while streaming/collapsed.
    const previewText = useMemo(
      () => (expanded ? "" : latestCompletedParagraphFirstLine(thinking)),
      [thinking, expanded]
    );

    if (!thinking.trim() && !isStreaming) return null;

    const visibleText = isStreaming ? renderedThinking : thinking;
    const displayedCount = visibleText.length;
    const liveElapsedMs = isStreaming
      ? startedAt !== undefined
        ? Math.max(0, nowMs - startedAt)
        : 0
      : durationMs;

    const headerTitle = isStreaming
      ? t("thinking.analyzing")
      : durationMs !== undefined
        ? t("thinking.doneTimed", { duration: formatThinkingDuration(durationMs, locale) })
        : t("thinking.done", { count: displayedCount });

    const toggleExpanded = () => {
      markUserLayoutIntent();
      const next = !expanded;
      if (next) setContentSettled(false);
      if (next) {
        lastScrollTopRef.current = 0;
        programmaticScrollTopRef.current = null;
        programmaticScrollUntilRef.current = 0;
        manualScrollModeRef.current = false;
        setManualScrollMode(false);
      }
      setExpanded(next);
    };

    // Expanded flat rows show a single header above the content; the collapsed row
    // keeps the summary + preview. Process-column rows always keep the outer header.
    const showSummaryHeader = inProcessColumn || (!expanded && contentSettled);

    return (
      <div className={inProcessColumn ? "flex flex-col" : "my-0.5 flex flex-col"}>
        {showSummaryHeader && (
          <button
            type="button"
            onClick={toggleExpanded}
            aria-expanded={expanded}
            className={`group flex items-center gap-1.5 w-full text-[13px] text-left transition-colors self-start cursor-pointer ${
              inProcessColumn
                ? "min-h-[36px] py-1.5 px-0 mx-0 rounded-none"
                : "py-0.5 px-1 -mx-1 rounded-lg leading-[22px] hover:bg-hover"
            } ${
              isStreaming && expanded ? "text-tx-primary" : "text-tx-tertiary hover:text-tx-secondary"
            }`}
          >
            {(!inProcessColumn || isStreaming || expanded) && (
              expanded ? (
                <ChevronUp className="w-3.5 h-3.5 shrink-0 text-tx-muted" />
              ) : (
                <Atom className="w-3.5 h-3.5 shrink-0 text-tx-muted" />
              )
            )}
            <span className="shrink-0">
              <TextShimmer active={isStreaming} shimmerText={headerTitle}>
                {headerTitle}
              </TextShimmer>
            </span>
            {!expanded && previewText && (
              <>
                <span className="text-tx-muted shrink-0">·</span>
                <span className="truncate text-tx-tertiary">{previewText}</span>
              </>
            )}
          </button>
        )}

        <Collapse open={expanded} onExited={() => setContentSettled(true)}>
          <div className="mt-0.5 flex flex-col">
            {!inProcessColumn && (
              <button
                type="button"
                onClick={toggleExpanded}
                aria-expanded={expanded}
                className={`flex items-center gap-1.5 pl-5 py-0.5 text-[13px] leading-[22px] transition-colors self-start cursor-pointer ${
                  isStreaming
                    ? "text-tx-primary"
                    : "text-tx-tertiary hover:text-tx-secondary"
                }`}
              >
                <ChevronUp className="w-3.5 h-3.5 shrink-0 text-tx-muted" />
                <span className="shrink-0">
                  <TextShimmer active={isStreaming} shimmerText={headerTitle}>
                    {headerTitle}
                  </TextShimmer>
                </span>
              </button>
            )}

            <div
              ref={scrollRef}
              onWheel={handleWheel}
              onScroll={handleScroll}
              data-scrolled-top={scrolledFromTop ? "true" : "false"}
              data-capped={inProcessColumn ? "true" : undefined}
              className={`dsh-thinking-scroll max-h-[260px] overflow-y-auto overscroll-contain ${
                inProcessColumn ? "pl-1 pr-2" : "pl-5 pr-2"
              } mt-0.5 text-[13px] leading-[1.65] text-tx-secondary whitespace-pre-wrap break-words [overflow-anchor:none]`}
            >
              {visibleText || "..."}
              {isStreaming && visibleText.length > 0 && (
                <span
                  aria-hidden="true"
                  className="inline-block w-1.5 h-3.5 ml-0.5 -mb-0.5 rounded-[1px] bg-accent/65 animate-pulse"
                />
              )}
            </div>
          </div>
        </Collapse>

        <Collapse open={isStreaming}>
          <div className="mt-1.5 border-t-[0.5px] border-bd-subtle pt-1.5 flex items-center gap-1.5 text-[13px] leading-[22px] text-accent tabular-nums">
            <DeepThinkingGlyph className="w-3.5 h-3.5 shrink-0" />
            <span>
              {t("thinking.deepExploring", {
                duration: formatThinkingDuration(liveElapsedMs ?? 0, locale),
              })}
            </span>
          </div>
        </Collapse>
      </div>
    );
  }
);
