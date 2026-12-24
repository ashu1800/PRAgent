import { api } from "@/lib/tauri";
import {
  evaluateUsageBudget,
  type UsageBudgetEvaluation,
  type UsageBudgetLevel,
  type UsageBudgetMetric,
} from "@/lib/usageBudget";
import {
  describeBudgetMetric,
  usageBudgetMetricLabel,
} from "@/lib/usageBudgetFormat";
import { translate } from "@/lib/i18n";
import { appToast } from "@/lib/toast";
import { notifyUsageBudgetAlert } from "@/lib/notifications";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import type { UsageStatsReport } from "@/types/ipc";

const STORAGE_KEY = "pragent.usageBudget.notified.v1";
const MAX_REMEMBERED = 60;

let inFlight: Promise<UsageBudgetReminderResult | null> | null = null;

let lastAutoCheckAt = 0;
let queuedOptions: UsageBudgetReminderOptions | null = null;
const AUTO_CHECK_THROTTLE_MS = 60_000;

export interface UsageBudgetReminderOptions {
  force?: boolean;
  /** Run immediately even when an automatic check happened recently. */
  skipThrottle?: boolean;
}

export interface UsageBudgetReminderResult {
  evaluation: UsageBudgetEvaluation;
  notified: boolean;
  level: UsageBudgetLevel;
}

function periodKey(report: UsageStatsReport, metric: UsageBudgetMetric): string {
  if (metric.period === "day") return `D:${report.today}`;
  return `M:${report.today.slice(0, 7)}`;
}

function readNotified(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeNotified(seen: Record<string, number>): void {
  try {
    const entries = Object.entries(seen)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_REMEMBERED);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Storage may be unavailable; reminders simply fire again next check.
  }
}

function severity(level: UsageBudgetLevel): number {
  return level === "exceeded" ? 2 : level === "warning" ? 1 : 0;
}

/**
 * Checks the configured usage budget against local usage stats and emits at most one
 * in-app toast plus (when the window is unattended) an OS notification per period/metric/level.
 */
export function checkUsageBudgetReminder(
  options: UsageBudgetReminderOptions = {}
): Promise<UsageBudgetReminderResult | null> {
  if (inFlight) {
    // A run completion or budget save that arrives during a scan needs fresh stats, so rerun
    // once the current scan settles instead of reusing its older snapshot.
    if (options.skipThrottle || options.force) {
      queuedOptions = {
        force: Boolean(queuedOptions?.force || options.force),
        skipThrottle: Boolean(queuedOptions?.skipThrottle || options.skipThrottle),
      };
    }
    return inFlight;
  }
  if (!options.skipThrottle && !options.force && Date.now() - lastAutoCheckAt < AUTO_CHECK_THROTTLE_MS) {
    return Promise.resolve(null);
  }
  const run: Promise<UsageBudgetReminderResult | null> = runBudgetCheck(options).finally(() => {
    if (inFlight === run) inFlight = null;
    lastAutoCheckAt = Date.now();
    const next = queuedOptions;
    queuedOptions = null;
    if (next) {
      void checkUsageBudgetReminder(next);
    }
  });
  inFlight = run;
  return run;
}

async function runBudgetCheck(
  options: UsageBudgetReminderOptions
): Promise<UsageBudgetReminderResult | null> {
  const configStore = useConfigStore.getState();
  if (!configStore.bundle) {
    await configStore.refreshConfig().catch(() => null);
  }
  const budget = useConfigStore.getState().bundle?.globalSettings?.usageBudget;
  if (!budget) return null;
  const report = await api.systemGetUsageStats().catch(() => null);
  if (!report) return null;
  const evaluation = evaluateUsageBudget(report, budget);
  if (!evaluation.hasBudget || evaluation.worst === "ok") {
    return { evaluation, notified: false, level: evaluation.worst };
  }

  let target: UsageBudgetMetric | null = null;
  for (const metric of evaluation.metrics) {
    if (metric.level === "ok") continue;
    if (
      !target ||
      severity(metric.level) > severity(target.level) ||
      (severity(metric.level) === severity(target.level) && metric.ratio > target.ratio)
    ) {
      target = metric;
    }
  }
  if (!target) return { evaluation, notified: false, level: evaluation.worst };

  const seen = readNotified();
  const keys = evaluation.metrics
    .filter((metric) => metric.level !== "ok")
    .map((metric) => `${periodKey(report, metric)}:${metric.key}:${metric.level}`);
  const targetKey = `${periodKey(report, target)}:${target.key}:${target.level}`;
  if (!options.force && seen[targetKey]) {
    return { evaluation, notified: false, level: evaluation.worst };
  }

  const { locale } = useAppStore.getState();
  const alertLevel: "warning" | "exceeded" = target.level === "exceeded" ? "exceeded" : "warning";
  const label = usageBudgetMetricLabel(locale, target.key);
  const detail = describeBudgetMetric(locale, target, report);
  const title = translate(
    locale,
    alertLevel === "exceeded" ? "usage.budget.exceededBanner" : "usage.budget.warningBanner",
    { metric: label, percent: Math.round(target.ratio * 100) }
  );
  const body = `${label}: ${detail}`;

  appToast[alertLevel === "exceeded" ? "error" : "warning"](title, {
    message: body,
    durationMs: 7000,
    action: {
      label: translate(locale, "usage.title"),
      onClick: () => useAppStore.getState().openSettings("usage"),
    },
  });

  const unattended =
    typeof document === "undefined" ||
    document.visibilityState !== "visible" ||
    !document.hasFocus();
  if (unattended) {
    void notifyUsageBudgetAlert(alertLevel, body);
  }

  const now = Date.now();
  for (const key of keys) seen[key] = now;
  writeNotified(seen);
  return { evaluation, notified: true, level: evaluation.worst };
}
