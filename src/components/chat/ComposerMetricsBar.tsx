import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isMotionReduced } from "@/lib/motion";
import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { formatCacheHitRate } from "@/lib/agentHelpers";
import { describeRingArc, formatContextTokens, getContextBreakdown } from "@/lib/contextStats";
import { useI18n } from "@/lib/i18n";
import { summarizeComposerMetrics } from "@/lib/sessionMetrics";
import { ContextTestTube } from "./ContextTestTube";
import type { ThinkingOption } from "./ModelEffortSelector";
import type { ContextStats, ResolvedModel, ThinkingLevel } from "@/types/ipc";

function splitSpeedParts(tokPerSec: number | undefined, unit: string): { value: string; unit: string } {
  if (tokPerSec === undefined) return { value: "—", unit: "" };
  return { value: tokPerSec.toFixed(1), unit };
}

function formatCacheCompact(pct: number): string {
  if (!Number.isFinite(pct) || pct <= 0) return "0.0";
  return pct.toFixed(1);
}

function splitTtftParts(
  ms: number | undefined,
  locale: "zh-CN" | "en"
): { value: string; unit: string } {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return { value: "—", unit: "" };
  if (ms >= 60_000) {
    const totalSecs = Math.round(ms / 1000);
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    return {
      value: locale === "zh-CN" ? `${mins}分${secs}秒` : `${mins}m${secs}s`,
      unit: "",
    };
  }
  const value = ms >= 10_000 ? Math.round(ms / 1000).toString() : (ms / 1000).toFixed(2);
  return { value, unit: "s" };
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

const METRICS_EXIT_MS = 120;

function useDelayedPresence(open: boolean): { mounted: boolean; closing: boolean } {
  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);

  useEffect(() => {
    if (open) {
      setMounted(true);
      setClosing(false);
      return;
    }
    if (!mounted) return;
    if (isMotionReduced()) {
      setMounted(false);
      setClosing(false);
      return;
    }
    setClosing(true);
    const timer = window.setTimeout(() => {
      setMounted(false);
      setClosing(false);
    }, METRICS_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [open, mounted]);

  return { mounted, closing };
}

type MetricsLayout = "full" | "compact" | "ctx";

const METER_CENTER = 24;
const METER_RADIUS = 18;
const METER_STROKE = 5.4;

export interface ComposerMetricsBarProps {
  contextStats?: ContextStats | null;
  model?: ResolvedModel | null;
  unlistedModelId?: string;
  thinkingLevel?: ThinkingLevel;
  thinkingOptions?: ThinkingOption[];
  suppressed?: boolean;
  dismissSignal?: number;
  className?: string;
  style?: React.CSSProperties;
  onPopoverOpenChange?: (open: boolean) => void;
}

export const ComposerMetricsBar: React.FC<ComposerMetricsBarProps> = memo(
  ({
    contextStats = null,
    model = null,
    unlistedModelId,
    thinkingLevel,
    thinkingOptions,
    suppressed = false,
    dismissSignal = 0,
    className,
    style,
    onPopoverOpenChange,
  }) => {
    const running = useSessionStore((s) => s.isRunning && s.runningSessionId === s.current?.sessionId);
    const linearEntries = useSessionStore((s) => s.current?.linearEntries);
    const resolvedProviders = useConfigStore((s) => s.bundle?.resolvedProviders);
    const { locale, t } = useI18n();

    const metrics = useMemo(
      () => summarizeComposerMetrics(linearEntries, resolvedProviders),
      [linearEntries, resolvedProviders]
    );

    const popover = useHoverPopover();
    const hasMetrics = metrics.turns > 0 || metrics.steps > 0 || metrics.assistantCalls > 0;
    const hasAnyContent = hasMetrics || Boolean(contextStats);

    const metricsId = React.useId();
    const availableRef = useRef<HTMLDivElement>(null);
    const fullMeasureRef = useRef<HTMLDivElement>(null);
    const compactMeasureRef = useRef<HTMLDivElement>(null);
    const [layout, setLayout] = useState<MetricsLayout>("ctx");

    const isOpen = hasAnyContent && popover.open;
    const { mounted: popoverMounted, closing: popoverClosing } = useDelayedPresence(isOpen);
    const onPopoverOpenChangeRef = useRef(onPopoverOpenChange);
    onPopoverOpenChangeRef.current = onPopoverOpenChange;

    useEffect(() => {
      onPopoverOpenChangeRef.current?.(isOpen);
    }, [isOpen]);

    const lastDismissRef = useRef(dismissSignal);
    const hidePopover = popover.hideNow;
    useEffect(() => {
      const dismiss = suppressed || dismissSignal !== lastDismissRef.current;
      lastDismissRef.current = dismissSignal;
      if (dismiss || !hasAnyContent) hidePopover();
    }, [suppressed, dismissSignal, hasAnyContent, hidePopover]);

    useLayoutEffect(() => {
      const available = availableRef.current;
      const full = fullMeasureRef.current;
      const compact = compactMeasureRef.current;
      if (!available || !full || !compact) return;

      const measure = () => {
        const availableWidth = available.getBoundingClientRect().width;
        const fullWidth = full.getBoundingClientRect().width;
        const compactWidth = compact.getBoundingClientRect().width;
        // 升档增加 +12px 迟滞阈值，防止流式数字宽度微小波动引起 full/compact/ctx 抖动。
        const hysteresis = 12;
        setLayout((prev) => {
          if (prev === "full") {
            if (availableWidth >= fullWidth) return "full";
            return availableWidth >= compactWidth ? "compact" : "ctx";
          }
          if (prev === "compact") {
            if (availableWidth >= fullWidth + hysteresis) return "full";
            return availableWidth >= compactWidth ? "compact" : "ctx";
          }
          if (availableWidth >= fullWidth + hysteresis) return "full";
          return availableWidth >= compactWidth + hysteresis ? "compact" : "ctx";
        });
      };
      measure();
      if (typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(measure);
      observer.observe(available);
      observer.observe(full);
      observer.observe(compact);
      return () => observer.disconnect();
    }, [hasAnyContent]);

    if (!hasAnyContent) return null;

    const ratio =
      contextStats && Number.isFinite(contextStats.usageRatio)
        ? Math.max(0, Math.min(1, contextStats.usageRatio))
        : 0;
    const pct = Math.min(100, Math.round(ratio * 100));
    const remainingPct = Math.max(0, 100 - pct);
    const arc = describeRingArc(ratio, METER_CENTER, METER_CENTER, METER_RADIUS);
    const pressure = pct > 85;
    const priority = pressure ? t("stats.composer.remaining", { pct: remainingPct })
      : running ? t("session.status.running") : null;
    const ringColor =
      pressure
        ? "var(--dsh-claude-context-ring-danger, var(--ui-danger))"
        : pct > 65
          ? "var(--dsh-claude-context-ring-warn, var(--ui-warning))"
          : "var(--dsh-claude-context-ring-ok, var(--pragent-tube-liquid-bottom))";

    const breakdown = contextStats ? getContextBreakdown(contextStats) : null;
    const speedParts = splitSpeedParts(metrics.streamTokPerSec, t("stats.composer.speedUnit"));
    const speedLabel = speedParts.unit ? `${speedParts.value} ${speedParts.unit}` : speedParts.value;
    const ttftParts = splitTtftParts(metrics.latestTtftMs, locale);
    const cacheTurnStr = formatCacheCompact(metrics.cachePct);
    const avgCacheRounded = Math.round(metrics.avgCachePct);
    const totalTokensLabel = formatContextTokens(metrics.totalTokens);

    const reasoningActive = Boolean(model?.reasoning && thinkingLevel && thinkingLevel !== "off");
    const thinkingLabel =
      reasoningActive && thinkingOptions?.length
        ? thinkingOptions.find((o) => o.value === thinkingLevel)?.label
        : undefined;
    const displayModelName = model?.name ?? unlistedModelId ?? "";

    const renderRingChip = () =>
      contextStats ? (
        <span className="pragent-ctx-chip shrink-0">
          <svg
            width="13"
            height="13"
            viewBox="0 0 48 48"
            shapeRendering="geometricPrecision"
            className="pragent-context-ring shrink-0"
            aria-hidden="true"
          >
            <circle
              cx={METER_CENTER}
              cy={METER_CENTER}
              r={METER_RADIUS}
              fill="none"
              stroke="currentColor"
              strokeOpacity="0.2"
              strokeWidth={METER_STROKE}
            />
            {arc.kind === "full" && (
              <circle
                cx={METER_CENTER}
                cy={METER_CENTER}
                r={METER_RADIUS}
                fill="none"
                stroke={ringColor}
                strokeWidth={METER_STROKE}
              />
            )}
            {arc.kind === "arc" && (
              <path
                d={arc.path}
                fill="none"
                stroke={ringColor}
                strokeWidth={METER_STROKE}
                strokeLinecap="round"
              />
            )}
          </svg>
          <span className="font-mono text-[11px] font-semibold leading-none tabular-nums text-tx-primary">
            {pct}%
          </span>
        </span>
      ) : null;

    const renderCapsuleBody = (mode: MetricsLayout, id?: string) => (
      <span id={id} className="inline-flex items-center gap-1.5 whitespace-nowrap">
        {priority && mode !== "ctx" && (
          <span className={pressure ? "text-danger font-medium tabular-nums" : "text-tx-secondary"}>{priority}</span>
        )}
        {hasMetrics && (mode === "full" || (mode === "compact" && !priority)) && (
          <span className="dsw-metric-tokens inline-flex items-center gap-1 font-mono tabular-nums text-tx-primary">
            <span className="font-semibold">{totalTokensLabel}</span>
          </span>
        )}
        {hasMetrics && !priority && mode === "full" && (
          <>
            <span className="size-[2px] rounded-full bg-tx-muted/60" aria-hidden="true" />
            <span className="dsw-metric-speed inline-flex items-center gap-0.5 tabular-nums">
              <span className="font-mono font-semibold text-tx-primary">{speedParts.value}</span>
              {speedParts.unit && (
                <span className="font-normal text-[color:color-mix(in_srgb,var(--ui-text-muted)_86%,var(--ui-bg-elevated))]">
                  {" "}{speedParts.unit}
                </span>
              )}
            </span>
          </>
        )}
        {hasMetrics && !priority && mode !== "ctx" && (
          <>
            <span className="size-[2px] rounded-full bg-tx-muted/60" aria-hidden="true" />
            <span className="dsw-metric-cache inline-flex items-center gap-1 tabular-nums">
              <span className="font-normal text-[color:color-mix(in_srgb,var(--ui-text-muted)_86%,var(--ui-bg-elevated))]">
                {t("composer.cachePrefix").trim()}
              </span>
              <span className="font-mono font-semibold text-tx-primary">{cacheTurnStr}%</span>
            </span>
          </>
        )}
        {(hasMetrics || priority) && mode !== "ctx" && contextStats && (
          <span className="size-[2px] rounded-full bg-tx-muted/60" aria-hidden="true" />
        )}
        {renderRingChip()}
        {!contextStats && mode === "ctx" && (
          <span className="font-mono font-semibold tabular-nums text-tx-primary">
            {totalTokensLabel}
          </span>
        )}
      </span>
    );

    const legendSegments = breakdown
      ? [
          {
            key: "system",
            label: t("stats.ctxSystemShort"),
            fullLabel: t("stats.ctxSystemPrompt"),
            colorVar: "var(--dsh-claude-context-system, var(--ui-success))",
            tokens: breakdown.systemPromptTokens,
            pct: breakdown.systemPromptPct,
          },
          {
            key: "messages",
            label: t("stats.ctxMessagesShort"),
            fullLabel: t("stats.ctxConversation"),
            colorVar: "var(--dsh-claude-context-messages, var(--ui-accent))",
            tokens: breakdown.messagesTokens,
            pct: breakdown.messagesPct,
          },
          {
            key: "tools",
            label: t("stats.ctxToolsShort"),
            fullLabel: t("stats.ctxToolsDef"),
            colorVar: "var(--dsh-claude-context-tools, var(--ui-warning))",
            tokens: breakdown.toolsTokens,
            pct: breakdown.toolsPct,
          },
        ]
      : [];

    const showMetrics = hasMetrics && (layout !== "ctx" || !contextStats);
    const triggerLabel = contextStats
      ? [t("stats.ctxUsedTitle") + ` ${pct}%`, priority].filter(Boolean).join(" · ")
      : t("stats.composer.cacheAndCost");

    return (
      <div
        data-composer-metrics="true"
        data-metrics-layout={layout}
        style={style}
        className={`min-w-0 text-[11px] text-tx-tertiary select-none${className ? ` ${className}` : ""}`}
      >
        {/* Off-screen natural width probes for deterministic priority collapse */}
        <div aria-hidden="true" className="dsw-metrics-measure">
          <div ref={fullMeasureRef} className="dsw-metrics-measure-full dsw-metrics-cluster w-max">
            {renderCapsuleBody("full")}
          </div>
          <div ref={compactMeasureRef} className="dsw-metrics-measure-compact dsw-metrics-cluster w-max">
            {renderCapsuleBody("compact")}
          </div>
        </div>

        <div ref={availableRef} className="flex min-w-0 items-center justify-end">
          <div
            className="relative inline-flex shrink-0"
            onMouseEnter={() => {
              if (!suppressed) popover.show();
            }}
            onMouseLeave={popover.scheduleHide}
          >
            <button
              type="button"
              aria-label={triggerLabel}
              aria-labelledby={showMetrics ? metricsId : undefined}
              aria-description={showMetrics ? triggerLabel : undefined}
              aria-expanded={isOpen}
              onFocus={() => {
                if (!suppressed) popover.show();
              }}
              onBlur={popover.scheduleHide}
              onClick={(e) => {
                e.stopPropagation();
                popover.setOpen((prev) => !prev);
              }}
              className="pragent-metrics-trigger dsw-metrics-cluster h-7 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
            >
              {renderCapsuleBody(layout, metricsId)}
            </button>

            {popoverMounted && (
              <div
                role="tooltip"
                data-state={popoverClosing ? "closing" : "open"}
                inert={popoverClosing || undefined}
                aria-hidden={popoverClosing || undefined}
                onMouseEnter={() => {
                  if (!suppressed) popover.show();
                }}
                onMouseLeave={popover.scheduleHide}
                onClick={(e) => e.stopPropagation()}
                className="pragent-metrics-panel absolute bottom-full right-0 z-40 mb-2.5 flex w-[520px] max-w-[min(520px,calc(100cqw_-_44px),calc(100vw_-_24px))] overflow-y-auto overscroll-contain text-[12px] leading-5 dsw-shadow-popover"
              >
            {/* Left test-tube gauge column */}
            {contextStats && (
              <ContextTestTube
                ratio={ratio}
                pct={pct}
                contextWindow={contextStats.contextWindow}
                speedLabel={speedLabel}
              />
            )}

            {/* Right metrics & cache/cost column */}
            <div className="min-w-0 flex-1 p-4 @max-[460px]:p-3">
              {/* Clean header — no settings gear or solid-tube toggle button */}
              <div className="flex items-center justify-between gap-2">
                <span className="text-[14px] font-semibold text-tx-primary">
                  {t("stats.ctxWindowTitle")}
                </span>
              </div>

              {/* Hero percentage & context token window */}
              {contextStats && (
                <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                  <div className="flex items-baseline gap-1.5">
                    <span className="font-mono text-[26px] font-semibold leading-none tabular-nums text-tx-primary">
                      {pct}%
                    </span>
                    <span className="text-[11.5px] text-tx-secondary tabular-nums">
                      {t("stats.composer.ctxUsedShort")} · {remainingPct}%{" "}
                      {t("stats.composer.ctxLeftShort")}
                    </span>
                  </div>
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-tx-secondary">
                    {formatContextTokens(contextStats.estimatedTokens)} /{" "}
                    {formatContextTokens(contextStats.contextWindow)}
                  </span>
                </div>
              )}

              {/* Active model & reasoning label */}
              {displayModelName && (
                <div className="mt-2 flex items-center gap-1.5 text-[11.5px] text-tx-secondary">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                  <span className="truncate font-medium text-tx-primary">
                    {displayModelName}
                    {thinkingLabel ? ` (${thinkingLabel})` : ""}
                  </span>
                </div>
              )}

              {/* Segmented breakdown bar & inline legend */}
              {contextStats && breakdown && (
                <div className="mt-2.5">
                  <div className="relative flex h-[6px] w-full items-center gap-[1.5px] overflow-hidden rounded-full border border-bd-divider bg-[var(--ui-track)]">
                    {legendSegments.map(
                      (seg) =>
                        seg.tokens > 0 && (
                          <div
                            key={seg.key}
                            title={`${seg.fullLabel}: ${formatContextTokens(seg.tokens)} (${seg.pct.toFixed(1)}%)`}
                            className="h-full rounded-full transition-[width] duration-200"
                            style={{
                              width: `${seg.pct}%`,
                              minWidth: "3px",
                              backgroundColor: seg.colorVar,
                            }}
                          />
                        )
                    )}
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute top-0 bottom-0 w-px bg-warning/70"
                      style={{ left: "80%" }}
                    />
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-tx-secondary">
                    {legendSegments.map((seg) => (
                      <span
                        key={seg.key}
                        title={`${seg.fullLabel}: ${formatContextTokens(seg.tokens)} (${seg.pct.toFixed(1)}%)`}
                        className="inline-flex items-center gap-1 whitespace-nowrap"
                      >
                        <span
                          className="h-[7px] w-[7px] shrink-0 rounded-full"
                          style={{ backgroundColor: seg.colorVar }}
                        />
                        <span>{seg.label}</span>
                        <span className="font-mono tabular-nums text-tx-primary">
                          {formatContextTokens(seg.tokens)}
                        </span>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* 3-column KPI strip matching reference screenshot */}
              <div className="pragent-metrics-kpis mt-4 grid grid-cols-[1fr_0.85fr_1.4fr] divide-x divide-bd-divider rounded-[var(--ui-radius-card)] border border-bd-subtle bg-surface/60 @max-[460px]:grid-cols-1 @max-[460px]:divide-x-0 @max-[460px]:divide-y">
                <div className="px-2.5 py-2">
                  <div className="text-[11.5px] text-tx-secondary">{t("stats.composer.speedShort")}</div>
                  <div className="mt-1 flex flex-wrap items-baseline gap-x-1">
                    <span className="font-mono text-[14px] font-semibold tabular-nums text-tx-primary">
                      {speedParts.value}
                    </span>
                    {speedParts.unit && (
                      <span className="text-[11px] text-tx-secondary">{" "}{speedParts.unit}</span>
                    )}
                  </div>
                </div>

                <div className="px-2.5 py-2">
                  <div className="text-[11.5px] text-tx-secondary">{t("stats.composer.ttftShort")}</div>
                  <div className="mt-1 flex flex-wrap items-baseline gap-x-1">
                    <span className="font-mono text-[14px] font-semibold tabular-nums text-tx-primary">
                      {ttftParts.value}
                    </span>
                    {ttftParts.unit && (
                      <span className="text-[11px] text-tx-secondary">{ttftParts.unit}</span>
                    )}
                  </div>
                </div>

                <div className="px-2.5 py-2">
                  <div className="truncate text-[11.5px] text-tx-secondary">
                    {t("stats.composer.cacheTurn")}
                  </div>
                  <div className="mt-1 flex flex-wrap items-baseline gap-x-1.5">
                    <span className="font-mono text-[14px] font-semibold tabular-nums text-tx-primary">
                      {cacheTurnStr}%
                    </span>
                    <span className="text-[11px] tabular-nums text-tx-secondary">
                      {t("stats.composer.avgShort", { pct: avgCacheRounded })}
                    </span>
                  </div>
                </div>
              </div>

              {/* Replaced 5h/weekly quota area with "缓存与费用" session usage & spend */}
              <div className="mt-4 border-t border-bd-divider pt-3">
                <div className="flex min-w-0 items-baseline gap-1.5">
                  <span className="shrink-0 text-[13px] font-semibold text-tx-primary">
                    {t("stats.composer.cacheAndCost")}
                  </span>
                  {hasMetrics && (
                    <span className="truncate font-mono text-[11px] text-tx-secondary tabular-nums">
                      {t("stats.turnsStepsCompact", {
                        turns: metrics.turns,
                        steps: metrics.steps,
                      })}
                    </span>
                  )}
                </div>

                <div className="mt-2 grid grid-cols-2 gap-x-5 gap-y-1.5 text-[12px] text-tx-secondary @max-[460px]:grid-cols-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate">{t("stats.composer.inputTokens")}</span>
                    <span className="font-mono tabular-nums text-tx-primary">
                      {formatContextTokens(metrics.totalInput)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate">{t("stats.composer.avgCache")}</span>
                    <span className="font-mono tabular-nums text-tx-primary">
                      {formatCacheHitRate(metrics.avgCachePct)}%
                    </span>
                  </div>
                  {metrics.totalCacheWrite > 0 && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate">{t("chat.usage.cacheWrite")}</span>
                      <span className="font-mono tabular-nums text-tx-primary">
                        {formatContextTokens(metrics.totalCacheWrite)}
                      </span>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate">{t("chat.usage.output")}</span>
                    <span className="font-mono tabular-nums text-tx-primary">
                      {formatContextTokens(metrics.totalOutput)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate">{t("stats.composer.totalTokens")}</span>
                    <span className="font-mono font-medium tabular-nums text-tx-primary">
                      {totalTokensLabel}
                    </span>
                  </div>
                </div>

                {contextStats && ((contextStats.localCompactedResults ?? 0) > 0 || (contextStats.maskedResults ?? 0) > 0) && (
                  <div className="mt-3 space-y-1 border-t border-bd-divider pt-2 text-[11.5px] text-tx-secondary">
                    {(contextStats.maskedResults ?? 0) > 0 && (
                      <div className="flex items-center justify-between gap-2">
                        <span>{t("stats.composer.observationMask")}</span>
                        <span className="font-mono tabular-nums text-tx-primary">
                          {t("stats.composer.observationMaskDetail", {
                            count: String(contextStats.maskedResults),
                            chars: new Intl.NumberFormat().format(contextStats.maskedSavedChars ?? 0),
                          })}
                        </span>
                      </div>
                    )}
                    {(contextStats.localCompactedResults ?? 0) > 0 && (
                      <div className="flex items-center justify-between gap-2">
                        <span>{t("stats.composer.localCompaction")}</span>
                        <span className="font-mono tabular-nums text-tx-primary">
                          {t("stats.composer.localCompactionDetail", {
                            count: String(contextStats.localCompactedResults),
                            chars: new Intl.NumberFormat().format(contextStats.localCompactionSavedChars ?? 0),
                            shadow: String(contextStats.localShadowFiles ?? 0),
                          })}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                <div className="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-bd-divider pt-2 text-[12px]">
                  <div className="flex items-baseline gap-1.5 text-tx-secondary">
                    <span>{t("stats.composer.turnSpent")}</span>
                    <span className="font-mono tabular-nums text-tx-primary/85">
                      {formatDollarSuffix(metrics.latestTurnCostUsd)}
                    </span>
                  </div>
                  <div className="flex items-baseline gap-1.5">
                    <span className="font-medium text-tx-primary">
                      {t("stats.composer.totalSpent")}
                    </span>
                    <span className="font-mono font-semibold tabular-nums text-accent-ink">
                      {formatDollarSuffix(metrics.totalCostUsd)}
                    </span>
                  </div>
                </div>
              </div>
            </div>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }
);

ComposerMetricsBar.displayName = "ComposerMetricsBar";
