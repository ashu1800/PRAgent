import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { PalettePreset } from "@/lib/experiencePrefs";
import { copyWithFeedback } from "@/lib/actionFeedback";
import { markUserLayoutIntent } from "@/lib/layoutIntent";
import { useReducedEffects } from "@/lib/useMotionEnabled";
import { extractThinkingPreview, formatThinkingDuration } from "@/lib/agentHelpers";
import { useSmoothStreamText } from "@/lib/useSmoothStreamText";
import { useAppStore } from "@/stores/useAppStore";
import { CommandTarget } from "./commandTarget";
import { Collapse } from "@/components/ui/Collapse";
import { CopyCheckIcon } from "@/components/ui/CopyFeedback";
import { TextShimmer } from "@/components/chat/MotionPrimitives";

interface ThinkingBlockProps {
  thinkingKey?: string;
  thinking: string;
  isStreaming?: boolean;
  /** Epoch timestamp (ms) when this thinking block began streaming. */
  startedAt?: number;
  /** Recorded total thinking duration (ms) once thinking finished. */
  durationMs?: number;
  /** Render inside a process-column card row. */
  inProcessColumn?: boolean;
  /** Hide the thinking block's own header when a parent ProcessSegmentRow already hosts its live label. */
  suppressHeader?: boolean;
  /** Keep content expanded during parent Collapse exit so only one height transition runs. */
  holdExpanded?: boolean;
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

const PaletteThinkingGlyph: React.FC<{
  palettePreset: PalettePreset;
  className?: string;
}> = ({ palettePreset, className = "w-3.5 h-3.5" }) => {
  if (palettePreset === "deepseek") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="M8 2.2 13 5.1v5.8L8 13.8 3 10.9V5.1L8 2.2Z" />
        <circle cx="8" cy="8" r="1.6" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (palettePreset === "aurora") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="M8 2.2c.55 2.75 1.85 4.05 4.6 4.6-2.75.55-4.05 1.85-4.6 4.6-.55-2.75-1.85-4.05-4.6-4.6 2.75-.55 4.05-1.85 4.6-4.6Z" />
        <path d="M12.6 11.4v2.2M11.5 12.5h2.2" />
      </svg>
    );
  }
  if (palettePreset === "forest") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="M8 13.5V7.5M8 7.5C8 4.6 10.2 3 13 3c0 2.8-1.6 5-5 5ZM8 9.2C8 6.8 6 5.4 3.4 5.4c0 2.4 1.4 4.2 4.6 4.2" />
      </svg>
    );
  }
  if (palettePreset === "dusk") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="M9.6 2.8a5.2 5.2 0 1 0 3.6 8.8A4.2 4.2 0 0 1 9.6 2.8Z" />
        <path d="M11.6 4.2v2.2M10.5 5.3h2.2" />
      </svg>
    );
  }
  if (palettePreset === "rose") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="M8 2.4 12.6 7 8 13.6 3.4 7 8 2.4Z" />
        <path d="M3.4 7h9.2M8 2.4 6.1 7 8 13.6 9.9 7 8 2.4" />
      </svg>
    );
  }
  return (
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
};

export const ThinkingBlock: React.FC<ThinkingBlockProps> = memo(
  ({
    thinkingKey,
    thinking,
    isStreaming = false,
    startedAt,
    durationMs,
    inProcessColumn = false,
    suppressHeader = false,
    holdExpanded = false,
  }) => {
    // Default expanded while streaming; automatically collapsed once completed.
    const target = React.useContext(CommandTarget);
    const locating = !!thinkingKey && target?.thinkingKey === thinkingKey;
    const [expanded, setExpanded] = useState(isStreaming);
    const [manualScrollMode, setManualScrollMode] = useState(false);
    const [scrolledFromTop, setScrolledFromTop] = useState(false);
    const [copiedThinking, setCopiedThinking] = useState(false);
    const [nowMs, setNowMs] = useState(() => Date.now());

    const palettePreset = useAppStore((s) => s.experience.palettePreset);
    const reasoningStepped = useAppStore((s) => s.experience.reasoningStepped);

    const wasStreaming = useRef(isStreaming);
    const scrollRef = useRef<HTMLDivElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const manualScrollModeRef = useRef(false);
    const programmaticScrollTopRef = useRef<number | null>(null);
    const programmaticScrollUntilRef = useRef(0);
    const lastScrollTopRef = useRef(0);

    const { t, locale } = useI18n();
    const aurora = palettePreset === "aurora";
    // 合并工具步骤时，按首个非空包的实际行高占位，文字仍从短前缀开始逐帧显示。
    const [preview, setPreview] = useState<{ length: number; height: number }>();
    const previewChars = aurora && holdExpanded && isStreaming && !preview ? thinking.length : 0;
    const renderedThinking = useSmoothStreamText(
      thinking, isStreaming, aurora, holdExpanded && !aurora ? thinking.length : undefined
    );
    const reduced = useReducedEffects();
    const useSteppedWindow = reasoningStepped && !reduced;

    const setManualPaused = (paused: boolean) => {
      manualScrollModeRef.current = paused;
      setManualScrollMode((prev) => (prev === paused ? prev : paused));
    };

    useLayoutEffect(() => {
      const el = scrollRef.current;
      if (previewChars && el) setPreview({ length: previewChars, height: el.offsetHeight });
      if (wasStreaming.current === isStreaming) return;
      wasStreaming.current = isStreaming;
      setManualPaused(false);
      programmaticScrollTopRef.current = null;
      lastScrollTopRef.current = 0;
      setScrolledFromTop(false);
      setExpanded(isStreaming);
    }, [isStreaming, previewChars]);

    useLayoutEffect(() => {
      if (locating) setExpanded(true);
    }, [locating]);

    const effectiveExpanded = expanded || holdExpanded;

    useEffect(() => {
      if (!isStreaming) return;
      setNowMs(Date.now());
      // formatThinkingDuration 仅显示整秒精度，1000ms 刷新可砍掉 4 倍冗余渲染。
      const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
      return () => window.clearInterval(timer);
    }, [isStreaming]);

    // 只在换行或视口尺寸变化后更新目标；内层继续增高时，外层可能早已达到滚动上限。
    useLayoutEffect(() => {
      const el = scrollRef.current;
      if (!el || !expanded) return;
      if (!isStreaming || manualScrollMode) {
        setScrolledFromTop(el.scrollTop > 2);
        return;
      }

      let target = 0;
      let frame = 0;
      let lastTs = 0;
      const scrollTo = (top: number) => {
        programmaticScrollTopRef.current = top;
        programmaticScrollUntilRef.current = performance.now() + 250;
        lastScrollTopRef.current = top;
        el.scrollTop = top;
        setScrolledFromTop(top > 2);
      };
      const stepFrame = (now: number) => {
        frame = 0;
        if (manualScrollModeRef.current) return;
        const top = lastScrollTopRef.current;
        const gap = target - top;
        if (gap <= 1.5) {
          if (gap > 0) scrollTo(target);
          return;
        }
        const dt = Math.min(64, Math.max(aurora ? 1 : 8, now - lastTs));
        lastTs = now;
        // 高刷屏上每帧至少滚 2px 会提前耗尽这一行的距离，下一行到来前会停住。
        const step = Math.max(aurora ? 1 : 2, gap * (1 - Math.exp(-dt / 80)));
        scrollTo(Math.min(target, top + step));
        frame = requestAnimationFrame(stepFrame);
      };

      const observer = new ResizeObserver(() => {
        if (manualScrollModeRef.current) return;
        target = Math.max(0, el.scrollHeight - el.clientHeight);
        const top = el.scrollTop;
        lastScrollTopRef.current = top;
        if (target <= top) return;
        if (!useSteppedWindow || target - top <= 1.5) {
          scrollTo(target);
        } else if (!frame) {
          lastTs = performance.now();
          frame = requestAnimationFrame(stepFrame);
        }
      });
      observer.observe(contentRef.current!);
      observer.observe(el);
      return () => {
        observer.disconnect();
        cancelAnimationFrame(frame);
      };
    }, [isStreaming, expanded, manualScrollMode, useSteppedWindow, aurora]);

    const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
      if (!isStreaming) return;
      const el = e.currentTarget;
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (maxTop <= 4) return;
      if (e.deltaY < -0.5 && el.scrollTop > 0) {
        programmaticScrollTopRef.current = null;
        setManualPaused(true);
      }
    };

    const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
      const el = e.currentTarget;
      const curTop = el.scrollTop;
      const prevTop = lastScrollTopRef.current;
      lastScrollTopRef.current = curTop;
      setScrolledFromTop(curTop > 2);
      if (!isStreaming) return;

      // 自己发起的滚动不必再次读取高度；向上滚动仍视为用户接管。
      if (
        !manualScrollModeRef.current && curTop >= prevTop - 1 &&
        programmaticScrollTopRef.current !== null &&
        performance.now() <= programmaticScrollUntilRef.current &&
        Math.abs(curTop - programmaticScrollTopRef.current) <= 6
      ) return;

      const nearBottom = el.scrollHeight - el.clientHeight - curTop <= 16;
      if (nearBottom && manualScrollModeRef.current) setManualPaused(false);
      if (!nearBottom && !manualScrollModeRef.current) {
        programmaticScrollTopRef.current = null;
        setManualPaused(true);
      }
    };

    // Prefer the latest completed paragraph heading while streaming/collapsed.
    const previewText = useMemo(
      () => (expanded || holdExpanded ? "" : latestCompletedParagraphFirstLine(thinking)),
      [thinking, expanded, holdExpanded]
    );

    if (!thinking.trim() && !isStreaming) return null;

    const visibleText = previewChars ? thinking : renderedThinking;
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
      if (next) {
        lastScrollTopRef.current = 0;
        programmaticScrollTopRef.current = null;
        programmaticScrollUntilRef.current = 0;
        manualScrollModeRef.current = false;
        setManualScrollMode(false);
      }
      setExpanded(next);
    };

    const copyThinking = () => {
      void copyWithFeedback(thinking).then((ok) => {
        if (!ok) return;
        setCopiedThinking(true);
        window.setTimeout(() => setCopiedThinking(false), 1500);
      });
    };

    return (
      <div className={`flex min-w-0 flex-col ${inProcessColumn ? "" : "my-0.5"}`}>
        {/* 标题不随正文卸载，键盘连续展开、收起时保留焦点。 */}
        {!suppressHeader && (
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto_24px] items-center">
            <button
              type="button"
              onClick={toggleExpanded}
              aria-expanded={expanded}
              className={`pragent-process-toggle grid col-span-full row-start-1 grid-cols-subgrid min-w-0 ${inProcessColumn ? "min-h-[36px]" : "min-h-[28px]"}`}
            >
              <span className="flex min-w-0 items-center gap-[6px]">
                {!inProcessColumn && (
                  <PaletteThinkingGlyph
                    palettePreset={palettePreset}
                    className={`size-[16px] shrink-0${isStreaming ? " dsh-icon-live-pulse" : ""}`}
                  />
                )}
                <span className={`truncate ${isStreaming ? "text-tx-primary" : ""}`}>
                  <TextShimmer active={isStreaming} shimmerText={headerTitle}>
                    {headerTitle}
                  </TextShimmer>
                </span>
                {!expanded && previewText && (
                  <>
                    <span aria-hidden="true" className="size-[2px] shrink-0 rounded-full bg-tx-muted" />
                    <span className="min-w-0 flex-1 truncate text-tx-secondary">{previewText}</span>
                  </>
                )}
              </span>
              <ChevronRight aria-hidden="true" className="pragent-process-chevron col-start-3 justify-self-end" />
            </button>
            {expanded && !inProcessColumn && thinking.trim() && (
              <button
                type="button"
                onClick={copyThinking}
                className="pragent-thinking-copy relative col-start-2 row-start-1 inline-flex min-h-[24px] items-center gap-1 rounded-md px-2 text-[12px] text-tx-secondary transition-colors cursor-pointer"
              >
                <CopyCheckIcon copied={copiedThinking} size={13} />
                <span>{t(copiedThinking ? "code.copied" : "thinking.copy")}</span>
              </button>
            )}
          </div>
        )}

        <Collapse open={effectiveExpanded} durationMs={locating ? 0 : undefined}>
          <div className={suppressHeader ? "relative" : "pb-1"}>
            {suppressHeader && thinking.trim() && (
              <button
                type="button"
                onClick={copyThinking}
                title={t(copiedThinking ? "code.copied" : "thinking.copy")}
                className="pragent-thinking-copy absolute right-3 top-1.5 z-10 grid size-[24px] place-items-center rounded-md text-tx-secondary transition-colors cursor-pointer"
              >
                <CopyCheckIcon copied={copiedThinking} size={13} />
                <span className="sr-only">{t(copiedThinking ? "code.copied" : "thinking.copy")}</span>
              </button>
            )}
            <div
              ref={scrollRef}
              onWheel={handleWheel}
              onScroll={handleScroll}
              data-scrolled-top={scrolledFromTop ? "true" : "false"}
              data-capped={inProcessColumn ? "true" : undefined}
              data-thinking-key={thinkingKey}
              data-thinking-streaming={isStreaming ? "true" : undefined}
              style={preview && displayedCount < preview.length ? { minHeight: preview.height } : undefined}
              className={`dsh-thinking-scroll max-h-[260px] overflow-y-auto border-l-2 px-3 py-2 ${
                inProcessColumn || suppressHeader ? "ml-1" : "ml-[22px]"
              } ${suppressHeader ? "" : "mt-1"} leading-[1.75] whitespace-pre-wrap [overflow-wrap:anywhere] [overflow-anchor:none]`}
            >
              <div ref={contentRef}>
                {visibleText || "..."}
                {isStreaming && visibleText.length > 0 && (
                  <span
                    aria-hidden="true"
                    className="inline-block w-1.5 h-3.5 ml-0.5 -mb-0.5 rounded-[1px] bg-accent/70 pragent-stream-caret"
                  />
                )}
              </div>
            </div>
          </div>
        </Collapse>

        <Collapse open={isStreaming}>
          <div className="mt-1.5 border-t border-bd-divider pt-1.5 flex items-center gap-1.5 text-[13px] leading-[22px] text-accent-ink tabular-nums">
            <PaletteThinkingGlyph palettePreset={palettePreset} className="w-3.5 h-3.5 shrink-0 dsh-icon-live-pulse" />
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
