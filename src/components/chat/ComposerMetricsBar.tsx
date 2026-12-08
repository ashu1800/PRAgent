import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Coins, Database, Gauge } from "lucide-react";
import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { formatCacheHitRate } from "@/lib/agentHelpers";
import { formatContextTokens } from "@/lib/contextStats";
import { useI18n } from "@/lib/i18n";
import { summarizeComposerMetrics } from "@/lib/sessionMetrics";

function formatCompactSpeed(tokPerSec: number): string {
  if (!Number.isFinite(tokPerSec) || tokPerSec <= 0) return "— tok/s";
  if (tokPerSec >= 100) return `${Math.round(tokPerSec)} tok/s`;
  return `${tokPerSec.toFixed(1).replace(/\.0$/, "")} tok/s`;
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

export const ComposerMetricsBar: React.FC = memo(() => {
  const linearEntries = useSessionStore((s) => s.current?.linearEntries);
  const contextStats = useSessionStore((s) => s.current?.contextStats);
  const resolvedProviders = useConfigStore((s) => s.bundle?.resolvedProviders);
  const { locale, t } = useI18n();

  const metrics = useMemo(
    () => summarizeComposerMetrics(linearEntries, resolvedProviders),
    [linearEntries, resolvedProviders]
  );

  const speedPopover = useHoverPopover();
  const usagePopover = useHoverPopover();

  if (metrics.turns === 0 && metrics.steps === 0 && metrics.assistantCalls === 0) {
    return null;
  }

  const primarySpeed = metrics.latestStreamTokPerSec || metrics.avgStreamTokPerSec;
  const ctxRatio = contextStats && Number.isFinite(contextStats.usageRatio)
    ? Math.max(0, Math.min(1, contextStats.usageRatio))
    : 0;
  const ctxPct = Math.min(100, Math.round(ctxRatio * 100));
  const ctxBarColor =
    ctxPct > 85
      ? "var(--ui-danger)"
      : ctxPct > 65
        ? "var(--ui-warning)"
        : "var(--ui-accent)";

  return (
    <div
      data-composer-metrics="true"
      className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-1 text-[11.5px] text-tx-tertiary select-none"
    >
      {/* Left Pill: Turns, Steps & Token Output Speed */}
      <div
        className="relative inline-flex"
        onMouseEnter={() => {
          usagePopover.hideNow();
          speedPopover.show();
        }}
        onMouseLeave={speedPopover.scheduleHide}
      >
        <button
          type="button"
          onFocus={() => {
            usagePopover.hideNow();
            speedPopover.show();
          }}
          onBlur={speedPopover.scheduleHide}
          onClick={() => speedPopover.setOpen((v) => !v)}
          aria-expanded={speedPopover.open}
          className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] px-1.5 py-0.5 text-tx-tertiary transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer"
        >
          <Gauge className="h-3.5 w-3.5 shrink-0 text-tx-muted" strokeWidth={1.6} />
          <span className="tabular-nums">
            {t("stats.turnsStepsCompact", { turns: metrics.turns, steps: metrics.steps })}
          </span>
          <span className="text-tx-muted">·</span>
          <span className="font-mono tabular-nums text-tx-secondary">
            {formatCompactSpeed(primarySpeed)}
          </span>
        </button>

        {speedPopover.open && (
          <div
            role="tooltip"
            className="pragent-animate-popover absolute bottom-full left-0 z-40 mb-2 w-[328px] max-w-[calc(100vw-2rem)] rounded-[var(--ui-radius-popover)] border-[0.5px] border-bd-strong bg-elevated p-3.5 text-[11.5px] leading-5 dsw-shadow-popover"
          >
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-bd-subtle">
              <span className="font-medium text-tx-primary">
                {t("stats.composer.currentTurn")}
              </span>
              <span className="font-mono text-[11px] text-tx-muted tabular-nums">
                {t("stats.composer.turnStepTime", {
                  turn: metrics.turns,
                  steps: metrics.latestTurnSteps,
                  duration: formatSecondsDuration(metrics.latestTurnDurationMs, locale),
                })}
              </span>
            </div>

            <div className="mt-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-tx-muted">{t("stats.composer.genSpeed")}</span>
                <span className="font-mono tabular-nums text-tx-primary">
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
                <span className="text-tx-muted">{t("stats.composer.latency")}</span>
                <span className="font-mono text-[11px] tabular-nums text-tx-secondary">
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
                  <span className="shrink-0 text-tx-muted">
                    {t("stats.composer.outputRatio")}
                  </span>
                  <div className="flex min-w-0 flex-1 items-center justify-end gap-2">
                    <span className="shrink-0 text-[10.5px] text-warning tabular-nums">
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
                    <span className="shrink-0 text-[10.5px] text-success tabular-nums">
                      {t("stats.composer.bodyPct", { pct: metrics.latestContentPct })}
                    </span>
                  </div>
                </div>
              )}
            </div>

            <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-bd-subtle pt-2 text-[11px]">
              <span className="font-medium text-tx-secondary">
                {t("stats.composer.sessionTotal")}
              </span>
              <span className="font-mono tabular-nums text-tx-secondary">
                {t("stats.composer.turnsCalls", {
                  turns: metrics.turns,
                  calls: metrics.assistantCalls,
                })}
                <span className="mx-1.5 text-tx-muted">·</span>
                {t("stats.composer.avgSpeed", {
                  speed: formatDetailedSpeed(metrics.avgStreamTokPerSec),
                })}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Right Pill: Cache Hit Rate & Cost */}
      <div
        className="relative inline-flex"
        onMouseEnter={() => {
          speedPopover.hideNow();
          usagePopover.show();
        }}
        onMouseLeave={usagePopover.scheduleHide}
      >
        <button
          type="button"
          onFocus={() => {
            speedPopover.hideNow();
            usagePopover.show();
          }}
          onBlur={usagePopover.scheduleHide}
          onClick={() => usagePopover.setOpen((v) => !v)}
          aria-expanded={usagePopover.open}
          className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] px-1.5 py-0.5 text-tx-tertiary transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer"
        >
          <Database className="h-3.5 w-3.5 shrink-0 text-tx-muted" strokeWidth={1.6} />
          <span className="tabular-nums text-tx-secondary">
            {t("stats.cacheHitCompact", { pct: formatCacheHitRate(metrics.cachePct) })}
          </span>
          <span className="text-tx-muted">·</span>
          <span className="inline-flex items-center gap-0.5 font-mono tabular-nums text-tx-primary">
            <Coins className="h-3 w-3 text-accent/85" strokeWidth={1.6} />
            <span>{formatDollarSuffix(metrics.totalCostUsd)}</span>
          </span>
        </button>

        {usagePopover.open && (
          <div
            role="tooltip"
            className="pragent-animate-popover absolute bottom-full right-0 z-40 mb-2 w-[316px] max-w-[calc(100vw-2rem)] rounded-[var(--ui-radius-popover)] border-[0.5px] border-bd-strong bg-elevated p-3.5 text-[11.5px] leading-5 dsw-shadow-popover"
          >
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-bd-subtle">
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
                {t("stats.composer.latestCall")}
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>{t("chat.usage.uncached")}</span>
                <span className="font-mono tabular-nums text-tx-primary">
                  {formatContextTokens(metrics.latestInput)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>{t("chat.usage.cacheRead")}</span>
                <span className="font-mono tabular-nums text-success">
                  {formatContextTokens(metrics.latestCacheRead)}
                </span>
              </div>
              {metrics.latestCacheWrite > 0 && (
                <div className="flex items-center justify-between gap-2">
                  <span>{t("chat.usage.cacheWrite")}</span>
                  <span className="font-mono tabular-nums text-tx-primary">
                    {formatContextTokens(metrics.latestCacheWrite)}
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <span>{t("chat.usage.output")}</span>
                <span className="font-mono tabular-nums text-tx-primary">
                  {formatContextTokens(metrics.latestOutput)}
                </span>
              </div>
            </div>

            <div className="mt-2.5 space-y-1.5 border-t border-bd-subtle pt-2">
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

            {contextStats && contextStats.contextWindow > 0 && (
              <div className="mt-2.5 border-t border-bd-subtle pt-2">
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="text-tx-muted">{t("stats.ctxWindowTitle")}</span>
                  <span className="font-mono tabular-nums text-tx-secondary">
                    {formatContextTokens(contextStats.estimatedTokens)} /{" "}
                    {formatContextTokens(contextStats.contextWindow)} ({ctxPct}%)
                  </span>
                </div>
                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--ui-track)]">
                  <div
                    className="h-full rounded-full transition-[width]"
                    style={{
                      width: `${ctxPct}%`,
                      backgroundColor: ctxBarColor,
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

ComposerMetricsBar.displayName = "ComposerMetricsBar";
