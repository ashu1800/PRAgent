import type { AppLocale, UsageDailyPoint, UsageStatsReport, UsageTokenBreakdown } from "@/types/ipc";

export type UsageChartMode = "usage" | "cost" | "share";
export type UsageGranularity = "day" | "week" | "month";

export const USAGE_MODEL_PALETTE = [
  "#d16847", // warm terracotta (matches primary highlight)
  "#16a34a", // emerald green
  "#f59e0b", // amber
  "#dc2626", // crimson red
  "#4d7c0f", // olive green
  "#e11d48", // rose red
] as const;

export const USAGE_OTHER_COLOR = "#94a3b8";

export const BREAKDOWN_COLORS: Record<keyof UsageTokenBreakdown, string> = {
  systemPrompt: "#9a6349",
  toolDefinitions: "#f59e0b",
  userMessages: "#22c55e",
  injectedContent: "#ef4444",
  skillInjections: "#ea580c",
  toolCalls: "#65a30d",
  modelThinking: "#f87171",
  modelReply: "#991b1b",
};

export function formatUsageTokens(n: number, locale: AppLocale): string {
  const v = Math.max(0, n);
  if (locale === "zh-CN") {
    if (v >= 100_000_000) {
      return `${(v / 100_000_000).toFixed(1).replace(/\.0$/, "")} 亿`;
    }
    if (v >= 10_000) {
      return `${(v / 10_000).toFixed(1).replace(/\.0$/, "")} 万`;
    }
    if (v >= 1_000) {
      return `${(v / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
    }
    return String(Math.round(v));
  }
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2).replace(/\.?0+$/, "")}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.round(v));
}

export function parseYmdLocal(ymd: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!m) return new Date();
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0);
}

export function formatYmdLocal(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatMonthShort(d: Date, locale: AppLocale): string {
  return new Intl.DateTimeFormat(locale, { month: "short" }).format(d);
}

export interface HeatmapCell {
  date: string;
  tokens: number;
  costUsd: number;
  sessions: number;
  turns: number;
  level: 0 | 1 | 2 | 3 | 4;
  isToday: boolean;
  isFuture: boolean;
}

export interface HeatmapMonthMark {
  weekIndex: number;
  label: string;
}

export interface HeatmapGrid {
  weeks: HeatmapCell[][]; // [weekIdx][0..6 Sun..Sat]
  months: HeatmapMonthMark[];
}

export function buildHeatmapGrid(
  daily: UsageDailyPoint[],
  todayYmd: string,
  locale: AppLocale,
  numWeeks = 52
): HeatmapGrid {
  const byDate = new Map<string, UsageDailyPoint>();
  for (const pt of daily) {
    byDate.set(pt.date, pt);
  }

  const todayDate = parseYmdLocal(todayYmd);
  // End of today's week (Saturday) so the final column runs Sun..Sat cleanly
  const todayDow = todayDate.getDay(); // 0 Sun .. 6 Sat
  const endDate = new Date(todayDate);
  endDate.setDate(todayDate.getDate() + (6 - todayDow));

  const startDate = new Date(endDate);
  startDate.setDate(endDate.getDate() - (numWeeks * 7 - 1));

  // Thresholds based on non-zero quartiles so both light users & heavy users get crisp 1..4 gradation.
  // Only days inside the visible window count, so old heavy usage doesn't flatten the current grid.
  const windowStart = formatYmdLocal(startDate);
  const nonZero = daily
    .filter((d) => d.date >= windowStart && d.date <= todayYmd)
    .map((d) => d.totalTokens)
    .filter((t) => t > 0)
    .sort((a, b) => a - b);
  const q1 = nonZero.length > 0 ? nonZero[Math.floor((nonZero.length - 1) * 0.25)] : 1;
  const q2 = nonZero.length > 0 ? nonZero[Math.floor((nonZero.length - 1) * 0.5)] : 1;
  const q3 = nonZero.length > 0 ? nonZero[Math.floor((nonZero.length - 1) * 0.8)] : 1;

  const toLevel = (tokens: number): 0 | 1 | 2 | 3 | 4 => {
    if (tokens <= 0) return 0;
    if (tokens <= q1) return 1;
    if (tokens <= q2) return 2;
    if (tokens <= q3) return 3;
    return 4;
  };

  const weeks: HeatmapCell[][] = [];
  const months: HeatmapMonthMark[] = [];
  let lastLabeledMonth = -1;

  const cursor = new Date(startDate);
  for (let w = 0; w < numWeeks; w++) {
    const col: HeatmapCell[] = [];
    for (let d = 0; d < 7; d++) {
      const ymd = formatYmdLocal(cursor);
      const isFuture = cursor.getTime() > todayDate.getTime() && ymd !== todayYmd;
      const hit = !isFuture ? byDate.get(ymd) : undefined;
      const tokens = hit?.totalTokens ?? 0;

      if (cursor.getDate() <= 7 && cursor.getMonth() !== lastLabeledMonth && d === 0) {
        lastLabeledMonth = cursor.getMonth();
        months.push({ weekIndex: w, label: formatMonthShort(cursor, locale) });
      }

      col.push({
        date: ymd,
        tokens,
        costUsd: hit?.costUsd ?? 0,
        sessions: hit?.sessions ?? 0,
        turns: hit?.turns ?? 0,
        level: isFuture ? 0 : toLevel(tokens),
        isToday: ymd === todayYmd,
        isFuture,
      });
      cursor.setDate(cursor.getDate() + 1);
    }
    weeks.push(col);
  }

  return { weeks, months };
}

export interface ModelSeriesMeta {
  key: string;
  label: string;
  color: string;
  totalTokens: number;
  totalCostUsd: number;
}

export interface ModelChartBucket {
  bucketKey: string;
  label: string;
  totalTokens: number;
  totalCostUsd: number;
  segments: Array<{
    key: string;
    label: string;
    color: string;
    tokens: number;
    costUsd: number;
    pct: number;
    costPct: number;
  }>;
}

export interface ModelChartData {
  series: ModelSeriesMeta[];
  buckets: ModelChartBucket[];
  maxBucketTokens: number;
  maxBucketCostUsd: number;
}

function isoWeekStartYmd(ymd: string): string {
  const d = parseYmdLocal(ymd);
  const dow = d.getDay(); // 0=Sun..6=Sat -> shift Monday start
  const diffToMon = dow === 0 ? -6 : 1 - dow;
  d.setDate(d.getDate() + diffToMon);
  return formatYmdLocal(d);
}

export function buildModelChartData(
  report: UsageStatsReport,
  granularity: UsageGranularity,
  locale: AppLocale,
  maxNamedSeries = 6,
  formatOtherLabel: (count: number) => string = (count) => `Other models (${count})`
): ModelChartData {
  const sortedModels = [...report.models].sort((a, b) => b.totalTokens - a.totalTokens);
  const topModels = sortedModels.slice(0, maxNamedSeries);
  const otherModels = sortedModels.slice(maxNamedSeries);
  const topKeys = new Set(topModels.map((m) => m.modelKey));

  const series: ModelSeriesMeta[] = topModels.map((m, i) => ({
    key: m.modelKey,
    label: m.modelName || m.modelKey,
    color: USAGE_MODEL_PALETTE[i % USAGE_MODEL_PALETTE.length],
    totalTokens: m.totalTokens,
    totalCostUsd: m.costUsd ?? 0,
  }));

  if (otherModels.length > 0) {
    const otherTokens = otherModels.reduce((acc, m) => acc + m.totalTokens, 0);
    const otherCostUsd = otherModels.reduce((acc, m) => acc + (m.costUsd ?? 0), 0);
    series.push({
      key: "__other__",
      label: formatOtherLabel(otherModels.length),
      color: USAGE_OTHER_COLOR,
      totalTokens: otherTokens,
      totalCostUsd: otherCostUsd,
    });
  }

  const today = parseYmdLocal(report.today);
  const bucketKeys: Array<{ key: string; label: string }> = [];

  if (granularity === "day") {
    const count = 14;
    for (let i = count - 1; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(today.getDate() - i);
      const ymd = formatYmdLocal(d);
      bucketKeys.push({
        key: ymd,
        label: `${d.getMonth() + 1}/${d.getDate()}`,
      });
    }
  } else if (granularity === "week") {
    const count = 12;
    const thisWeek = parseYmdLocal(isoWeekStartYmd(report.today));
    for (let i = count - 1; i >= 0; i--) {
      const d = new Date(thisWeek);
      d.setDate(thisWeek.getDate() - i * 7);
      const ymd = formatYmdLocal(d);
      bucketKeys.push({
        key: ymd,
        label: `${d.getMonth() + 1}/${d.getDate()}`,
      });
    }
  } else {
    const count = 7;
    for (let i = count - 1; i >= 0; i--) {
      const d = new Date(today.getFullYear(), today.getMonth() - i, 1, 12, 0, 0, 0);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      bucketKeys.push({ key, label: formatMonthShort(d, locale) });
    }
  }

  const bucketMap = new Map<string, Map<string, { tokens: number; costUsd: number }>>();
  for (const b of bucketKeys) {
    bucketMap.set(b.key, new Map());
  }

  for (const pt of report.modelDaily) {
    const bKey =
      granularity === "day"
        ? pt.date
        : granularity === "week"
          ? isoWeekStartYmd(pt.date)
          : pt.date.slice(0, 7);
    const map = bucketMap.get(bKey);
    if (!map) continue;
    const sKey = topKeys.has(pt.modelKey) ? pt.modelKey : "__other__";
    const prev = map.get(sKey) ?? { tokens: 0, costUsd: 0 };
    map.set(sKey, {
      tokens: prev.tokens + pt.totalTokens,
      costUsd: prev.costUsd + (pt.costUsd ?? 0),
    });
  }

  let maxBucketTokens = 0;
  let maxBucketCostUsd = 0;
  const buckets: ModelChartBucket[] = bucketKeys.map(({ key, label }) => {
    const map = bucketMap.get(key) ?? new Map<string, { tokens: number; costUsd: number }>();
    let total = 0;
    let totalCost = 0;
    for (const s of series) {
      const item = map.get(s.key);
      if (item) {
        total += item.tokens;
        totalCost += item.costUsd;
      }
    }
    if (total > maxBucketTokens) maxBucketTokens = total;
    if (totalCost > maxBucketCostUsd) maxBucketCostUsd = totalCost;
    const segments = series
      .map((s) => {
        const item = map.get(s.key) ?? { tokens: 0, costUsd: 0 };
        return {
          key: s.key,
          label: s.label,
          color: s.color,
          tokens: item.tokens,
          costUsd: item.costUsd,
          pct: total > 0 ? (item.tokens / total) * 100 : 0,
          costPct: totalCost > 0 ? (item.costUsd / totalCost) * 100 : 0,
        };
      })
      .filter((seg) => seg.tokens > 0 || seg.costUsd > 0);
    return { bucketKey: key, label, totalTokens: total, totalCostUsd: totalCost, segments };
  });

  return { series, buckets, maxBucketTokens, maxBucketCostUsd };
}

export interface BreakdownItem {
  id: keyof UsageTokenBreakdown;
  labelKey:
    | "usage.cat.systemPrompt"
    | "usage.cat.toolDefinitions"
    | "usage.cat.userMessages"
    | "usage.cat.injectedContent"
    | "usage.cat.skillInjections"
    | "usage.cat.toolCalls"
    | "usage.cat.modelThinking"
    | "usage.cat.modelReply";
  color: string;
  tokens: number;
  pct: number;
}

export function buildTokenBreakdownItems(breakdown: UsageTokenBreakdown): BreakdownItem[] {
  const entries: Array<{
    id: keyof UsageTokenBreakdown;
    labelKey: BreakdownItem["labelKey"];
    tokens: number;
  }> = [
    { id: "systemPrompt", labelKey: "usage.cat.systemPrompt", tokens: breakdown.systemPrompt },
    { id: "toolDefinitions", labelKey: "usage.cat.toolDefinitions", tokens: breakdown.toolDefinitions },
    { id: "userMessages", labelKey: "usage.cat.userMessages", tokens: breakdown.userMessages },
    { id: "injectedContent", labelKey: "usage.cat.injectedContent", tokens: breakdown.injectedContent },
    { id: "skillInjections", labelKey: "usage.cat.skillInjections", tokens: breakdown.skillInjections },
    { id: "toolCalls", labelKey: "usage.cat.toolCalls", tokens: breakdown.toolCalls },
    { id: "modelThinking", labelKey: "usage.cat.modelThinking", tokens: breakdown.modelThinking },
    { id: "modelReply", labelKey: "usage.cat.modelReply", tokens: breakdown.modelReply },
  ];

  const sum = entries.reduce((acc, e) => acc + Math.max(0, e.tokens), 0);
  return entries.map((e) => ({
    ...e,
    color: BREAKDOWN_COLORS[e.id],
    pct: sum > 0 ? (Math.max(0, e.tokens) / sum) * 100 : 0,
  }));
}
