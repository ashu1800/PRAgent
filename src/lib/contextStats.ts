import type { ContextStats, TokenUsage, ToolResultDetails } from "@/types/ipc";

export interface ContextBreakdown {
  systemPromptTokens: number;
  toolsTokens: number;
  messagesTokens: number;
  freeTokens: number;
  systemPromptPct: number;
  toolsPct: number;
  messagesPct: number;
  freePct: number;
}

export function formatContextTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(Math.max(0, Math.round(n)));
}

/** Ignore incomplete or malformed metadata in imported history. */
export function smartContextSnapshot(details?: ToolResultDetails) {
  const snapshot = details?.smartContext;
  if (!snapshot || typeof snapshot.id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(snapshot.id)) return;
  const { originalBytes, previewBytes, indexedBytes } = snapshot;
  if ([originalBytes, previewBytes, indexedBytes].every((n) => Number.isSafeInteger(n) && n >= 0)) {
    return snapshot;
  }
}

/** Formats a byte count as B / KiB / MiB (1024-based), matching the smart-context settings copy. */
export function formatByteSize(bytes: number): string {
  const n = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  if (n >= 1024 * 1024) {
    const mib = n / (1024 * 1024);
    return `${mib >= 10 ? mib.toFixed(0) : mib.toFixed(1)} MiB`;
  }
  if (n >= 1024) {
    const kib = n / 1024;
    return `${kib >= 10 ? kib.toFixed(0) : kib.toFixed(1)} KiB`;
  }
  return `${Math.round(n)} B`;
}

export function withModelContextWindow(stats: ContextStats, contextWindow?: number): ContextStats {
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) return stats;
  if (contextWindow === stats.contextWindow) return stats;
  return { ...stats, contextWindow, usageRatio: stats.estimatedTokens / contextWindow };
}

export function applyContextUsage(stats: ContextStats, usage?: TokenUsage, contextTokens?: number): ContextStats {
  if (!usage) return stats;
  const estimatedTokens = contextTokens ?? (usage.input + usage.cacheRead + usage.cacheWrite + usage.output);
  if (estimatedTokens <= 0) return stats;
  const systemPromptTokens = Math.min(estimatedTokens, stats.systemPromptTokens ?? stats.systemTokens ?? 0);
  const toolsTokens = Math.min(estimatedTokens - systemPromptTokens, stats.toolsTokens ?? 0);
  const systemTokens = systemPromptTokens + toolsTokens;
  return {
    ...stats,
    estimatedTokens,
    systemPromptTokens,
    toolsTokens,
    systemTokens,
    messagesTokens: estimatedTokens - systemTokens,
    usageRatio: stats.contextWindow > 0 ? estimatedTokens / stats.contextWindow : 0,
    uncachedInputTokens: (stats.uncachedInputTokens ?? 0) + usage.input,
    cacheReadTokens: (stats.cacheReadTokens ?? 0) + usage.cacheRead,
    cacheWriteTokens: (stats.cacheWriteTokens ?? 0) + usage.cacheWrite,
    outputTokens: (stats.outputTokens ?? 0) + usage.output,
  };
}

export function getContextBreakdown(stats: ContextStats): ContextBreakdown {
  const contextWindow = Math.max(1, stats.contextWindow);
  const systemPromptTokens = stats.systemPromptTokens ?? stats.systemTokens ?? 0;
  const toolsTokens = stats.toolsTokens ?? 0;
  const messagesTokens =
    stats.messagesTokens ??
    Math.max(0, stats.estimatedTokens - systemPromptTokens - toolsTokens);
  const freeTokens = Math.max(0, contextWindow - stats.estimatedTokens);

  const pct = (n: number) => Math.min(100, Math.max(0, (n / contextWindow) * 100));
  const systemPromptPct = pct(systemPromptTokens);
  const toolsPct = Math.min(Math.max(0, 100 - systemPromptPct), pct(toolsTokens));
  const messagesPct = Math.min(
    Math.max(0, 100 - systemPromptPct - toolsPct),
    pct(messagesTokens)
  );

  return {
    systemPromptTokens,
    toolsTokens,
    messagesTokens,
    freeTokens,
    systemPromptPct,
    toolsPct,
    messagesPct,
    freePct: Math.max(0, 100 - systemPromptPct - toolsPct - messagesPct),
  };
}

export type RingArcGeometry =
  | { kind: "empty" }
  | { kind: "full" }
  | { kind: "arc"; path: string };

/**
 * Computes exact SVG circular arc geometry starting at 12 o'clock without dash-array or CSS rotation,
 * preventing Skia dash-tessellation stair-stepping and seam notches on small progress rings.
 */
export function describeRingArc(
  ratio: number,
  cx: number,
  cy: number,
  radius: number
): RingArcGeometry {
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  if (clamped <= 0) return { kind: "empty" };
  if (clamped >= 0.995) return { kind: "full" };

  const startX = cx;
  const startY = cy - radius;
  const angleRad = clamped * Math.PI * 2;
  const endX = cx + radius * Math.sin(angleRad);
  const endY = cy - radius * Math.cos(angleRad);
  const largeArc = clamped > 0.5 ? 1 : 0;
  return {
    kind: "arc",
    path: `M ${startX.toFixed(3)} ${startY.toFixed(3)} A ${radius} ${radius} 0 ${largeArc} 1 ${endX.toFixed(3)} ${endY.toFixed(3)}`,
  };
}
