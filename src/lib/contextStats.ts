import type { ContextStats } from "@/types/ipc";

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
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.max(0, Math.round(n)));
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
