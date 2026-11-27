import React, { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Atom } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { computeReasoningStep } from "@/lib/streamSmoothing";
import { useSmoothStreamText } from "@/lib/useSmoothStreamText";
import { useStreamingTextHighlight } from "@/lib/useStreamingTextHighlight";

interface ThinkingBlockProps {
  thinking: string;
  isStreaming?: boolean;
}

const REASON_WINDOW_CAP_PX = 280;

export const ThinkingBlock: React.FC<ThinkingBlockProps> = memo(
  ({ thinking, isStreaming = false }) => {
    const [expanded, setExpanded] = useState(isStreaming);
    const [manualScrollMode, setManualScrollMode] = useState(false);

    const wasStreaming = useRef(isStreaming);
    const windowRef = useRef<HTMLDivElement>(null);
    const glideContentRef = useRef<HTMLDivElement>(null);
    const revealSpanRef = useRef<HTMLSpanElement>(null);
    const manualScrollRef = useRef<HTMLDivElement>(null);

    const hasPositionedRef = useRef(false);
    const lastOffsetRef = useRef(0);
    const lastStepAtRef = useRef<number | null>(null);
    const cappedRef = useRef(false);
    const restoreScrollTopRef = useRef<number | null>(null);

    const { t } = useI18n();
    const renderedThinking = useSmoothStreamText(thinking, isStreaming);
    const useGlideMode = isStreaming && expanded && !manualScrollMode;

    useStreamingTextHighlight(revealSpanRef, renderedThinking, useGlideMode);

    useEffect(() => {
      if (isStreaming && !wasStreaming.current) {
        hasPositionedRef.current = false;
        lastOffsetRef.current = 0;
        lastStepAtRef.current = null;
        cappedRef.current = false;
        restoreScrollTopRef.current = null;
        setManualScrollMode(false);
        setExpanded(true);
      } else if (!isStreaming && wasStreaming.current) {
        hasPositionedRef.current = false;
        lastOffsetRef.current = 0;
        lastStepAtRef.current = null;
        cappedRef.current = false;
        restoreScrollTopRef.current = null;
        setManualScrollMode(false);
        setExpanded(false);
      }
      wasStreaming.current = isStreaming;
    }, [isStreaming]);

    // Pre-paint GPU viewport sizing and translateY stepping (modeled on dsh-claude-style).
    useLayoutEffect(() => {
      if (!useGlideMode) return;
      const win = windowRef.current;
      const el = glideContentRef.current;
      if (!win || !el) return;

      if (renderedThinking.length === 0) {
        win.style.height = "";
        win.dataset.capped = "false";
        el.style.setProperty("--dsh-reason-step-ms", "0ms");
        el.style.transform = "translate3d(0, 0, 0)";
        lastOffsetRef.current = 0;
        lastStepAtRef.current = null;
        cappedRef.current = false;
        return;
      }

      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      const sinceLastStepMs = lastStepAtRef.current === null ? null : now - lastStepAtRef.current;
      const step = computeReasoningStep({
        textHeightPx: el.scrollHeight,
        currentOffsetPx: lastOffsetRef.current,
        capPx: REASON_WINDOW_CAP_PX,
        sinceLastStepMs,
      });

      win.style.height = `${step.windowHeightPx}px`;
      win.dataset.capped = step.capped ? "true" : "false";
      cappedRef.current = step.capped;

      if (!hasPositionedRef.current) {
        hasPositionedRef.current = true;
        if (step.targetOffsetPx > 0) {
          el.style.setProperty("--dsh-reason-step-ms", "0ms");
          el.style.transform = `translate3d(0, -${step.targetOffsetPx}px, 0)`;
          lastOffsetRef.current = step.targetOffsetPx;
          lastStepAtRef.current = now;
        }
        return;
      }

      if (step.targetOffsetPx !== lastOffsetRef.current) {
        el.style.setProperty("--dsh-reason-step-ms", `${step.transitionMs}ms`);
        el.style.transform = `translate3d(0, -${step.targetOffsetPx}px, 0)`;
        lastOffsetRef.current = step.targetOffsetPx;
        lastStepAtRef.current = now;
      }
    }, [renderedThinking, useGlideMode]);

    // Preserve vertical scroll position when user wheels up out of GPU glide mode.
    useLayoutEffect(() => {
      if (expanded && manualScrollMode && manualScrollRef.current && restoreScrollTopRef.current !== null) {
        manualScrollRef.current.scrollTop = restoreScrollTopRef.current;
        restoreScrollTopRef.current = null;
      }
    }, [expanded, manualScrollMode]);

    const handleGlideWheel = (e: React.WheelEvent<HTMLDivElement>) => {
      if (e.deltaY < 0 && cappedRef.current) {
        restoreScrollTopRef.current = Math.max(0, lastOffsetRef.current - 28);
        setManualScrollMode(true);
      }
    };

    const handleManualScroll = (e: React.UIEvent<HTMLDivElement>) => {
      if (!isStreaming || !manualScrollMode) return;
      const el = e.currentTarget;
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 12) {
        hasPositionedRef.current = false;
        lastOffsetRef.current = 0;
        lastStepAtRef.current = null;
        setManualScrollMode(false);
      }
    };

    if (!thinking.trim() && !isStreaming) return null;

    const displayedCount = isStreaming ? renderedThinking.length : thinking.length;

    return (
      <div className="my-0.5 flex flex-col">
        <button
          type="button"
          onClick={() =>
            setExpanded((v) => {
              const next = !v;
              if (next) {
                hasPositionedRef.current = false;
                lastOffsetRef.current = 0;
                lastStepAtRef.current = null;
                setManualScrollMode(false);
              }
              return next;
            })
          }
          className="flex items-center gap-1.5 py-0.5 px-1 -mx-1 rounded-lg text-[13px] leading-[24px] hover:bg-hover transition-colors self-start cursor-pointer"
          aria-expanded={expanded}
        >
          <Atom
            className={`w-3.5 h-3.5 shrink-0 ${
              isStreaming ? "text-accent animate-spin will-change-transform" : "text-accent/80"
            }`}
          />
          <span
            className={`tabular-nums ${
              isStreaming ? "text-accent font-medium" : "text-accent/90"
            }`}
          >
            {isStreaming
              ? t("thinking.streaming", { count: displayedCount })
              : t("thinking.done", { count: displayedCount })}
          </span>
          <span className="text-tx-muted">
            {expanded ? (
              <ChevronDown className="w-3.5 h-3.5" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5" />
            )}
          </span>
        </button>

        {expanded &&
          (useGlideMode ? (
            <div className="mt-1 mb-1.5 ml-[10px] pl-3 border-l-[0.5px] border-bd-strong text-[12.5px] text-tx-secondary">
              <div
                ref={windowRef}
                data-capped="false"
                onWheel={handleGlideWheel}
                className="dsh-reason-window"
              >
                <div
                  ref={glideContentRef}
                  className="dsh-reason-text pb-3 whitespace-pre-wrap break-words leading-relaxed"
                >
                  <span ref={revealSpanRef}>{renderedThinking || "..."}</span>
                  {renderedThinking.length > 0 && (
                    <span
                      aria-hidden="true"
                      className="inline-block w-1.5 h-3.5 ml-0.5 -mb-0.5 rounded-[1px] bg-accent/65 animate-pulse"
                    />
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div
              ref={manualScrollRef}
              onScroll={handleManualScroll}
              className="mt-1 mb-1.5 ml-[10px] pl-3 border-l-[0.5px] border-bd-strong text-[12.5px] text-tx-secondary whitespace-pre-wrap break-words leading-relaxed max-h-[280px] overflow-y-auto overscroll-contain [overflow-anchor:none]"
            >
              {isStreaming ? renderedThinking || "..." : thinking}
            </div>
          ))}
      </div>
    );
  }
);
