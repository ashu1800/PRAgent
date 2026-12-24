import type { UsageBudgetSettings, UsageStatsReport } from "@/types/ipc";

export type UsageBudgetLevel = "ok" | "warning" | "exceeded";

export type UsageBudgetMetricKey =
  | "dailyCost"
  | "monthlyCost"
  | "dailyTokens"
  | "monthlyTokens";

export interface UsageBudgetMetric {
  key: UsageBudgetMetricKey;
  period: "day" | "month";
  unit: "cost" | "tokens";
  used: number;
  limit: number;
  ratio: number;
  level: UsageBudgetLevel;
  /** Cost budgets cannot be fully measured while unpriced tokens exist in the period. */
  incomplete: boolean;
  unpricedTokens: number;
}

export interface UsageBudgetEvaluation {
  metrics: UsageBudgetMetric[];
  hasBudget: boolean;
  warning: boolean;
  exceeded: boolean;
  incompleteCost: boolean;
  worst: UsageBudgetLevel;
}

const WARNING_RATIO = 0.8;

function finitePositive(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function ratioLevel(ratio: number): UsageBudgetLevel {
  if (ratio >= 1) return "exceeded";
  if (ratio >= WARNING_RATIO) return "warning";
  return "ok";
}

/**
 * Evaluates the configured daily/monthly cost and token budgets against a usage report.
 * Cost budgets whose period contains unpriced model usage are marked incomplete and never
 * presented as comfortably within budget, because their real cost is unknown.
 */
export function evaluateUsageBudget(
  report: UsageStatsReport | null,
  budget: UsageBudgetSettings | undefined
): UsageBudgetEvaluation {
  const metrics: UsageBudgetMetric[] = [];
  if (!report || !budget) {
    return {
      metrics,
      hasBudget: false,
      warning: false,
      exceeded: false,
      incompleteCost: false,
      worst: "ok",
    };
  }

  const today = report.today;
  const month = today.slice(0, 7);
  let dayCost = 0;
  let dayTokens = 0;
  let dayUnpriced = 0;
  let monthCost = 0;
  let monthTokens = 0;
  let monthUnpriced = 0;

  for (const point of report.daily ?? []) {
    const tokens = Math.max(0, point.totalTokens ?? 0);
    const cost = Math.max(0, point.costUsd ?? 0);
    const unpriced = Math.max(0, point.unpricedTokens ?? 0);
    if (point.date === today) {
      dayCost += cost;
      dayTokens += tokens;
      dayUnpriced += unpriced;
    }
    if (typeof point.date === "string" && point.date.slice(0, 7) === month) {
      monthCost += cost;
      monthTokens += tokens;
      monthUnpriced += unpriced;
    }
  }

  const add = (
    key: UsageBudgetMetricKey,
    period: "day" | "month",
    unit: "cost" | "tokens",
    used: number,
    limit: number | undefined,
    unpricedTokens: number
  ) => {
    if (!finitePositive(limit)) return;
    const ratio = used / limit;
    let level = ratioLevel(ratio);
    const incomplete = unit === "cost" && unpricedTokens > 0;
    if (incomplete && level === "ok") {
      // Unknown price must not be treated as zero: flag the budget as needing attention.
      level = "warning";
    }
    metrics.push({
      key,
      period,
      unit,
      used,
      limit,
      ratio,
      level,
      incomplete,
      unpricedTokens,
    });
  };

  add("dailyCost", "day", "cost", dayCost, budget.dailyCostUsd, dayUnpriced);
  add("monthlyCost", "month", "cost", monthCost, budget.monthlyCostUsd, monthUnpriced);
  add("dailyTokens", "day", "tokens", dayTokens, budget.dailyTokens, 0);
  add("monthlyTokens", "month", "tokens", monthTokens, budget.monthlyTokens, 0);

  let worst: UsageBudgetLevel = "ok";
  for (const metric of metrics) {
    if (metric.level === "exceeded") {
      worst = "exceeded";
      break;
    }
    if (metric.level === "warning") worst = "warning";
  }

  return {
    metrics,
    hasBudget: metrics.length > 0,
    warning: worst === "warning",
    exceeded: worst === "exceeded",
    incompleteCost: metrics.some((metric) => metric.incomplete),
    worst,
  };
}

export function isBudgetConfigured(budget: UsageBudgetSettings | undefined): boolean {
  if (!budget) return false;
  return (
    finitePositive(budget.dailyCostUsd) ||
    finitePositive(budget.monthlyCostUsd) ||
    finitePositive(budget.dailyTokens) ||
    finitePositive(budget.monthlyTokens)
  );
}
