import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Scissors, Zap } from "lucide-react";
import { useConfigStore } from "@/stores/useConfigStore";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { formatCacheHitRate } from "@/lib/agentHelpers";
import { describeRingArc, formatContextTokens, getContextBreakdown } from "@/lib/contextStats";
import { useI18n } from "@/lib/i18n";
import { summarizeComposerMetrics } from "@/lib/sessionMetrics";
import { appToast } from "@/lib/toast";
import { ContextTestTube } from "./ContextTestTube";
import type { ThinkingOption } from "./ModelEffortSelector";
import type { ContextStats, ResolvedModel, ThinkingLevel } from "@/types/ipc";

function splitSpeedParts(tokPerSec: number): { value: string; unit: string } {
  if (!Number.isFinite(tokPerSec) || tokPerSec <= 0) return { value: "—", unit: "" };
  return { value: tokPerSec.toFixed(1), unit: "tok/s" };
}

function formatDetailedSpeed(tokPerSec: number): string {
  if (!Number.isFinite(tokPerSec) || tokPerSec <= 0) return "—";
  return `${tokPerSec.toFixed(1)} tok/s`;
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
    onPopoverOpenChange,
  }) => {
    const linearEntries = useSessionStore((s) => s.current?.linearEntries);
    const hasSession = useSessionStore((s) => Boolean(s.current));
    const isRunning = useSessionStore((s) => s.isRunning);
    const isCompacting = useSessionStore((s) => s.isCompacting);
    const resolvedProviders = useConfigStore((s) => s.bundle?.resolvedProviders);
    const palettePreset = useAppStore((s) => s.experience.palettePreset);
    const { locale, t } = useI18n();

    const metrics = useMemo(
      () => summarizeComposerMetrics(linearEntries, resolvedProviders),
      [linearEntries, resolvedProviders]
    );

    const popover = useHoverPopover();
    const hasMetrics = metrics.turns > 0 || metrics.steps > 0 || metrics.assistantCalls > 0;
    const hasAnyContent = hasMetrics || Boolean(contextStats);

    const availableRef = useRef<HTMLDivElement>(null);
    const fullMeasureRef = useRef<HTMLDivElement>(null);
    const compactMeasureRef = useRef<HTMLDivElement>(null);
    const [layout, setLayout] = useState<MetricsLayout>("ctx");

    const isOpen = hasAnyContent && popover.open;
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
        if (!hasMetrics) {
          setLayout("ctx");
          return;
        }
        const availableWidth = available.getBoundingClientRect().width;
        setLayout(
          availableWidth >= full.getBoundingClientRect().width
            ? "full"
            : availableWidth >= compact.getBoundingClientRect().width
              ? "compact"
              : "ctx"
        );
      };
      measure();
      if (typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(measure);
      observer.observe(available);
      observer.observe(full);
      observer.observe(compact);
      return () => observer.disconnect();
    }, [hasMetrics, hasAnyContent]);

    if (!hasAnyContent) return null;

    const ratio =
      contextStats && Number.isFinite(contextStats.usageRatio)
        ? Math.max(0, Math.min(1, contextStats.usageRatio))
        : 0;
    const pct = Math.min(100, Math.round(ratio * 100));
    const remainingPct = Math.max(0, 100 - pct);
    const arc = describeRingArc(ratio, METER_CENTER, METER_CENTER, METER_RADIUS);
    const ringColor =
      pct > 85
        ? "var(--dsh-claude-context-ring-danger, var(--ui-danger))"
        : pct > 65
          ? "var(--dsh-claude-context-ring-warn, var(--ui-warning))"
          : "var(--dsh-claude-context-ring-ok, var(--pragent-tube-liquid-bottom))";

    const breakdown = contextStats ? getContextBreakdown(contextStats) : null;
    const speedParts = splitSpeedParts(metrics.recent20StreamTokPerSec);
    const speedLabel = formatDetailedSpeed(metrics.recent20StreamTokPerSec);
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
    const displayModelId = model?.id ?? unlistedModelId ?? "";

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
            {palettePreset === "deepseek" && (
              <g stroke="currentColor" strokeOpacity="0.28" strokeWidth="2.4">
                <line x1="24" y1="1.5" x2="24" y2="5.5" />
                <line x1="24" y1="42.5" x2="24" y2="46.5" />
                <line x1="1.5" y1="24" x2="5.5" y2="24" />
                <line x1="42.5" y1="24" x2="46.5" y2="24" />
              </g>
            )}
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
                strokeLinecap={palettePreset === "deepseek" ? "butt" : "round"}
              />
            )}
          </svg>
          <span className="font-mono text-[11px] font-semibold leading-none tabular-nums text-tx-primary">
            {pct}%
          </span>
          {reasoningActive && (
            <span
              className="inline-flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded-[4px] bg-accent-subtle text-accent"
              aria-hidden="true"
            >
              <Zap className="h-2.5 w-2.5 fill-current" strokeWidth={1.8} />
            </span>
          )}
        </span>
      ) : null;

    const renderCapsuleBody = (mode: MetricsLayout) => (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        {hasMetrics && (mode === "full" || mode === "compact") && (
          <span className="dsw-metric-tokens inline-flex items-center gap-1 pl-1.5 font-mono tabular-nums text-tx-primary">
            <span className="font-semibold">{totalTokensLabel}</span>
          </span>
        )}
        {hasMetrics && mode === "full" && (
          <>
            <span className="text-tx-muted/60" aria-hidden="true">·</span>
            <span className="dsw-metric-speed inline-flex items-center gap-0.5 tabular-nums">
              <span className="font-mono font-semibold text-tx-primary">{speedParts.value}</span>
              {speedParts.unit && <span className="text-tx-muted">{speedParts.unit}</span>}
            </span>
          </>
        )}
        {hasMetrics && (mode === "full" || mode === "compact") && (
          <>
            <span className="text-tx-muted/60" aria-hidden="true">·</span>
            <span
              className={`dsw-metric-cache inline-flex items-center gap-1 tabular-nums text-tx-secondary ${
                contextStats ? "pr-0.5" : "pr-1.5"
              }`}
            >
              <span>{t("composer.cachePrefix").trim()}</span>
              <span className="font-mono font-semibold text-tx-primary">{cacheTurnStr}%</span>
            </span>
          </>
        )}
        {renderRingChip()}
        {!contextStats && mode === "ctx" && (
          <span className="px-1.5 font-mono font-semibold tabular-nums text-tx-primary">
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

    const triggerLabel = contextStats
      ? `${t("stats.ctxUsedTitle")} ${pct}%`
      : t("stats.composer.cacheAndCost");

    return (
      <div
        data-composer-metrics="true"
        data-metrics-layout={layout}
        className="relative min-w-0 flex-1 text-[11px] text-tx-tertiary select-none"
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

        <div ref={availableRef} className="flex min-w-0 items-center justify-end pr-0.5">
          <div
            className="inline-flex shrink-0"
            onMouseEnter={() => {
              if (!suppressed) popover.show();
            }}
            onMouseLeave={popover.scheduleHide}
          >
            <button
              type="button"
              aria-label={triggerLabel}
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
              {renderCapsuleBody(layout)}
            </button>
          </div>
        </div>

        {isOpen && (
          <div
            role="tooltip"
            onMouseEnter={popover.show}
            onMouseLeave={popover.scheduleHide}
            onClick={(e) => e.stopPropagation()}
            className="pragent-animate-popover absolute bottom-full right-0 z-40 mb-2.5 flex w-[448px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-[calc(var(--ui-radius-popover)+4px)] border-[0.5px] border-bd-strong bg-elevated text-[11.5px] leading-5 dsw-shadow-popover"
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
            <div className="min-w-0 flex-1 p-3.5">
              {/* Clean header — no settings gear or solid-tube toggle button */}
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12.5px] font-semibold text-tx-primary">
                  {t("stats.ctxWindowTitle")}
                </span>
              </div>

              {/* Hero percentage & context token window */}
              {contextStats && (
                <div className="mt-1.5 flex items-baseline justify-between gap-2">
                  <div className="flex items-baseline gap-1.5">
                    <span className="font-mono text-[23px] font-semibold leading-none tracking-tight tabular-nums text-tx-primary">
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

              {/* Active model & reasoning/id badge */}
              {(displayModelName || displayModelId) && (
                <div className="mt-2 space-y-1">
                  {displayModelName && (
                    <div className="flex items-center gap-1.5 text-[11.5px] text-tx-secondary">
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                      <span className="truncate font-medium text-tx-primary">
                        {displayModelName}
                        {thinkingLabel ? ` (${thinkingLabel})` : ""}
                      </span>
                    </div>
                  )}
                  {displayModelId && (
                    <div className="flex items-center gap-1.5">
                      {reasoningActive && (
                        <span
                          className="inline-flex h-[18px] w-[22px] shrink-0 items-center justify-center rounded-[5px] border-[0.5px] border-accent/25 bg-accent-subtle text-accent"
                          aria-hidden="true"
                        >
                          <Zap className="h-2.5 w-2.5 fill-current" strokeWidth={1.8} />
                        </span>
                      )}
                      <span className="truncate font-mono text-[11.5px] font-medium text-accent-ink">
                        {displayModelId}
                      </span>
                    </div>
                  )}
                </div>
              )}

              {/* Segmented breakdown bar & inline legend */}
              {contextStats && breakdown && (
                <div className="mt-2.5">
                  <div className="relative flex h-[6px] w-full items-center gap-[1.5px] overflow-hidden rounded-full border-[0.5px] border-bd-subtle/80 bg-[var(--ui-track)]">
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
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-tx-secondary">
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
                        <span className="font-mono tabular-nums text-tx-muted">
                          {formatContextTokens(seg.tokens)}
                        </span>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* 3-column KPI strip matching reference screenshot */}
              <div className="mt-3 grid grid-cols-[1fr_0.82fr_1.38fr] divide-x divide-bd-divider overflow-hidden rounded-[10px] border-[0.5px] border-bd-subtle bg-surface/60">
                <div className="px-2.5 py-2">
                  <div className="text-[10.5px] text-tx-muted">{t("stats.composer.speedShort")}</div>
                  <div className="mt-0.5 flex items-baseline gap-0.5 whitespace-nowrap">
                    <span className="font-mono text-[13.5px] font-semibold tabular-nums text-tx-primary">
                      {speedParts.value}
                    </span>
                    {speedParts.unit && (
                      <span className="text-[10px] text-tx-muted">{speedParts.unit}</span>
                    )}
                  </div>
                </div>

                <div className="px-2.5 py-2">
                  <div className="text-[10.5px] text-tx-muted">{t("stats.composer.ttftShort")}</div>
                  <div className="mt-0.5 flex items-baseline gap-0.5 whitespace-nowrap">
                    <span className="font-mono text-[13.5px] font-semibold tabular-nums text-tx-primary">
                      {ttftParts.value}
                    </span>
                    {ttftParts.unit && (
                      <span className="text-[10px] text-tx-muted">{ttftParts.unit}</span>
                    )}
                  </div>
                </div>

                <div className="px-2.5 py-2">
                  <div className="truncate text-[10.5px] text-tx-muted">
                    {t("stats.composer.cacheTurn")}
                  </div>
                  <div className="mt-0.5 flex items-baseline gap-1 whitespace-nowrap">
                    <span className="font-mono text-[13.5px] font-semibold tabular-nums text-tx-primary">
                      {cacheTurnStr}%
                    </span>
                    <span className="text-[10px] tabular-nums text-tx-muted">
                      {t("stats.composer.avgShort", { pct: avgCacheRounded })}
                    </span>
                  </div>
                </div>
              </div>

              {/* Replaced 5h/weekly quota area with "缓存与费用" session usage & spend */}
              <div className="mt-3 border-t-[0.5px] border-bd-divider pt-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-baseline gap-1.5 min-w-0">
                    <span className="text-[11.5px] font-semibold text-tx-primary">
                      {t("stats.composer.cacheAndCost")}
                    </span>
                    {hasMetrics && (
                      <span className="truncate font-mono text-[10px] text-tx-muted tabular-nums">
                        {t("stats.turnsStepsCompact", {
                          turns: metrics.turns,
                          steps: metrics.steps,
                        })}
                      </span>
                    )}
                  </div>
                  <span className="shrink-0 rounded-full bg-success-bg px-2 py-[1px] font-mono text-[10px] font-medium text-success tabular-nums">
                    {t("stats.composer.avgCache", {
                      pct: formatCacheHitRate(metrics.avgCachePct),
                    })}
                  </span>
                </div>

                <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-tx-secondary">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate">{t("chat.usage.uncached")}</span>
                    <span className="font-mono tabular-nums text-tx-primary">
                      {formatContextTokens(metrics.totalInput)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate">{t("chat.usage.cacheRead")}</span>
                    <span className="font-mono tabular-nums text-success">
                      {formatContextTokens(metrics.totalCacheRead)}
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

                <div className="mt-2 flex items-center justify-between gap-3 border-t-[0.5px] border-bd-divider pt-2 text-[11px]">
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
                    <span className="font-mono font-semibold tabular-nums text-accent">
                      {formatDollarSuffix(metrics.totalCostUsd)}
                    </span>
                  </div>
                </div>
              </div>

              {hasSession && contextStats && (
                <button
                  type="button"
                  disabled={isRunning || isCompacting}
                  onClick={() => {
                    popover.hideNow();
                    void useSessionStore
                      .getState()
                      .compactNow()
                      .then(() => appToast.success(t("toast.compacted")))
                      .catch((err) =>
                        appToast.error(err instanceof Error ? err.message : String(err))
                      );
                  }}
                  className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-[var(--ui-radius-pill)] border-[0.5px] border-bd-subtle bg-surface/70 px-2.5 py-1.5 text-[11px] font-medium text-tx-secondary transition-colors hover:border-bd-strong hover:bg-hover hover:text-tx-primary disabled:opacity-40 cursor-pointer"
                >
                  <Scissors className="h-3 w-3 text-accent" />
                  <span>{t(isCompacting ? "ctx.compacting" : "ctx.compactNow")}</span>
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }
);

ComposerMetricsBar.displayName = "ComposerMetricsBar";
