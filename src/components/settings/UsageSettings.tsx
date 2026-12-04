import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Database, Loader2, RefreshCw } from "lucide-react";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import {
  buildHeatmapGrid,
  buildModelChartData,
  buildTokenBreakdownItems,
  formatUsageTokens,
  type UsageChartMode,
  type UsageGranularity,
} from "@/lib/usageStats";
import { formatUsd } from "@/lib/modelPricing";
import { Tooltip } from "@/components/ui/Tooltip";
import type { UsageStatsReport } from "@/types/ipc";

const HEATMAP_CELL_COLORS = [
  "bg-[color-mix(in_srgb,var(--dsw-bg-active)_78%,var(--dsw-border-subtle)_22%)]",
  "bg-[#f6cbb7] dark:bg-[#5c2b1e]",
  "bg-[#ea9b7a] dark:bg-[#8d3e28]",
  "bg-[#dd7149] dark:bg-[#bd5234]",
  "bg-[#c9512d] dark:bg-[#e16a45]",
] as const;

export const UsageSettings: React.FC = () => {
  const { locale, t } = useI18n();
  const [report, setReport] = useState<UsageStatsReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [chartMode, setChartMode] = useState<UsageChartMode>("usage");
  const [granularity, setGranularity] = useState<UsageGranularity>("month");
  const [hoveredCell, setHoveredCell] = useState<{
    date: string;
    tokens: number;
    costUsd: number;
    sessions: number;
    turns: number;
  } | null>(null);
  const [hoveredBucketKey, setHoveredBucketKey] = useState<string | null>(null);
  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const loadUsage = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const next = await api.systemGetUsageStats();
      if (mountedRef.current && seq === reqSeqRef.current) setReport(next);
    } catch (err) {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadUsage();
  }, [loadUsage]);

  const heatmap = useMemo(() => {
    if (!report) return null;
    return buildHeatmapGrid(report.daily, report.today, locale, 52);
  }, [report, locale]);

  const modelChart = useMemo(() => {
    if (!report) return null;
    return buildModelChartData(report, granularity, locale, 6, (count) =>
      t("usage.otherModels", { count })
    );
  }, [report, granularity, locale, t]);

  const breakdownItems = useMemo(() => {
    if (!report) return [];
    return buildTokenBreakdownItems(report.breakdown);
  }, [report]);

  const cardClass =
    "rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] p-4";
  const segWrap =
    "inline-flex items-center rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-surface p-0.5";
  const segBtn = (active: boolean) =>
    `rounded-[calc(var(--ui-radius-pill)-2px)] px-2.5 py-0.5 text-[11.5px] transition-colors cursor-pointer ${
      active
        ? "bg-elevated text-tx-primary font-medium shadow-xs"
        : "text-tx-secondary hover:text-tx-primary"
    }`;

  if (loading && !report) {
    return (
      <div className="flex h-56 items-center justify-center gap-2 text-[12.5px] text-tx-muted">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>{t("usage.loading")}</span>
      </div>
    );
  }

  if (error && !report) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-[var(--ui-radius-card)] border border-danger/35 bg-danger-bg px-4 py-3 text-[12px] text-danger">
        <span className="min-w-0 break-words">{error}</span>
        <button
          type="button"
          onClick={() => void loadUsage()}
          className="inline-flex shrink-0 items-center gap-1 rounded-[var(--ui-radius-pill)] border border-danger/40 bg-elevated px-2.5 py-1 text-[11.5px] font-medium text-danger hover:bg-hover cursor-pointer"
        >
          <RefreshCw className="h-3 w-3" />
          <span>{t("usage.refresh")}</span>
        </button>
      </div>
    );
  }

  if (!report || !heatmap || !modelChart) return null;

  // Nice rounded Y-axis ceiling for bar chart (tokens or USD cost)
  const rawMax = Math.max(1, modelChart.maxBucketTokens);
  const pow = Math.pow(10, Math.floor(Math.log10(rawMax)));
  const niceMax = Math.ceil(rawMax / pow) * pow;

  const rawMaxCost = Math.max(0.01, modelChart.maxBucketCostUsd);
  const costPow = Math.pow(10, Math.floor(Math.log10(rawMaxCost)));
  const niceMaxCost = Math.ceil((rawMaxCost / costPow) * 2) / 2 * costPow;

  const yTicks =
    chartMode === "share"
      ? [100, 75, 50, 25, 0]
      : chartMode === "cost"
        ? [niceMaxCost, niceMaxCost * 0.75, niceMaxCost * 0.5, niceMaxCost * 0.25, 0]
        : [niceMax, Math.round(niceMax * 0.75), Math.round(niceMax * 0.5), Math.round(niceMax * 0.25), 0];

  // SVG Donut ring arc segments
  const radius = 38;
  const circumference = 2 * Math.PI * radius;
  let cumulativeDash = 0;
  const activeBreakdown = breakdownItems.filter((b) => b.tokens > 0);

  return (
    <div className="max-w-[740px] space-y-4">
      {/* Header row (pr-10 keeps clear of SettingsModal top-right close button) */}
      <div className="flex flex-wrap items-center justify-between gap-2 pr-10">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 className="text-[14px] font-semibold text-tx-primary">{t("settings.nav.usage")}</h3>
          <span className="text-[11.5px] text-tx-muted tabular-nums">
            {t("usage.summaryLine", {
              days: String(report.activeDays),
              sessions: String(report.totalSessions),
              turns: String(report.totalTurns),
            })}
            {" · "}
            {t("usage.costTotalLabel", { cost: formatUsd(report.totalCostUsd ?? 0) })}
          </span>
        </div>
        <button
          type="button"
          onClick={() => void loadUsage()}
          disabled={loading}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1 text-[11.5px] text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
          <span>{t("usage.refresh")}</span>
        </button>
      </div>

      {error && (
        <div role="alert" className="rounded-[var(--ui-radius-card)] border border-danger/35 bg-danger-bg px-3 py-2 text-[12px] text-danger">
          {error}
        </div>
      )}

      {/* Card 1: Activity Heatmap */}
      <section className={cardClass} aria-label={t("usage.heatmapTitle")}>
        <div className="mb-2 flex items-center justify-between gap-2 text-[12px]">
          <span className="font-medium text-tx-primary">{t("usage.heatmapTitle")}</span>
          <span className="min-h-[16px] font-mono text-[11px] text-tx-muted tabular-nums">
            {hoveredCell
              ? `${hoveredCell.date} · ${formatUsageTokens(hoveredCell.tokens, locale)} tokens · ${formatUsd(hoveredCell.costUsd)} (${hoveredCell.turns} ${t("usage.turnsUnit")})`
              : ""}
          </span>
        </div>

        <div className="flex w-full flex-col gap-1.5">
          <div className="flex items-stretch gap-1.5">
            {/* Weekday labels (Mon, Wed, Fri) */}
            <div className="grid shrink-0 grid-rows-7 gap-[2px] py-[3px] pr-1 text-[10px] leading-none text-tx-muted select-none">
              <span />
              <span className="flex items-center">{t("usage.weekday.mon")}</span>
              <span />
              <span className="flex items-center">{t("usage.weekday.wed")}</span>
              <span />
              <span className="flex items-center">{t("usage.weekday.fri")}</span>
              <span />
            </div>

            {/* 52 weeks × 7 days fitting card width with breathing room for today's outline */}
            <div
              style={{ gridTemplateColumns: `repeat(${heatmap.weeks.length}, minmax(0, 1fr))` }}
              className="grid min-w-0 flex-1 gap-[2px] p-[3px]"
            >
              {heatmap.weeks.map((col, wIdx) => (
                <div key={wIdx} className="grid grid-rows-7 gap-[2px]">
                  {col.map((cell) => (
                    <Tooltip
                      key={cell.date}
                      disabled={cell.isFuture}
                      delayMs={180}
                      content={`${cell.date}: ${formatUsageTokens(cell.tokens, locale)} tokens · ${formatUsd(cell.costUsd)}`}
                    >
                      <div
                        role={cell.isFuture ? undefined : "button"}
                        tabIndex={cell.isFuture ? -1 : 0}
                        aria-label={cell.isFuture ? undefined : `${cell.date}: ${formatUsageTokens(cell.tokens, locale)} tokens, ${formatUsd(cell.costUsd)}`}
                        onMouseEnter={() =>
                          !cell.isFuture &&
                          setHoveredCell({
                            date: cell.date,
                            tokens: cell.tokens,
                            costUsd: cell.costUsd,
                            sessions: cell.sessions,
                            turns: cell.turns,
                          })
                        }
                        onFocus={() =>
                          !cell.isFuture &&
                          setHoveredCell({
                            date: cell.date,
                            tokens: cell.tokens,
                            costUsd: cell.costUsd,
                            sessions: cell.sessions,
                            turns: cell.turns,
                          })
                        }
                        onMouseLeave={() => setHoveredCell(null)}
                        onBlur={() => setHoveredCell(null)}
                        className={`w-full aspect-square rounded-[2px] transition-opacity focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-accent ${
                          cell.isFuture
                            ? "opacity-25 " + HEATMAP_CELL_COLORS[0]
                            : HEATMAP_CELL_COLORS[cell.level]
                        } ${cell.isToday ? "outline outline-1 outline-offset-1 outline-tx-primary" : ""}`}
                      />
                    </Tooltip>
                  ))}
                </div>
              ))}
            </div>
          </div>

          {/* Month marks & intensity legend */}
          <div className="flex items-center justify-between gap-2 pl-6 pt-0.5 text-[10.5px] text-tx-muted">
            <div className="relative h-4 flex-1">
              {heatmap.months.map((m) => (
                <span
                  key={`${m.weekIndex}-${m.label}`}
                  style={{
                    left: `${(m.weekIndex / heatmap.weeks.length) * 100}%`,
                    transform: m.weekIndex >= heatmap.weeks.length - 4 ? "translateX(-100%)" : undefined,
                  }}
                  className="absolute top-0 whitespace-nowrap"
                >
                  {m.label}
                </span>
              ))}
            </div>
            <div className="flex shrink-0 items-center gap-1 text-[10.5px] text-tx-muted">
              <span>{t("usage.less")}</span>
              {HEATMAP_CELL_COLORS.map((cls, idx) => (
                <span key={idx} className={`inline-block h-2.5 w-2.5 rounded-[2px] ${cls}`} />
              ))}
              <span>{t("usage.more")}</span>
            </div>
          </div>
        </div>
      </section>

      {/* Card 2: Model Distribution */}
      <section className={cardClass} aria-label={t("usage.modelDistTitle")}>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-baseline gap-2.5">
            <span className="text-[13px] font-semibold text-tx-primary">
              {t("usage.modelDistTitle")}
            </span>
            <span className="text-[12px] text-tx-muted tabular-nums">
              {chartMode === "cost"
                ? `${t("usage.totalLabel")} ${formatUsd(report.totalCostUsd ?? 0)}`
                : `${t("usage.totalLabel")} ${formatUsageTokens(report.totalTokens, locale)} · ${formatUsd(report.totalCostUsd ?? 0)}`}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className={segWrap} role="group" aria-label={t("usage.modeGroup")}>
              <button
                type="button"
                aria-pressed={chartMode === "usage"}
                onClick={() => setChartMode("usage")}
                className={segBtn(chartMode === "usage")}
              >
                {t("usage.mode.usage")}
              </button>
              <button
                type="button"
                aria-pressed={chartMode === "cost"}
                onClick={() => setChartMode("cost")}
                className={segBtn(chartMode === "cost")}
              >
                {t("usage.mode.cost")}
              </button>
              <button
                type="button"
                aria-pressed={chartMode === "share"}
                onClick={() => setChartMode("share")}
                className={segBtn(chartMode === "share")}
              >
                {t("usage.mode.share")}
              </button>
            </div>

            <div className={segWrap} role="group" aria-label={t("usage.granularityGroup")}>
              <button
                type="button"
                aria-pressed={granularity === "day"}
                onClick={() => setGranularity("day")}
                className={segBtn(granularity === "day")}
              >
                {t("usage.granularity.day")}
              </button>
              <button
                type="button"
                aria-pressed={granularity === "week"}
                onClick={() => setGranularity("week")}
                className={segBtn(granularity === "week")}
              >
                {t("usage.granularity.week")}
              </button>
              <button
                type="button"
                aria-pressed={granularity === "month"}
                onClick={() => setGranularity("month")}
                className={segBtn(granularity === "month")}
              >
                {t("usage.granularity.month")}
              </button>
            </div>
          </div>
        </div>

        {/* Stacked bar chart with Y gridlines */}
        <div className="relative flex gap-2.5">
          {/* Y-axis ticks */}
          <div className="flex h-[180px] flex-col justify-between pb-5 text-right font-mono text-[10.5px] text-tx-muted tabular-nums select-none">
            {yTicks.map((tick, idx) => (
              <span key={idx} className="leading-none">
                {chartMode === "share"
                  ? `${tick}%`
                  : chartMode === "cost"
                    ? tick === 0
                      ? "$0"
                      : formatUsd(tick)
                    : formatUsageTokens(tick, locale)}
              </span>
            ))}
          </div>

          {/* Gridlines + Bars */}
          <div className="relative flex-1">
            <div className="relative h-[160px] border-b border-bd-subtle">
              {[0, 25, 50, 75].map((pct) => (
                <div
                  key={pct}
                  style={{ top: `${pct}%` }}
                  className="pointer-events-none absolute inset-x-0 border-t border-bd-subtle/50"
                />
              ))}

              <div className="relative z-10 flex h-full items-end justify-around gap-1.5 px-2">
                {modelChart.buckets.map((bucket) => {
                  const totalMetric =
                    chartMode === "cost" ? bucket.totalCostUsd : bucket.totalTokens;
                  const maxMetric = chartMode === "cost" ? niceMaxCost : niceMax;
                  const totalHeightPct =
                    totalMetric <= 0
                      ? 0
                      : chartMode === "share"
                        ? 100
                        : Math.max(2, (totalMetric / maxMetric) * 100);
                  const isHovered = hoveredBucketKey === bucket.bucketKey;

                  return (
                    <div
                      key={bucket.bucketKey}
                      tabIndex={bucket.totalTokens > 0 || bucket.totalCostUsd > 0 ? 0 : undefined}
                      onMouseEnter={() => setHoveredBucketKey(bucket.bucketKey)}
                      onFocus={() => setHoveredBucketKey(bucket.bucketKey)}
                      onMouseLeave={() => setHoveredBucketKey(null)}
                      onBlur={() => setHoveredBucketKey(null)}
                      className="relative flex h-full flex-1 flex-col items-center justify-end focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent"
                    >
                      {isHovered && (bucket.totalTokens > 0 || bucket.totalCostUsd > 0) && (
                        <div className="pointer-events-none absolute -top-2 z-20 -translate-y-full whitespace-nowrap rounded-[var(--ui-radius-pill)] border border-bd-strong bg-elevated px-2.5 py-1 text-[10.5px] text-tx-primary dsw-shadow-popover">
                          <span className="font-medium">{bucket.label}:</span>{" "}
                          <span className="font-mono tabular-nums">
                            {formatUsageTokens(bucket.totalTokens, locale)} · {formatUsd(bucket.totalCostUsd)}
                          </span>
                        </div>
                      )}

                      <div
                        style={{ height: `${totalHeightPct}%` }}
                        className={`flex w-full max-w-[34px] flex-col-reverse overflow-hidden rounded-t-[4px] transition-opacity ${
                          isHovered ? "opacity-90" : ""
                        }`}
                      >
                        {bucket.segments.map((seg) => {
                          const segRatio =
                            chartMode === "cost"
                              ? bucket.totalCostUsd > 0
                                ? (seg.costUsd / bucket.totalCostUsd) * 100
                                : 0
                              : bucket.totalTokens > 0
                                ? (seg.tokens / bucket.totalTokens) * 100
                                : 0;
                          const displayPct = chartMode === "cost" ? seg.costPct : seg.pct;
                          return (
                            <Tooltip
                              key={seg.key}
                              delayMs={180}
                              content={`${seg.label}: ${formatUsageTokens(seg.tokens, locale)} · ${formatUsd(seg.costUsd)} (${displayPct.toFixed(1)}%)`}
                            >
                              <div
                                style={{
                                  height: `${segRatio}%`,
                                  backgroundColor: seg.color,
                                }}
                                className="w-full border-t border-canvas/40 last:border-t-0"
                              />
                            </Tooltip>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* X-axis labels */}
            <div className="flex justify-around gap-1.5 px-2 pt-1.5 text-[10.5px] text-tx-muted">
              {modelChart.buckets.map((bucket) => (
                <span key={bucket.bucketKey} className="flex-1 truncate text-center">
                  {bucket.label}
                </span>
              ))}
            </div>
          </div>
        </div>

        {/* Model legend */}
        {modelChart.series.length > 0 ? (
          <div className="mt-4 flex flex-wrap items-center justify-center gap-x-4 gap-y-1.5 text-[11.5px]">
            {modelChart.series.map((s) => (
              <div key={s.key} className="inline-flex items-center gap-1.5">
                <span
                  style={{ backgroundColor: s.color }}
                  className="inline-block h-2.5 w-2.5 shrink-0 rounded-[3px]"
                />
                <span className="text-tx-secondary">{s.label}</span>
                <span className="font-medium text-tx-primary tabular-nums">
                  {formatUsageTokens(s.totalTokens, locale)} · {formatUsd(s.totalCostUsd)}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="mt-3 text-center text-[11.5px] text-tx-muted">{t("usage.empty")}</div>
        )}
      </section>

      {/* Card 3: Token Breakdown Donut */}
      <section className={cardClass} aria-label={t("usage.tokenStatsTitle")}>
        <div className="mb-3 flex items-center gap-2 text-[13px] font-semibold text-tx-primary">
          <Database className="h-3.5 w-3.5 text-tx-tertiary" strokeWidth={1.6} />
          <span>{t("usage.tokenStatsTitle")}</span>
        </div>

        <div className="flex flex-wrap items-center gap-6">
          {/* SVG Donut Chart */}
          <div className="relative flex h-[108px] w-[108px] shrink-0 items-center justify-center">
            <svg viewBox="0 0 100 100" shapeRendering="geometricPrecision" className="h-full w-full">
              <circle
                cx="50"
                cy="50"
                r={radius}
                fill="none"
                stroke="var(--dsw-bg-active)"
                strokeWidth="12"
              />
              <g transform="rotate(-90 50 50)">
                {activeBreakdown.map((item) => {
                  const segLen = (item.pct / 100) * circumference;
                  const dashOffset = -cumulativeDash;
                  cumulativeDash += segLen;
                  return (
                    <circle
                      key={item.id}
                      cx="50"
                      cy="50"
                      r={radius}
                      fill="none"
                      stroke={item.color}
                      strokeWidth="12"
                      strokeDasharray={`${segLen} ${circumference}`}
                      strokeDashoffset={dashOffset}
                    />
                  );
                })}
              </g>
            </svg>
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
              <span className="text-[12.5px] font-semibold leading-tight text-tx-primary tabular-nums">
                {formatUsageTokens(report.totalTokens, locale)}
              </span>
              <span className="text-[10px] text-tx-muted">{t("usage.totalLabel")}</span>
            </div>
          </div>

          {/* 4x2 Categories Grid */}
          <div className="grid min-w-0 flex-1 grid-cols-2 gap-x-5 gap-y-2.5 sm:grid-cols-4">
            {breakdownItems.map((item) => (
              <div key={item.id} className="min-w-0">
                <div className="flex items-center justify-between gap-1.5 text-[11.5px]">
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <span
                      style={{ backgroundColor: item.color }}
                      className="inline-block h-2.5 w-2.5 shrink-0 rounded-[3px]"
                    />
                    <span className="truncate font-medium text-tx-primary">
                      {t(item.labelKey)}
                    </span>
                  </span>
                  <span className="shrink-0 font-mono text-[11px] font-medium text-tx-primary tabular-nums">
                    {item.pct.toFixed(1)}%
                  </span>
                </div>
                <div className="mt-0.5 pl-4 font-mono text-[10.5px] text-tx-muted tabular-nums">
                  ≈{formatUsageTokens(item.tokens, locale)}
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
};
