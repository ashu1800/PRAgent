import type { AppLocale, UsageStatsReport } from "@/types/ipc";
import { translate, type I18nKey } from "@/lib/i18n";
import { formatUsageTokens, formatUsageUsd } from "@/lib/usageStats";
import type { UsageBudgetMetric, UsageBudgetMetricKey } from "@/lib/usageBudget";

export function usageBudgetMetricLabel(locale: AppLocale, key: UsageBudgetMetricKey): string {
  return translate(locale, `usage.budget.metric.${key}` as I18nKey);
}

export function formatBudgetMetricValue(
  metric: UsageBudgetMetric,
  value: number,
  locale: AppLocale
): string {
  return metric.unit === "cost"
    ? formatUsageUsd(value, locale)
    : formatUsageTokens(value, locale);
}

export function periodUnpricedTokens(report: UsageStatsReport, metric: UsageBudgetMetric): number {
  let tokens = 0;
  const month = report.today.slice(0, 7);
  for (const point of report.daily ?? []) {
    const inPeriod =
      metric.period === "day" ? point.date === report.today : point.date.slice(0, 7) === month;
    if (inPeriod) tokens += Math.max(0, point.unpricedTokens ?? 0);
  }
  return tokens;
}

/** Builds the user-facing summary for a budget metric (including unpriced tokens when relevant). */
export function describeBudgetMetric(
  locale: AppLocale,
  metric: UsageBudgetMetric,
  report: UsageStatsReport
): string {
  const percent = Math.round(metric.ratio * 100);
  const used = formatBudgetMetricValue(metric, metric.used, locale);
  const limit = formatBudgetMetricValue(metric, metric.limit, locale);
  const unpriced = metric.incomplete ? periodUnpricedTokens(report, metric) : 0;
  return unpriced > 0
    ? translate(locale, "usage.budget.usedOfUnpriced", {
        used,
        limit,
        percent,
        tokens: formatUsageTokens(unpriced, locale),
      })
    : translate(locale, "usage.budget.usedOf", { used, limit, percent });
}
