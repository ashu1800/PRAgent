import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Atom, ChevronUp } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { markUserLayoutIntent } from "@/lib/layoutIntent";
import { extractThinkingPreview, formatThinkingDuration } from "@/lib/agentHelpers";
import { useSmoothStreamText } from "@/lib/useSmoothStreamText";
import { Collapse } from "@/components/ui/Collapse";

interface ThinkingBlockProps {
  thinking: string;
  isStreaming?: boolean;
  /** Epoch timestamp (ms) when this thinking block began streaming. */
  startedAt?: number;
  /** Recorded total thinking duration (ms) once thinking finished. */
  durationMs?: number;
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
  ({ thinking, isStreaming = false, startedAt, durationMs }) => {
    // Default expanded while streaming; automatically collapsed once completed.
    const [expanded, setExpanded] = useState(isStreaming);
    const [manualScrollMode, setManualScrollMode] = useState(false);
    const [scrolledFromTop, setScrolledFromTop] = useState(false);
    const [nowMs, setNowMs] = useState(() => Date.now());

    const wasStreaming = useRef(isStreaming);
    const scrollRef = useRef<HTMLDivElement>(null);

    const { t, locale } = useI18n();
    const renderedThinking = useSmoothStreamText(thinking, isStreaming);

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
      if (isStreaming && !manualScrollMode) {
        el.scrollTop = el.scrollHeight;
      }
      setScrolledFromTop(el.scrollTop > 2);
    }, [renderedThinking, thinking, isStreaming, expanded, manualScrollMode]);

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

    // The preview only needs the last line when collapsed; skip extracting it while expanded.
    const previewText = useMemo(
      () => (expanded ? "" : extractThinkingPreview(thinking)),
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
      <div className="my-0.5 flex flex-col">
        <button
          type="button"
          onClick={toggleExpanded}
          aria-expanded={expanded}
          className={`group flex items-center gap-1.5 w-full py-0.5 px-1 -mx-1 rounded-lg text-[13px] leading-[22px] text-left hover:bg-hover transition-colors self-start cursor-pointer ${
            isStreaming && expanded ? "text-tx-primary" : "text-tx-tertiary hover:text-tx-secondary"
          }`}
        >
          {expanded ? (
            <ChevronUp className="w-3.5 h-3.5 shrink-0 text-tx-muted" />
          ) : (
            <Atom className="w-3.5 h-3.5 shrink-0 text-tx-muted" />
          )}
          <span className="shrink-0">{headerTitle}</span>
          {!expanded && previewText && (
            <>
              <span className="text-tx-muted shrink-0">·</span>
              <span className="truncate text-tx-tertiary">{previewText}</span>
            </>
          )}
        </button>

        <Collapse open={expanded}>
          <div className="mt-0.5 flex flex-col">
            <button
              type="button"
              onClick={toggleExpanded}
              aria-expanded={expanded}
              className="flex items-center gap-1.5 pl-5 py-0.5 text-[12px] leading-[20px] text-tx-muted hover:text-tx-secondary transition-colors self-start cursor-pointer"
            >
              <ChevronUp className="w-3 h-3 shrink-0" />
              <span>{t("thinking.label")}</span>
            </button>

            <div
              ref={scrollRef}
              onScroll={handleScroll}
              data-scrolled-top={scrolledFromTop ? "true" : "false"}
              className="dsh-thinking-scroll pl-5 pr-2 mt-0.5 max-h-[260px] overflow-y-auto overscroll-contain text-[13px] leading-[1.65] text-tx-secondary whitespace-pre-wrap break-words [overflow-anchor:none]"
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
