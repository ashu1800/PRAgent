import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Atom, ChevronUp } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { markUserLayoutIntent } from "@/lib/layoutIntent";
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
    const [manualScrollMode, setManualScrollMode] = useState(false);
    const [scrolledFromTop, setScrolledFromTop] = useState(false);
    const [nowMs, setNowMs] = useState(() => Date.now());

    const reasoningStepped = useAppStore((s) => s.experience.reasoningStepped);
    const wasStreaming = useRef(isStreaming);
    const scrollRef = useRef<HTMLDivElement>(null);

    const { t, locale } = useI18n();
    const renderedThinking = useSmoothStreamText(thinking, isStreaming);
    const useSteppedWindow = isStreaming && expanded && reasoningStepped && !manualScrollMode;

    useLayoutEffect(() => {
      if (isStreaming && !wasStreaming.current) {
        setManualScrollMode(false);
        setScrolledFromTop(false);
        setExpanded(true);
      } else if (!isStreaming && wasStreaming.current) {
        setManualScrollMode(false);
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

    useLayoutEffect(() => {
      const el = scrollRef.current;
      if (!el || !expanded) return;
      if (isStreaming && !manualScrollMode && !useSteppedWindow) {
        el.scrollTop = el.scrollHeight;
      }
      setScrolledFromTop(el.scrollTop > 2);
    }, [renderedThinking, thinking, isStreaming, expanded, manualScrollMode, useSteppedWindow]);

    // DSH 840ms 2-line stepped glide over native scrollTop (keeps wheel scrolling + DOM cap intact).
    useEffect(() => {
      if (!useSteppedWindow) return;
      const tick = () => {
        const outer = scrollRef.current;
        if (!outer) return;
        const maxOffset = Math.max(0, outer.scrollHeight - outer.clientHeight);
        if (maxOffset <= 4) return;
        const computedLine = parseFloat(window.getComputedStyle(outer).lineHeight || "21.45");
        const twoLines = Math.max(36, Math.round((Number.isFinite(computedLine) ? computedLine : 21.45) * 2));
        const nextTop = Math.min(maxOffset, outer.scrollTop + twoLines);
        if (nextTop > outer.scrollTop + 1) {
          outer.scrollTo({ top: nextTop, behavior: "smooth" });
        }
      };
      tick();
      const timer = window.setInterval(tick, 840);
      return () => window.clearInterval(timer);
    }, [useSteppedWindow]);

    const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
      const el = e.currentTarget;
      setScrolledFromTop(el.scrollTop > 2);
      if (!isStreaming) return;
      const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distFromBottom > 16) {
        if (!manualScrollMode) setManualScrollMode(true);
      } else if (manualScrollMode) {
        setManualScrollMode(false);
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
      setExpanded((prev) => {
        const next = !prev;
        if (next) {
          setManualScrollMode(false);
        }
        return next;
      });
    };

    return (
      <div className={inProcessColumn ? "flex flex-col" : "my-0.5 flex flex-col"}>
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

        <Collapse open={expanded}>
          <div className="mt-0.5 flex flex-col">
            {!inProcessColumn && (
              <button
                type="button"
                onClick={toggleExpanded}
                aria-expanded={expanded}
                className="flex items-center gap-1.5 pl-5 py-0.5 text-[12px] leading-[20px] text-tx-muted hover:text-tx-secondary transition-colors self-start cursor-pointer"
              >
                <ChevronUp className="w-3 h-3 shrink-0" />
                <span>{t("thinking.label")}</span>
              </button>
            )}

            <div
              ref={scrollRef}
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
