import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BarChart3, ChevronDown, ChevronUp, RefreshCw, X } from "lucide-react";
import { AnimatedNumber } from "@/components/ui/AnimatedNumber";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import {
  buildModelChartData,
  buildTokenBreakdownItems,
  buildUsageModelRows,
  computeCacheHitRate,
  computeNiceAxisCeiling,
  formatUsageInteger,
  formatUsageTokens,
  formatUsageUsd,
  type BreakdownItem,
  type ModelChartBucket,
  type UsageChartMode,
  type UsageGranularity,
  type UsageModelSort,
} from "@/lib/usageStats";
import { Tooltip } from "@/components/ui/Tooltip";
import { appToast } from "@/lib/toast";
import { useConfigStore } from "@/stores/useConfigStore";
import {
  evaluateUsageBudget,
} from "@/lib/usageBudget";
import {
  describeBudgetMetric,
  usageBudgetMetricLabel,
} from "@/lib/usageBudgetFormat";
import { checkUsageBudgetReminder } from "@/lib/usageBudgetReminder";
import type { UsageStatsReport } from "@/types/ipc";
import { SettingsPageHeader } from "./SettingsPageHeader";

const DEFAULT_VISIBLE_MODELS = 8;
const MAX_NAMED_SERIES = 6;

const CARD_SHELL =
  "rounded-[14px] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)]";
const SEG_WRAP =
  "pragent-segmented inline-flex items-center rounded-[9px] border border-bd-subtle bg-surface p-0.5";

function segBtnClass(active: boolean): string {
  return `rounded-[7px] px-2.5 py-1 text-[11.5px] leading-none transition-colors cursor-pointer ${
    active
      ? "bg-elevated text-tx-primary font-medium shadow-xs"
      : "text-tx-secondary hover:text-tx-primary"
  }`;
}

interface KpiCardProps {
  label: string;
  value: React.ReactNode;
  meta: string;
  accentDot?: boolean;
}

const KpiCard: React.FC<KpiCardProps> = ({ label, value, meta, accentDot = false }) => (
  <div className="min-w-0 rounded-[12px] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] px-4 py-3.5">
    <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-tx-muted">
      {accentDot && (
        <span aria-hidden="true" className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
      )}
      <span className="truncate">{label}</span>
    </div>
    <div className="mt-2 truncate text-[22px] font-semibold leading-none tracking-[-0.025em] text-tx-primary tabular-nums sm:text-[24px]">
      {value}
    </div>
    <div className="mt-2 truncate text-[11px] leading-snug text-tx-muted tabular-nums">
      {meta}
    </div>
  </div>
);

interface BucketPopoverProps {
  bucket: ModelChartBucket;
  side: "left" | "right";
  chartMode: UsageChartMode;
  locale: "zh-CN" | "en";
  totalTokens: number;
  totalCostUsd: number;
  formatMore: (count: number) => string;
}

const BucketPopover: React.FC<BucketPopoverProps> = ({
  bucket,
  side,
  chartMode,
  locale,
  totalTokens,
  totalCostUsd,
  formatMore,
}) => {
  const ordered = [...bucket.segments].sort((a, b) =>
    chartMode === "cost" ? b.costUsd - a.costUsd : b.tokens - a.tokens
  );
  const top = ordered.slice(0, 5);
  const hiddenCount = ordered.length - top.length;
  const sideCls = side === "left" ? "right-full mr-2.5" : "left-full ml-2.5";

  return (
    <div
      className={`pointer-events-none absolute top-2 z-30 w-[232px] rounded-[10px] border border-bd-strong bg-elevated px-3 py-2.5 dsw-shadow-popover ${sideCls}`}
    >
      <div className="mb-1.5 flex items-baseline justify-between gap-2 border-b border-bd-divider pb-1.5">
        <span className="font-mono text-[11px] font-medium text-tx-primary">{bucket.label}</span>
        <span className="font-mono text-[11px] text-tx-secondary tabular-nums">
          {formatUsageTokens(totalTokens, locale)} · {formatUsageUsd(totalCostUsd, locale)}
        </span>
      </div>
      <div className="space-y-1">
        {top.map((seg) => {
          const share =
            chartMode === "cost"
              ? totalCostUsd > 0 ? (seg.costUsd / totalCostUsd) * 100 : 0
              : totalTokens > 0 ? (seg.tokens / totalTokens) * 100 : 0;
          return (
            <div key={seg.key} className="flex items-center justify-between gap-2 text-[11px]">
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="inline-block h-2 w-2 shrink-0 rounded-[2px]"
                  style={{ backgroundColor: seg.color }}
                />
                <span className="truncate font-mono text-tx-secondary">{seg.label}</span>
              </span>
              <span className="shrink-0 font-mono text-tx-primary tabular-nums">
                {chartMode === "cost"
                  ? formatUsageUsd(seg.costUsd, locale)
                  : chartMode === "share"
                    ? `${share.toFixed(1)}%`
                    : formatUsageTokens(seg.tokens, locale)}
              </span>
            </div>
          );
        })}
        {hiddenCount > 0 && (
          <div className="pt-0.5 text-right text-[11px] text-tx-muted">
            {formatMore(hiddenCount)}
          </div>
        )}
      </div>
    </div>
  );
};

export const UsageSettings: React.FC = () => {
  const { locale, t } = useI18n();
  const [report, setReport] = useState<UsageStatsReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [chartMode, setChartMode] = useState<UsageChartMode>("usage");
  const [granularity, setGranularity] = useState<UsageGranularity>("month");
  const [sortBy, setSortBy] = useState<UsageModelSort>("tokens");
  const [selectedSeriesKey, setSelectedSeriesKey] = useState<string | null>(null);
  const [hoveredSeriesKey, setHoveredSeriesKey] = useState<string | null>(null);
  const [hoveredBucketKey, setHoveredBucketKey] = useState<string | null>(null);
  const [hoveredBreakdownId, setHoveredBreakdownId] = useState<BreakdownItem["id"] | null>(null);
  const [showAllModels, setShowAllModels] = useState(false);

  const bundle = useConfigStore((s) => s.bundle);
  const saveSettings = useConfigStore((s) => s.saveSettings);
  const savedBudget = bundle?.globalSettings?.usageBudget;
  const [budgetDraft, setBudgetDraft] = useState({
    dailyCostUsd: "",
    monthlyCostUsd: "",
    dailyTokens: "",
    monthlyTokens: "",
  });
  const [budgetSaving, setBudgetSaving] = useState(false);
  const [budgetError, setBudgetError] = useState<string | null>(null);

  useEffect(() => {
    setBudgetDraft({
      dailyCostUsd: savedBudget?.dailyCostUsd != null ? String(savedBudget.dailyCostUsd) : "",
      monthlyCostUsd: savedBudget?.monthlyCostUsd != null ? String(savedBudget.monthlyCostUsd) : "",
      dailyTokens: savedBudget?.dailyTokens != null ? String(savedBudget.dailyTokens) : "",
      monthlyTokens: savedBudget?.monthlyTokens != null ? String(savedBudget.monthlyTokens) : "",
    });
  }, [
    savedBudget?.dailyCostUsd,
    savedBudget?.monthlyCostUsd,
    savedBudget?.dailyTokens,
    savedBudget?.monthlyTokens,
  ]);

  const budgetEvaluation = useMemo(
    () => evaluateUsageBudget(report, savedBudget),
    [report, savedBudget]
  );

  const saveBudget = async () => {
    const parse = (raw: string, integer: boolean): number | undefined | null => {
      const trimmed = raw.trim();
      if (!trimmed) return undefined;
      const value = Number(trimmed);
      if (!Number.isFinite(value) || value <= 0) return null;
      const normalized = integer ? Math.floor(value) : value;
      return normalized > 0 ? normalized : null;
    };
    const dailyCostUsd = parse(budgetDraft.dailyCostUsd, false);
    const monthlyCostUsd = parse(budgetDraft.monthlyCostUsd, false);
    const dailyTokens = parse(budgetDraft.dailyTokens, true);
    const monthlyTokens = parse(budgetDraft.monthlyTokens, true);
    if (
      dailyCostUsd === null ||
      monthlyCostUsd === null ||
      dailyTokens === null ||
      monthlyTokens === null
    ) {
      setBudgetError(t("usage.budget.invalid"));
      return;
    }
    setBudgetSaving(true);
    setBudgetError(null);
    try {
      await saveSettings(
        { usageBudget: { dailyCostUsd, monthlyCostUsd, dailyTokens, monthlyTokens } },
        "global"
      );
      appToast.success(t("usage.budget.saved"));
      void checkUsageBudgetReminder({ skipThrottle: true });
    } catch (err) {
      setBudgetError(err instanceof Error ? err.message : String(err));
    } finally {
      setBudgetSaving(false);
    }
  };

  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadUsage = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const next = await api.systemGetUsageStats();
      if (mountedRef.current && seq === reqSeqRef.current) {
        setReport(next);
      }
    } catch (err) {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadUsage();
  }, [loadUsage]);

  const modelChart = useMemo(() => {
    if (!report) return null;
    return buildModelChartData(report, granularity, locale, MAX_NAMED_SERIES, (count) =>
      t("usage.otherModels", { count })
    );
  }, [report, granularity, locale, t]);

  // 刷新后若原先筛选的系列已不存在，则在派生阶段自动回退为全量视图。
  const activeSelectedSeries = useMemo(() => {
    if (!selectedSeriesKey || !modelChart) return null;
    return modelChart.series.some((s) => s.key === selectedSeriesKey) ? selectedSeriesKey : null;
  }, [selectedSeriesKey, modelChart]);

  const topSeriesKeys = useMemo(() => {
    if (!modelChart) return new Set<string>();
    return new Set(modelChart.series.filter((s) => !s.isOther).map((s) => s.key));
  }, [modelChart]);

  const modelRows = useMemo(() => {
    if (!report || !modelChart) return [];
    return buildUsageModelRows(report, modelChart.seriesColorByKey, topSeriesKeys, sortBy);
  }, [report, modelChart, topSeriesKeys, sortBy]);

  const breakdownItems = useMemo(() => {
    if (!report) return [];
    return buildTokenBreakdownItems(report.breakdown).sort((a, b) => b.tokens - a.tokens);
  }, [report]);

  // 根据当前是否隔离了单个模型系列，动态计算柱状图桶值与纵轴上限。
  const displayChart = useMemo(() => {
    if (!modelChart) return null;
    let maxTokens = 0;
    let maxCost = 0;
    let totalTokens = 0;
    let totalCostUsd = 0;
    const buckets = modelChart.buckets.map((bucket) => {
      const segments = activeSelectedSeries
        ? bucket.segments.filter((s) => s.key === activeSelectedSeries)
        : bucket.segments;
      const bTokens = segments.reduce((sum, s) => sum + s.tokens, 0);
      const bCost = segments.reduce((sum, s) => sum + s.costUsd, 0);
      totalTokens += bTokens;
      totalCostUsd += bCost;
      if (bTokens > maxTokens) maxTokens = bTokens;
      if (bCost > maxCost) maxCost = bCost;
      return {
        ...bucket,
        segments,
        totalTokens: bTokens,
        totalCostUsd: bCost,
      };
    });
    return { buckets, maxTokens, maxCost, totalTokens, totalCostUsd };
  }, [modelChart, activeSelectedSeries]);

  const toggleSeriesFilter = useCallback((seriesKey: string) => {
    setSelectedSeriesKey((prev) => (prev === seriesKey ? null : seriesKey));
  }, []);

  if (loading && !report) {
    return (
      <div role="status" className="w-full space-y-5">
        <span className="sr-only">{t("usage.loading")}</span>
        <div className="space-y-2" aria-hidden="true">
          <div className="pragent-skeleton h-6 w-36" />
          <div className="pragent-skeleton h-3.5 w-64" />
        </div>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4" aria-hidden="true">
          {[0, 1, 2, 3].map((idx) => (
            <div
              key={idx}
              className="rounded-[12px] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] px-4 py-3.5"
            >
              <div className="pragent-skeleton h-3 w-16" />
              <div className="pragent-skeleton mt-3 h-6 w-24" />
              <div className="pragent-skeleton mt-2.5 h-3 w-20" />
            </div>
          ))}
        </div>
        <div className={`${CARD_SHELL} p-5`} aria-hidden="true">
          <div className="pragent-skeleton h-4 w-40" />
          <div className="pragent-skeleton mt-4 h-44 w-full" />
        </div>
      </div>
    );
  }

  if (error && !report) {
    return (
      <div
        role="alert"
        className="flex items-center justify-between gap-3 rounded-[12px] border border-danger/35 bg-danger-bg px-4 py-3 text-[12px] text-danger"
      >
        <span className="min-w-0 break-words">{error}</span>
        <button
          type="button"
          onClick={() => void loadUsage()}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-[8px] border border-danger/40 bg-elevated px-2.5 py-1 text-[11.5px] font-medium text-danger hover:bg-hover cursor-pointer"
        >
          <RefreshCw className="h-3 w-3" />
          <span>{t("usage.refresh")}</span>
        </button>
      </div>
    );
  }

  if (!report || !modelChart || !displayChart) return null;

  const totalInput = report.totalInputTokens ?? 0;
  const totalOutput = report.totalOutputTokens ?? 0;
  const totalCacheRead = report.totalCacheReadTokens ?? 0;
  const totalCostUsd = report.totalCostUsd ?? 0;
  const cacheHitRate = computeCacheHitRate(totalCacheRead, totalInput);
  const avgCostPerMillion =
    report.totalTokens > 0 && totalCostUsd > 0
      ? (totalCostUsd / report.totalTokens) * 1_000_000
      : null;

  const ioSum = totalInput + totalOutput;
  const inputSharePct = ioSum > 0 ? (totalInput / ioSum) * 100 : 0;
  const outputSharePct = ioSum > 0 ? (totalOutput / ioSum) * 100 : 0;

  const niceMaxTokens = computeNiceAxisCeiling(displayChart.maxTokens, 100);
  const niceMaxCost = computeNiceAxisCeiling(displayChart.maxCost, 0.04);
  const yTicks =
    chartMode === "share"
      ? [100, 75, 50, 25, 0]
      : chartMode === "cost"
        ? [niceMaxCost, niceMaxCost * 0.75, niceMaxCost * 0.5, niceMaxCost * 0.25, 0]
        : [
            niceMaxTokens,
            niceMaxTokens * 0.75,
            niceMaxTokens * 0.5,
            niceMaxTokens * 0.25,
            0,
          ];

  const barMaxWidthClass =
    granularity === "month"
      ? "max-w-[52px]"
      : granularity === "week"
        ? "max-w-[30px]"
        : "max-w-[24px]";

  const windowLabel =
    granularity === "day"
      ? t("usage.window.day")
      : granularity === "week"
        ? t("usage.window.week")
        : t("usage.window.month");

  const activeBreakdown = breakdownItems.filter((item) => item.tokens > 0);
  const visibleModelRows = showAllModels ? modelRows : modelRows.slice(0, DEFAULT_VISIBLE_MODELS);
  const hasMoreModels = modelRows.length > DEFAULT_VISIBLE_MODELS;
  const activeSeriesMeta = activeSelectedSeries
    ? modelChart.series.find((s) => s.key === activeSelectedSeries)
    : undefined;

  return (
    <div className="w-full space-y-5">
      {/* Header */}
      <div>
        <SettingsPageHeader
          title={t("usage.title")}
          actions={
            <button
              type="button"
              onClick={() => void loadUsage()}
              disabled={loading}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-[8px] border border-bd-subtle bg-surface px-3 py-1.5 text-[12px] font-medium text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} strokeWidth={1.6} />
              <span>{t("usage.refresh")}</span>
            </button>
          }
        />
        <p className="mt-1.5 text-[12.5px] text-tx-muted">{t("usage.subtitle")}</p>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-[10px] border border-danger/35 bg-danger-bg px-3.5 py-2.5 text-[12px] text-danger"
        >
          {error}
        </div>
      )}

      {/* KPI Strip */}
      <section className="grid grid-cols-2 gap-3 sm:grid-cols-4" aria-label={t("usage.title")}>
        <KpiCard
          label={t("usage.kpi.totalTokens")}
          value={<AnimatedNumber value={report.totalTokens} format={(n) => formatUsageTokens(Math.round(n), locale)} />}
          meta={
            ioSum > 0
              ? t("usage.kpi.ioSplit", {
                  input: formatUsageTokens(totalInput, locale),
                  output: formatUsageTokens(totalOutput, locale),
                })
              : "—"
          }
          accentDot
        />
        <KpiCard
          label={t("usage.kpi.totalCost")}
          value={<AnimatedNumber value={totalCostUsd} format={(n) => formatUsageUsd(n, locale)} />}
          meta={
            avgCostPerMillion !== null
              ? t("usage.kpi.avgCostPerMillion", { rate: formatUsageUsd(avgCostPerMillion, locale) })
              : t("usage.kpi.noPricing")
          }
        />
        <KpiCard
          label={t("usage.kpi.cacheHitRate")}
          value={
            cacheHitRate !== null ? (
              <AnimatedNumber value={cacheHitRate} format={(n) => `${n.toFixed(1)}%`} />
            ) : (
              "—"
            )
          }
          meta={
            totalCacheRead > 0
              ? t("usage.kpi.cacheReadSub", { tokens: formatUsageTokens(totalCacheRead, locale) })
              : t("usage.kpi.noCacheData")
          }
        />
        <KpiCard
          label={t("usage.kpi.turns")}
          value={<AnimatedNumber value={report.totalTurns} format={(n) => formatUsageInteger(Math.round(n), locale)} />}
          meta={t("usage.kpi.sessionsAndDays", {
            sessions: formatUsageInteger(report.totalSessions, locale),
            days: formatUsageInteger(report.activeDays, locale),
          })}
        />
      </section>

      {/* Usage budget */}
      <section className={`${CARD_SHELL} space-y-4 p-4 sm:p-5`} aria-label={t("usage.budget.title")}>
        <div>
          <h2 className="text-[14px] font-semibold text-tx-primary">{t("usage.budget.title")}</h2>
          <p className="mt-1 text-[12px] text-tx-muted">{t("usage.budget.help")}</p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {([
            ["dailyCostUsd", "usage.budget.dailyCost"],
            ["monthlyCostUsd", "usage.budget.monthlyCost"],
            ["dailyTokens", "usage.budget.dailyTokens"],
            ["monthlyTokens", "usage.budget.monthlyTokens"],
          ] as const).map(([key, labelKey]) => (
            <label key={key} className="block text-[12px] text-tx-secondary">
              <span className="mb-1 block">{t(labelKey)}</span>
              <input
                type="number"
                min="0"
                step="any"
                inputMode="decimal"
                value={budgetDraft[key]}
                placeholder={t("usage.budget.placeholder")}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setBudgetDraft((prev) => ({ ...prev, [key]: value }));
                }}
                className="w-full rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 text-xs tabular-nums focus:border-bd-focus focus:outline-none"
              />
            </label>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={budgetSaving}
            onClick={() => void saveBudget()}
            className="rounded-lg border border-bd-subtle bg-surface px-3 py-1.5 text-[12px] font-medium text-tx-primary hover:bg-hover disabled:opacity-50"
          >
            {t("usage.budget.save")}
          </button>
          {!budgetEvaluation.hasBudget && (
            <span className="text-[11.5px] text-tx-muted">{t("usage.budget.noBudget")}</span>
          )}
        </div>
        {budgetError && (
          <p role="alert" className="text-[12px] text-danger">
            {budgetError}
          </p>
        )}
        {report && budgetEvaluation.hasBudget && (
          <div className="space-y-2.5">
            {budgetEvaluation.metrics.map((metric) => {
              const percent = Math.min(100, Math.max(0, metric.ratio * 100));
              const barClass =
                metric.level === "exceeded"
                  ? "bg-danger"
                  : metric.level === "warning"
                    ? "bg-warning"
                    : "bg-accent";
              const textClass =
                metric.level === "exceeded"
                  ? "text-danger"
                  : metric.level === "warning"
                    ? "text-warning"
                    : "text-tx-muted";
              return (
                <div key={metric.key} className="space-y-1">
                  <div className="flex flex-wrap items-baseline justify-between gap-2 text-[12px]">
                    <span className="font-medium text-tx-primary">
                      {usageBudgetMetricLabel(locale, metric.key)}
                    </span>
                    <span className={`tabular-nums ${textClass}`}>
                      {describeBudgetMetric(locale, metric, report)}
                    </span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-surface">
                    <div className={`h-full rounded-full ${barClass}`} style={{ width: `${percent}%` }} />
                  </div>
                  {metric.level !== "ok" && (
                    <div className={`text-[11px] ${textClass}`}>
                      {t(
                        metric.level === "exceeded"
                          ? "usage.budget.level.exceeded"
                          : "usage.budget.level.warning"
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            {budgetEvaluation.incompleteCost && (
              <p
                role="status"
                className="rounded-lg border border-warning/35 bg-warning-bg px-2.5 py-2 text-[11.5px] text-tx-primary"
              >
                {t("usage.budget.incompleteNotice")}
                {report.unpricedModels?.length
                  ? ` ${t("usage.budget.unpricedModels", { models: report.unpricedModels.join(", ") })}`
                  : ""}
              </p>
            )}
          </div>
        )}
      </section>

      {report.totalTokens <= 0 ? (
        <section
          className={`${CARD_SHELL} flex flex-col items-center justify-center px-6 py-14 text-center`}
        >
          <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-[10px] border border-bd-subtle bg-surface text-tx-muted">
            <BarChart3 className="h-5 w-5" strokeWidth={1.5} />
          </div>
          <p className="text-[13.5px] font-medium text-tx-primary">{t("usage.empty")}</p>
          <p className="mt-1 max-w-[360px] text-[12px] text-tx-muted">{t("usage.emptyHint")}</p>
        </section>
      ) : (
        <>
          {/* Primary Hero Card: Model Distribution Stacked Trend Chart */}
          <section className={`${CARD_SHELL} p-5 sm:p-6`} aria-label={t("usage.modelDistTitle")}>
            <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-[14px] font-semibold text-tx-primary">
                    {t("usage.modelDistTitle")}
                  </h2>
                  <span className="text-[11.5px] text-tx-muted">{windowLabel}</span>
                  {activeSeriesMeta && (
                    <button
                      type="button"
                      onClick={() => setSelectedSeriesKey(null)}
                      className="inline-flex items-center gap-1 rounded-[6px] border border-bd-subtle bg-surface px-2 py-0.5 text-[11px] text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer"
                    >
                      <span
                        aria-hidden="true"
                        className="inline-block h-1.5 w-1.5 rounded-full"
                        style={{ backgroundColor: activeSeriesMeta.color }}
                      />
                      <span className="max-w-[140px] truncate font-mono">{activeSeriesMeta.label}</span>
                      <X className="h-3 w-3 text-tx-muted" />
                    </button>
                  )}
                </div>
                <div className="mt-1 font-mono text-[12px] text-tx-secondary tabular-nums">
                  {chartMode === "cost"
                    ? `${t("usage.totalLabel")} ${formatUsageUsd(displayChart.totalCostUsd, locale)}`
                    : `${t("usage.totalLabel")} ${formatUsageTokens(displayChart.totalTokens, locale)} · ${formatUsageUsd(displayChart.totalCostUsd, locale)}`}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className={SEG_WRAP} role="group" aria-label={t("usage.modeGroup")}>
                  {(
                    [
                      { id: "usage", label: t("usage.mode.usage") },
                      { id: "cost", label: t("usage.mode.cost") },
                      { id: "share", label: t("usage.mode.share") },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={chartMode === item.id}
                      onClick={() => setChartMode(item.id)}
                      className={segBtnClass(chartMode === item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>

                <div className={SEG_WRAP} role="group" aria-label={t("usage.granularityGroup")}>
                  {(
                    [
                      { id: "day", label: t("usage.granularity.day") },
                      { id: "week", label: t("usage.granularity.week") },
                      { id: "month", label: t("usage.granularity.month") },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={granularity === item.id}
                      onClick={() => setGranularity(item.id)}
                      className={segBtnClass(granularity === item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Stacked Bar Plot */}
            <div className="relative flex gap-3">
              <div className="flex h-[212px] w-14 shrink-0 flex-col justify-between pb-6 text-right font-mono text-[11px] text-tx-muted tabular-nums select-none">
                {yTicks.map((tick, idx) => (
                  <span key={idx} className="leading-none">
                    {chartMode === "share"
                      ? `${Math.round(tick)}%`
                      : chartMode === "cost"
                        ? tick <= 0 ? "$0" : formatUsageUsd(tick, locale)
                        : formatUsageTokens(tick, locale)}
                  </span>
                ))}
              </div>

              <div className="relative min-w-0 flex-1">
                <div className="relative h-[188px] border-b border-bd-strong/70">
                  {[0, 25, 50, 75].map((pct) => (
                    <div
                      key={pct}
                      style={{ top: `${pct}%` }}
                      className="pointer-events-none absolute inset-x-0 border-t border-bd-divider"
                    />
                  ))}

                  <div className="relative z-10 flex h-full items-end justify-between gap-1.5 px-1 sm:gap-2 sm:px-2">
                    {displayChart.buckets.map((bucket, idx) => {
                      const totalMetric =
                        chartMode === "cost" ? bucket.totalCostUsd : bucket.totalTokens;
                      const maxMetric = chartMode === "cost" ? niceMaxCost : niceMaxTokens;
                      const totalHeightPct =
                        totalMetric <= 0
                          ? 0
                          : chartMode === "share"
                            ? 100
                            : Math.max(2, (totalMetric / maxMetric) * 100);
                      const hasData = bucket.totalTokens > 0 || bucket.totalCostUsd > 0;
                      const isHovered = hoveredBucketKey === bucket.bucketKey;
                      const ratio =
                        displayChart.buckets.length > 1
                          ? idx / (displayChart.buckets.length - 1)
                          : 0.5;
                      const popoverSide = ratio >= 0.5 ? "left" : "right";

                      return (
                        <div
                          key={bucket.bucketKey}
                          tabIndex={hasData ? 0 : undefined}
                          onMouseEnter={() => setHoveredBucketKey(bucket.bucketKey)}
                          onFocus={() => setHoveredBucketKey(bucket.bucketKey)}
                          onMouseLeave={() => setHoveredBucketKey(null)}
                          onBlur={() => setHoveredBucketKey(null)}
                          aria-label={
                            hasData
                              ? `${bucket.label}: ${formatUsageTokens(bucket.totalTokens, locale)}, ${formatUsageUsd(bucket.totalCostUsd, locale)}`
                              : undefined
                          }
                          className={`relative flex h-full min-w-0 flex-1 flex-col items-center justify-end rounded-t-[6px] transition-colors focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent ${
                            isHovered && hasData ? "z-30 bg-hover/40" : ""
                          }`}
                        >
                          {isHovered && hasData && (
                            <BucketPopover
                              bucket={bucket}
                              side={popoverSide}
                              chartMode={chartMode}
                              locale={locale}
                              totalTokens={bucket.totalTokens}
                              totalCostUsd={bucket.totalCostUsd}
                              formatMore={(count) => t("usage.moreInBucket", { count })}
                            />
                          )}

                          <div
                            style={{ height: `${totalHeightPct}%` }}
                            className={`flex w-full ${barMaxWidthClass} flex-col-reverse gap-[1px] overflow-hidden rounded-t-[5px]`}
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
                              const dimmed =
                                hoveredSeriesKey !== null && hoveredSeriesKey !== seg.key;
                              return (
                                <div
                                  key={seg.key}
                                  style={{
                                    height: `${segRatio}%`,
                                    backgroundColor: seg.color,
                                  }}
                                  className={`w-full transition-opacity duration-150 ${
                                    dimmed ? "opacity-20" : "opacity-100"
                                  }`}
                                />
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* X-axis Labels */}
                <div className="flex justify-between gap-1.5 px-1 pt-2 font-mono text-[11px] tabular-nums sm:gap-2 sm:px-2">
                  {displayChart.buckets.map((bucket) => {
                    const hasData = bucket.totalTokens > 0 || bucket.totalCostUsd > 0;
                    return (
                      <span
                        key={bucket.bucketKey}
                        className={`min-w-0 flex-1 truncate text-center ${
                          hasData ? "text-tx-secondary" : "text-tx-muted/55"
                        }`}
                      >
                        {bucket.label}
                      </span>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Interactive Model ID Legend */}
            {modelChart.series.length > 0 && (
              <div className="mt-5 border-t border-bd-divider pt-4">
                <div className="flex flex-wrap items-center gap-2">
                  {modelChart.series.map((s) => {
                    const isSelected = activeSelectedSeries === s.key;
                    const isDimmed =
                      (activeSelectedSeries !== null && !isSelected) ||
                      (hoveredSeriesKey !== null && hoveredSeriesKey !== s.key);
                    return (
                      <button
                        key={s.key}
                        type="button"
                        aria-pressed={isSelected}
                        title={s.displayName ? `${s.label} (${s.displayName})` : s.label}
                        onClick={() => toggleSeriesFilter(s.key)}
                        onMouseEnter={() => setHoveredSeriesKey(s.key)}
                        onFocus={() => setHoveredSeriesKey(s.key)}
                        onMouseLeave={() => setHoveredSeriesKey(null)}
                        onBlur={() => setHoveredSeriesKey(null)}
                        className={`inline-flex max-w-full items-center gap-1.5 rounded-[8px] border px-2.5 py-1 text-[11.5px] transition-[background-color,border-color,opacity] duration-150 cursor-pointer ${
                          isSelected
                            ? "border-bd-strong bg-elevated text-tx-primary"
                            : "border-bd-divider bg-surface/50 text-tx-secondary hover:border-bd-subtle hover:bg-hover/60 hover:text-tx-primary"
                        } ${isDimmed ? "opacity-45" : "opacity-100"}`}
                      >
                        <span
                          aria-hidden="true"
                          className="inline-block h-2 w-2 shrink-0 rounded-[2px]"
                          style={{ backgroundColor: s.color }}
                        />
                        <span className={`truncate ${s.isOther ? "" : "font-mono"}`}>{s.label}</span>
                        <span className="shrink-0 font-mono text-[11px] text-tx-muted tabular-nums">
                          {formatUsageTokens(s.totalTokens, locale)}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <p className="mt-2.5 text-[11px] text-tx-muted">
                  {activeSelectedSeries ? (
                    <button
                      type="button"
                      onClick={() => setSelectedSeriesKey(null)}
                      className="text-tx-secondary underline underline-offset-2 hover:text-tx-primary cursor-pointer"
                    >
                      {t("usage.clearFilter")}
                    </button>
                  ) : (
                    t("usage.legendHint")
                  )}
                </p>
              </div>
            )}
          </section>

          {/* Ranked Model ID Ledger Table */}
          <section className={`${CARD_SHELL} overflow-hidden`} aria-label={t("usage.table.title")}>
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-bd-divider px-5 py-4 sm:px-6">
              <div className="flex items-baseline gap-2.5">
                <h2 className="text-[14px] font-semibold text-tx-primary">
                  {t("usage.table.title")}
                </h2>
                <span className="text-[11.5px] text-tx-muted tabular-nums">
                  {t("usage.table.count", { count: formatUsageInteger(modelRows.length, locale) })}
                </span>
              </div>

              <div className={SEG_WRAP} role="group" aria-label={t("usage.table.sortGroup")}>
                {(
                  [
                    { id: "tokens", label: t("usage.table.sort.tokens") },
                    { id: "cost", label: t("usage.table.sort.cost") },
                    { id: "turns", label: t("usage.table.sort.turns") },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={sortBy === item.id}
                    onClick={() => setSortBy(item.id)}
                    className={segBtnClass(sortBy === item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[560px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-bd-divider bg-surface/40 text-[11px] font-medium text-tx-muted">
                    <th scope="col" className="py-2.5 pl-5 pr-3 sm:pl-6">
                      {t("usage.table.colModelId")}
                    </th>
                    <th
                      scope="col"
                      aria-sort={sortBy === "tokens" ? "descending" : "none"}
                      className="w-[200px] px-3 py-2.5"
                    >
                      {t("usage.table.colUsage")}
                    </th>
                    <th scope="col" className="px-3 py-2.5 text-right">
                      {t("usage.table.colCacheHit")}
                    </th>
                    <th
                      scope="col"
                      aria-sort={sortBy === "turns" ? "descending" : "none"}
                      className="px-3 py-2.5 text-right"
                    >
                      {t("usage.table.colTurns")}
                    </th>
                    <th
                      scope="col"
                      aria-sort={sortBy === "cost" ? "descending" : "none"}
                      className="py-2.5 pl-3 pr-5 text-right sm:pr-6"
                    >
                      {t("usage.table.colCost")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {visibleModelRows.map((row) => {
                    const isSelected = activeSelectedSeries === row.seriesKey;
                    const rowTooltip = `${t("usage.kpi.ioSplit", {
                      input: formatUsageTokens(row.inputTokens, locale),
                      output: formatUsageTokens(row.outputTokens, locale),
                    })}${row.cacheReadTokens > 0 ? ` · ${t("usage.kpi.cacheReadSub", { tokens: formatUsageTokens(row.cacheReadTokens, locale) })}` : ""}`;

                    return (
                      <tr
                        key={row.modelKey}
                        tabIndex={0}
                        title={rowTooltip}
                        aria-selected={isSelected}
                        onClick={() => toggleSeriesFilter(row.seriesKey)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            toggleSeriesFilter(row.seriesKey);
                          }
                        }}
                        onMouseEnter={() => setHoveredSeriesKey(row.seriesKey)}
                        onFocus={() => setHoveredSeriesKey(row.seriesKey)}
                        onMouseLeave={() => setHoveredSeriesKey(null)}
                        onBlur={() => setHoveredSeriesKey(null)}
                        className={`border-b border-bd-divider last:border-b-0 transition-colors cursor-pointer focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-accent ${
                          isSelected ? "bg-hover/70" : "hover:bg-hover/40"
                        }`}
                      >
                        <td className="py-3 pl-5 pr-3 sm:pl-6">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span
                              aria-hidden="true"
                              className="inline-block h-2.5 w-2.5 shrink-0 rounded-[3px]"
                              style={{ backgroundColor: row.color }}
                            />
                            <div className="min-w-0">
                              <div className="truncate font-mono text-[12px] font-medium text-tx-primary">
                                {row.modelId}
                              </div>
                              {row.displayName && (
                                <div className="truncate text-[11px] text-tx-muted">
                                  {row.displayName}
                                </div>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="px-3 py-3">
                          <div className="flex items-baseline justify-between gap-2 font-mono text-[12px] tabular-nums">
                            <span className="font-medium text-tx-primary">
                              {formatUsageTokens(row.totalTokens, locale)}
                            </span>
                            <span className="text-[11px] text-tx-muted">
                              {row.sharePct.toFixed(1)}%
                            </span>
                          </div>
                          <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--ui-track)]">
                            <div
                              style={{
                                width: `${Math.max(row.totalTokens > 0 ? 1.5 : 0, row.sharePct)}%`,
                                backgroundColor: row.color,
                              }}
                              className="h-full rounded-full"
                            />
                          </div>
                        </td>
                        <td className="px-3 py-3 text-right font-mono text-[12px] text-tx-secondary tabular-nums">
                          {row.cacheHitRate !== null ? `${row.cacheHitRate.toFixed(1)}%` : "—"}
                        </td>
                        <td className="px-3 py-3 text-right font-mono text-[12px] text-tx-secondary tabular-nums">
                          {formatUsageInteger(row.turns, locale)}
                        </td>
                        <td className="py-3 pl-3 pr-5 text-right sm:pr-6">
                          <div className="font-mono text-[12px] font-medium text-tx-primary tabular-nums">
                            {formatUsageUsd(row.costUsd, locale)}
                          </div>
                          {row.costPerMillionUsd !== null && (
                            <div className="mt-0.5 font-mono text-[11px] text-tx-muted tabular-nums">
                              {t("usage.table.ratePerMillion", {
                                rate: formatUsageUsd(row.costPerMillionUsd, locale),
                              })}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {hasMoreModels && (
              <div className="border-t border-bd-divider">
                <button
                  type="button"
                  onClick={() => setShowAllModels((prev) => !prev)}
                  className="flex w-full items-center justify-center gap-1.5 py-2.5 text-[12px] font-medium text-tx-secondary transition-colors hover:bg-hover/40 hover:text-tx-primary cursor-pointer"
                >
                  {showAllModels ? (
                    <>
                      <ChevronUp className="h-3.5 w-3.5" />
                      <span>{t("usage.table.collapse", { count: DEFAULT_VISIBLE_MODELS })}</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown className="h-3.5 w-3.5" />
                      <span>{t("usage.table.showAll", { count: modelRows.length })}</span>
                    </>
                  )}
                </button>
              </div>
            )}
          </section>

          {/* Token Composition Card (Horizontal Stacked Bar + Sorted Grid) */}
          <section className={`${CARD_SHELL} p-5 sm:p-6`} aria-label={t("usage.tokenStatsTitle")}>
            <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
              <div className="flex flex-wrap items-baseline gap-2.5">
                <h2 className="text-[14px] font-semibold text-tx-primary">
                  {t("usage.tokenStatsTitle")}
                </h2>
                <span className="font-mono text-[11.5px] text-tx-muted tabular-nums">
                  {t("usage.totalLabel")} {formatUsageTokens(report.totalTokens, locale)}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-tx-muted tabular-nums">
                {ioSum > 0 && (
                  <>
                    <span className="font-mono">
                      {t("usage.tokenIoSummary", {
                        input: inputSharePct.toFixed(1),
                        output: outputSharePct.toFixed(1),
                      })}
                    </span>
                    <span aria-hidden="true">·</span>
                  </>
                )}
                <span>{t("usage.tokenBreakdownHint")}</span>
              </div>
            </div>

            {/* Proportional Stacked Bar */}
            <div className="flex h-3.5 w-full gap-[2px] overflow-hidden rounded-[6px] bg-[var(--ui-track)]">
              {activeBreakdown.map((item) => {
                const dimmed =
                  hoveredBreakdownId !== null && hoveredBreakdownId !== item.id;
                return (
                  <Tooltip
                    key={item.id}
                    delayMs={120}
                    content={`${t(item.labelKey)}: ${formatUsageTokens(item.tokens, locale)} (${item.pct.toFixed(1)}%)`}
                  >
                    <div
                      onMouseEnter={() => setHoveredBreakdownId(item.id)}
                      onMouseLeave={() => setHoveredBreakdownId(null)}
                      style={{
                        flexGrow: Math.max(0.0001, item.pct),
                        flexBasis: 0,
                        minWidth: "3px",
                        backgroundColor: item.color,
                      }}
                      className={`h-full transition-opacity duration-150 ${
                        dimmed ? "opacity-25" : "opacity-100"
                      }`}
                    />
                  </Tooltip>
                );
              })}
            </div>

            {/* Sorted Breakdown Tiles */}
            <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              {breakdownItems.map((item) => {
                const isActive = hoveredBreakdownId === item.id;
                const dimmed = hoveredBreakdownId !== null && !isActive;
                return (
                  <div
                    key={item.id}
                    tabIndex={0}
                    onMouseEnter={() => setHoveredBreakdownId(item.id)}
                    onFocus={() => setHoveredBreakdownId(item.id)}
                    onMouseLeave={() => setHoveredBreakdownId(null)}
                    onBlur={() => setHoveredBreakdownId(null)}
                    className={`min-w-0 rounded-[10px] border px-3 py-2.5 transition-[background-color,border-color,opacity] duration-150 focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent ${
                      isActive
                        ? "border-bd-strong bg-hover/55"
                        : "border-bd-divider bg-surface/35"
                    } ${dimmed ? "opacity-50" : "opacity-100"}`}
                  >
                    <div className="flex items-center justify-between gap-1.5 text-[11.5px]">
                      <span className="inline-flex min-w-0 items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className="inline-block h-2 w-2 shrink-0 rounded-[2px]"
                          style={{ backgroundColor: item.color }}
                        />
                        <span className="truncate font-medium text-tx-primary">
                          {t(item.labelKey)}
                        </span>
                      </span>
                      <span className="shrink-0 font-mono text-[11px] font-medium text-tx-primary tabular-nums">
                        {item.pct.toFixed(1)}%
                      </span>
                    </div>
                    <div className="mt-1 pl-3.5 font-mono text-[11px] text-tx-muted tabular-nums">
                      {formatUsageTokens(item.tokens, locale)}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        </>
      )}
    </div>
  );
};
