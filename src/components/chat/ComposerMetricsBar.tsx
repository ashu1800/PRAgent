import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Coins, Database, Gauge } from "lucide-react";
import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { formatCacheHitRate } from "@/lib/agentHelpers";
import { formatContextTokens } from "@/lib/contextStats";
import { useI18n } from "@/lib/i18n";
import { summarizeComposerMetrics } from "@/lib/sessionMetrics";

function splitCompactSpeed(tokPerSec: number): { value: string; unit: string } {
  if (!Number.isFinite(tokPerSec) || tokPerSec <= 0) return { value: "—", unit: " tok/s" };
  if (tokPerSec >= 100) return { value: `${Math.round(tokPerSec)}`, unit: " tok/s" };
  return { value: tokPerSec.toFixed(1).replace(/\.0$/, ""), unit: " tok/s" };
}

function formatDetailedSpeed(tokPerSec: number): string {
  if (!Number.isFinite(tokPerSec) || tokPerSec <= 0) return "—";
  return `${tokPerSec.toFixed(1)} tok/s`;
}

function formatSecondsDuration(ms: number | undefined, locale: "zh-CN" | "en"): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms >= 60_000) {
    const totalSecs = Math.round(ms / 1000);
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    return locale === "zh-CN" ? `${mins}分${secs}秒` : `${mins}m${secs}s`;
  }
  const secs = ms >= 10_000 ? Math.round(ms / 1000).toString() : (ms / 1000).toFixed(2);
  return `${secs}s`;
}

function formatDollarSuffix(usd: number): string {
  const safe = Number.isFinite(usd) && usd > 0 ? usd : 0;
  return `${safe.toFixed(4)}$`;
}

function useHoverPopover() {
  const [open, setOpen] = useState(false);
  const closeTimerRef = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const show = useCallback(() => {
    clearTimer();
    setOpen(true);
  }, [clearTimer]);

  const scheduleHide = useCallback(() => {
    clearTimer();
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
      closeTimerRef.current = null;
    }, 120);
  }, [clearTimer]);

  const hideNow = useCallback(() => {
    clearTimer();
    setOpen(false);
  }, [clearTimer]);

  useEffect(() => clearTimer, [clearTimer]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        hideNow();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, hideNow]);

  return { open, setOpen, show, scheduleHide, hideNow };
}

type MetricsLayout = "full" | "usage" | "none";

const metricButtonClass = "inline-flex h-6 items-center gap-1 rounded-[var(--ui-radius-pill)] px-1.5 text-tx-tertiary transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer whitespace-nowrap";

export interface ComposerMetricsBarProps {
  suppressed?: boolean;
  dismissSignal?: number;
  onPopoverOpenChange?: (open: boolean) => void;
}

export const ComposerMetricsBar: React.FC<ComposerMetricsBarProps> = memo(
  ({ suppressed = false, dismissSignal = 0, onPopoverOpenChange }) => {
  const linearEntries = useSessionStore((s) => s.current?.linearEntries);
  const resolvedProviders = useConfigStore((s) => s.bundle?.resolvedProviders);
  const { locale, t } = useI18n();

  const metrics = useMemo(
    () => summarizeComposerMetrics(linearEntries, resolvedProviders),
    [linearEntries, resolvedProviders]
  );

  const speedPopover = useHoverPopover();
  const usagePopover = useHoverPopover();
  const hasMetrics = metrics.turns > 0 || metrics.steps > 0 || metrics.assistantCalls > 0;
  const availableRef = useRef<HTMLDivElement>(null);
  const fullMeasureRef = useRef<HTMLDivElement>(null);
  const usageMeasureRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<MetricsLayout>("none");
  const showTurns = layout === "full";
  const showUsage = layout !== "none";
  const anyOpen = hasMetrics && ((showTurns && speedPopover.open) || (showUsage && usagePopover.open));
  const onPopoverOpenChangeRef = useRef(onPopoverOpenChange);
  onPopoverOpenChangeRef.current = onPopoverOpenChange;

  useEffect(() => {
    onPopoverOpenChangeRef.current?.(anyOpen);
  }, [anyOpen]);

  const lastDismissRef = useRef(dismissSignal);
  const hideSpeedPopover = speedPopover.hideNow;
  const hideUsagePopover = usagePopover.hideNow;
  useEffect(() => {
    const dismiss = suppressed || dismissSignal !== lastDismissRef.current;
    lastDismissRef.current = dismissSignal;
    if (dismiss || !hasMetrics || !showTurns) hideSpeedPopover();
    if (dismiss || !hasMetrics || !showUsage) hideUsagePopover();
  }, [suppressed, dismissSignal, hasMetrics, showTurns, showUsage, hideSpeedPopover, hideUsagePopover]);

  useLayoutEffect(() => {
    const available = availableRef.current;
    const full = fullMeasureRef.current;
    const usage = usageMeasureRef.current;
    if (!available || !full || !usage) return;

    const measure = () => {
      const availableWidth = available.getBoundingClientRect().width;
      setLayout(availableWidth >= full.getBoundingClientRect().width ? "full"
        : availableWidth >= usage.getBoundingClientRect().width ? "usage" : "none");
    };
    measure();
    // 测量节点始终保留自然宽度；字号、语言或读数变化时也能重新判断。
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(available);
    observer.observe(full);
    observer.observe(usage);
    return () => observer.disconnect();
  }, [hasMetrics]);

  if (!hasMetrics) return null;

  const primarySpeed =
    metrics.recent20StreamTokPerSec ||
    metrics.latestStreamTokPerSec ||
    metrics.latestE2eTokPerSec ||
    metrics.avgStreamTokPerSec;
  const speedParts = splitCompactSpeed(primarySpeed);
  const turnsContent = (
    <>
      <Gauge className="h-3 w-3 shrink-0 text-tx-muted" strokeWidth={1.6} />
      <span className="tabular-nums">
        {t("stats.turnsStepsCompact", { turns: metrics.turns, steps: metrics.steps })}
      </span>
      <span className="text-tx-muted">·</span>
      <span className="font-mono tabular-nums text-tx-secondary">
        {speedParts.value}{speedParts.unit}
      </span>
    </>
  );
  const usageContent = (
    <>
      <span className="inline-flex items-center gap-1 whitespace-nowrap" title={t("stats.composer.totalTokens")}>
        <Coins className="h-3 w-3 shrink-0 text-tx-muted" strokeWidth={1.6} />
        <span className="font-mono tabular-nums text-tx-secondary">
          {formatContextTokens(metrics.totalTokens)}
        </span>
      </span>
      <span className="text-tx-muted" aria-hidden="true">•</span>
      <Database className="h-3 w-3 shrink-0 text-tx-muted" strokeWidth={1.6} />
      <span className="tabular-nums text-tx-secondary">
        {t("composer.cachePrefix")}{formatCacheHitRate(metrics.cachePct)}%
      </span>
    </>
  );

  return (
    <div
      data-composer-metrics="true"
      data-metrics-layout={layout}
      className="relative min-w-0 flex-1 px-1 text-[11px] text-tx-tertiary select-none"
    >
      <div aria-hidden="true" className="dsw-metrics-measure">
        <div ref={fullMeasureRef} className="dsw-metrics-measure-full dsw-metrics-cluster w-max">
          <span className={metricButtonClass}>{turnsContent}</span>
          <span className="dsw-metrics-divider" />
          <span className={metricButtonClass}>{usageContent}</span>
        </div>
        <div ref={usageMeasureRef} className="dsw-metrics-measure-usage dsw-metrics-cluster w-max">
          <span className={metricButtonClass}>{usageContent}</span>
        </div>
      </div>

      <div ref={availableRef} className="flex justify-center">
        {showUsage && (
          <div className="dsw-metrics-cluster">
            {showTurns && (
              <>
                <div
                  className="dsw-metric-turns inline-flex shrink-0"
                  onMouseEnter={() => {
                    if (suppressed) return;
                    usagePopover.hideNow();
                    speedPopover.show();
                  }}
                  onMouseLeave={speedPopover.scheduleHide}
                >
                  <button
                    type="button"
                    onFocus={() => {
                      if (suppressed) return;
                      usagePopover.hideNow();
                      speedPopover.show();
                    }}
                    onBlur={speedPopover.scheduleHide}
                    onClick={(e) => {
                      e.stopPropagation();
                      usagePopover.hideNow();
                      speedPopover.setOpen((v) => !v);
                    }}
                    aria-expanded={speedPopover.open}
                    className={metricButtonClass}
                  >
                    {turnsContent}
                  </button>
                </div>
                <span className="dsw-metrics-divider" aria-hidden="true" />
              </>
            )}
            <div
              className="dsw-metric-usage inline-flex shrink-0"
              onMouseEnter={() => {
                if (suppressed) return;
                speedPopover.hideNow();
                usagePopover.show();
              }}
              onMouseLeave={usagePopover.scheduleHide}
            >
              <button
                type="button"
                onFocus={() => {
                  if (suppressed) return;
                  speedPopover.hideNow();
                  usagePopover.show();
                }}
                onBlur={usagePopover.scheduleHide}
                onClick={(e) => {
                  e.stopPropagation();
                  speedPopover.hideNow();
                  usagePopover.setOpen((v) => !v);
                }}
                aria-expanded={usagePopover.open}
                className={metricButtonClass}
              >
                {usageContent}
              </button>
            </div>
          </div>
        )}
      </div>

      {showTurns && speedPopover.open && (
        <div
          role="tooltip"
          onMouseEnter={speedPopover.show}
          onMouseLeave={speedPopover.scheduleHide}
          onClick={(e) => e.stopPropagation()}
          className="pragent-animate-popover absolute bottom-full left-1/2 -translate-x-1/2 z-40 mb-2.5 w-[348px] max-w-[calc(100vw-2rem)] rounded-[var(--ui-radius-popover)] border-[0.5px] border-bd-strong bg-elevated/92 p-3.5 text-[11.5px] leading-5 backdrop-blur-md dsw-shadow-popover"
        >
          <div className="flex items-center justify-between gap-2 pb-2 border-b-[0.5px] border-bd-divider">
            <span className="shrink-0 whitespace-nowrap font-medium text-tx-primary">
              {t("stats.composer.currentTurn")}
            </span>
            <span className="shrink-0 whitespace-nowrap font-mono text-[11px] text-tx-muted tabular-nums">
              {t("stats.composer.turnStepTime", {
                turn: metrics.turns,
                steps: metrics.latestTurnSteps,
                duration: formatSecondsDuration(metrics.latestTurnDurationMs, locale),
              })}
            </span>
          </div>

          <div className="mt-2.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 whitespace-nowrap text-tx-muted">{t("stats.composer.genSpeed")}</span>
              <span className="whitespace-nowrap text-right font-mono tabular-nums text-tx-primary">
                {t("stats.composer.streamSpeed", {
                  speed: formatDetailedSpeed(metrics.latestStreamTokPerSec),
                })}
                <span className="mx-1.5 text-tx-muted">|</span>
                <span className="text-tx-secondary">
                  {t("stats.composer.e2eSpeed", {
                    speed: formatDetailedSpeed(metrics.latestE2eTokPerSec),
                  })}
                </span>
              </span>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 whitespace-nowrap text-tx-muted">{t("stats.composer.recent20Speed")}</span>
              <span className="whitespace-nowrap font-mono tabular-nums text-tx-primary">
                {formatDetailedSpeed(metrics.recent20StreamTokPerSec)}
              </span>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 whitespace-nowrap text-tx-muted">{t("stats.composer.latency")}</span>
              <span className="whitespace-nowrap text-right font-mono text-[11px] tabular-nums text-tx-secondary">
                {t("stats.composer.ttft", {
                  time: formatSecondsDuration(metrics.latestTtftMs, locale),
                })}
                <span className="mx-1 text-tx-muted">|</span>
                {t("stats.composer.streamDur", {
                  time: formatSecondsDuration(metrics.latestStreamMs, locale),
                })}
                <span className="mx-1 text-tx-muted">|</span>
                {t("stats.composer.totalDur", {
                  time: formatSecondsDuration(metrics.latestDurationMs, locale),
                })}
              </span>
            </div>

            {metrics.latestThinkingPct + metrics.latestContentPct > 0 && (
              <div className="flex items-center justify-between gap-3">
                <span className="shrink-0 whitespace-nowrap text-tx-muted">
                  {t("stats.composer.outputRatio")}
                </span>
                <div className="flex min-w-0 flex-1 items-center justify-end gap-2">
                  <span className="shrink-0 whitespace-nowrap text-[10.5px] text-warning tabular-nums">
                    {t("stats.composer.thinkingPct", { pct: metrics.latestThinkingPct })}
                  </span>
                  <div className="flex h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-[var(--ui-track)]">
                    {metrics.latestThinkingPct > 0 && (
                      <div
                        className="h-full bg-accent"
                        style={{ width: `${metrics.latestThinkingPct}%` }}
                      />
                    )}
                    {metrics.latestContentPct > 0 && (
                      <div
                        className="h-full bg-success/80"
                        style={{ width: `${metrics.latestContentPct}%` }}
                      />
                    )}
                  </div>
                  <span className="shrink-0 whitespace-nowrap text-[10.5px] text-success tabular-nums">
                    {t("stats.composer.bodyPct", { pct: metrics.latestContentPct })}
                  </span>
                </div>
              </div>
            )}
          </div>

          <div className="mt-2.5 border-t-[0.5px] border-bd-divider pt-2 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 whitespace-nowrap font-medium text-tx-secondary">
                {t("stats.composer.sessionTotal")}
              </span>
              <span className="whitespace-nowrap font-mono tabular-nums text-tx-secondary">
                {t("stats.composer.turnsCalls", {
                  turns: metrics.turns,
                  calls: metrics.assistantCalls,
                })}
              </span>
            </div>
            <div className="mt-0.5 flex justify-end">
              <span className="whitespace-nowrap font-mono tabular-nums text-tx-muted">
                {t("stats.composer.avgSpeed", {
                  speed: formatDetailedSpeed(metrics.avgStreamTokPerSec),
                })}
              </span>
            </div>
          </div>
        </div>
      )}

      {showUsage && usagePopover.open && (
        <div
          role="tooltip"
          onMouseEnter={usagePopover.show}
          onMouseLeave={usagePopover.scheduleHide}
          onClick={(e) => e.stopPropagation()}
          className="pragent-animate-popover absolute bottom-full left-1/2 -translate-x-1/2 z-40 mb-2.5 w-[316px] max-w-[calc(100vw-2rem)] rounded-[var(--ui-radius-popover)] border-[0.5px] border-bd-strong bg-elevated/92 p-3.5 text-[11.5px] leading-5 backdrop-blur-md dsw-shadow-popover"
        >
          <div className="flex items-center justify-between gap-2 pb-2 border-b-[0.5px] border-bd-divider">
            <span className="font-medium text-tx-primary">
              {t("stats.composer.cacheAndCost")}
            </span>
            <span className="rounded bg-success-bg px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-success tabular-nums">
              {t("stats.composer.avgCache", {
                pct: formatCacheHitRate(metrics.avgCachePct),
              })}
            </span>
          </div>

          <div className="mt-2.5 space-y-1.5 text-tx-secondary">
            <div className="text-[10.5px] font-medium text-tx-muted">
              {t("stats.composer.sessionUsage")}
            </div>
            <div className="flex items-center justify-between gap-2">
              <span>{t("chat.usage.uncached")}</span>
              <span className="font-mono tabular-nums text-tx-primary">
                {formatContextTokens(metrics.totalInput)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span>{t("chat.usage.cacheRead")}</span>
              <span className="font-mono tabular-nums text-success">
                {formatContextTokens(metrics.totalCacheRead)}
              </span>
            </div>
            {metrics.totalCacheWrite > 0 && (
              <div className="flex items-center justify-between gap-2">
                <span>{t("chat.usage.cacheWrite")}</span>
                <span className="font-mono tabular-nums text-tx-primary">
                  {formatContextTokens(metrics.totalCacheWrite)}
                </span>
              </div>
            )}
            <div className="flex items-center justify-between gap-2">
              <span>{t("chat.usage.output")}</span>
              <span className="font-mono tabular-nums text-tx-primary">
                {formatContextTokens(metrics.totalOutput)}
              </span>
            </div>
          </div>

          <div className="mt-2.5 space-y-1.5 border-t-[0.5px] border-bd-divider pt-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-tx-secondary">{t("stats.composer.totalTokens")}</span>
              <span className="font-mono tabular-nums text-tx-primary">
                {formatContextTokens(metrics.totalTokens)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-tx-secondary">{t("stats.composer.turnSpent")}</span>
              <span className="font-mono tabular-nums text-tx-secondary">
                {formatDollarSuffix(metrics.latestTurnCostUsd)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-tx-primary">
                {t("stats.composer.totalSpent")}
              </span>
              <span className="font-mono font-medium tabular-nums text-accent">
                {formatDollarSuffix(metrics.totalCostUsd)}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
  }
);

ComposerMetricsBar.displayName = "ComposerMetricsBar";
