import type { DisplayEntry, ModelCost, ResolvedProvider } from "../types/ipc.ts";
import { computeCacheHitRatePct } from "./agentHelpers.ts";
import { isUserTurnBoundary } from "./chatTurns.ts";
import {
  calculateTokenCostUsd,
  hasPositiveModelCost,
  lookupBuiltinModelCost,
} from "./modelPricing.ts";

export interface SessionPanelMetrics {
  turns: number;
  steps: number;
  totalTokens: number;
  /** Cache hit rate (%) from the most recent LLM request that carried prompt usage. */
  cachePct: number;
  totalCostUsd: number;
}

export interface ComposerSessionMetrics extends SessionPanelMetrics {
  assistantCalls: number;
  avgCachePct: number;
  totalInput: number;
  totalOutput: number;
  totalCacheRead: number;
  totalCacheWrite: number;
  latestTurnSteps: number;
  latestTurnDurationMs: number;
  latestTurnCostUsd: number;
  latestInput: number;
  latestOutput: number;
  latestCacheRead: number;
  latestCacheWrite: number;
  latestTtftMs?: number;
  latestStreamMs?: number;
  latestDurationMs?: number;
  latestStreamTokPerSec: number;
  latestE2eTokPerSec: number;
  /** Total output / total stream time across the most recent 20 timed assistant steps. */
  recent20StreamTokPerSec: number;
  avgStreamTokPerSec: number;
  latestThinkingPct: number;
  latestContentPct: number;
}

function calcTokPerSec(output: number, durationMs: number | undefined): number {
  if (!Number.isFinite(output) || output <= 0 || !durationMs || durationMs <= 0) return 0;
  return output / (durationMs / 1000);
}

function measureAssistantOutputChars(content: readonly unknown[]): {
  thinkingChars: number;
  bodyChars: number;
} {
  let thinkingChars = 0;
  let bodyChars = 0;
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const part = raw as { type?: string; thinking?: string; text?: string; name?: string; arguments?: unknown };
    if (part.type === "thinking") {
      thinkingChars += typeof part.thinking === "string" ? part.thinking.length : 0;
    } else if (part.type === "text") {
      bodyChars += typeof part.text === "string" ? part.text.length : 0;
    } else if (part.type === "toolCall") {
      bodyChars += typeof part.name === "string" ? part.name.length : 0;
      if (typeof part.arguments === "string") {
        bodyChars += part.arguments.length;
      } else if (part.arguments && typeof part.arguments === "object") {
        try {
          bodyChars += JSON.stringify(part.arguments).length;
        } catch {
          bodyChars += 16;
        }
      }
    }
  }
  return { thinkingChars, bodyChars };
}

/**
 * Computes rich session & latest-turn metrics for the composer footer and hover popovers.
 */
export function summarizeComposerMetrics(
  linearEntries: readonly DisplayEntry[] | undefined,
  resolvedProviders: readonly ResolvedProvider[] | undefined
): ComposerSessionMetrics {
  const providerCostMap = new Map<string, ModelCost>();
  const modelIdCostMap = new Map<string, ModelCost>();
  const aliasNameMap = new Map<string, string>();

  for (const p of resolvedProviders ?? []) {
    for (const m of p.models) {
      const providerKey = `${m.provider}/${m.id}`.toLowerCase();
      if (hasPositiveModelCost(m.cost)) {
        providerCostMap.set(providerKey, m.cost);
        const idKey = m.id.toLowerCase();
        if (!modelIdCostMap.has(idKey)) {
          modelIdCostMap.set(idKey, m.cost);
        }
      }
      if (m.name && m.name !== m.id) {
        aliasNameMap.set(providerKey, m.name);
      }
    }
  }

  let turns = 0;
  let steps = 0;
  let assistantCalls = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;
  let latestCachePct = 0;

  let latestTurnSteps = 0;
  let latestTurnDurationMs = 0;
  let latestTurnCostUsd = 0;
  let latestThinkingChars = 0;
  let latestBodyChars = 0;

  let latestInput = 0;
  let latestOutput = 0;
  let latestCacheRead = 0;
  let latestCacheWrite = 0;
  let latestTtftMs: number | undefined;
  let latestStreamMs: number | undefined;
  let latestDurationMs: number | undefined;
  let latestStreamTokPerSec = 0;
  let latestE2eTokPerSec = 0;

  let timedStreamOutput = 0;
  let timedStreamMs = 0;
  const recentSpeedWindow: Array<{ output: number; streamMs: number }> = [];
  let recentSpeedOutput = 0;
  let recentSpeedMs = 0;

  for (const entry of linearEntries ?? []) {
    if (entry.kind !== "message") continue;
    if (entry.message.role === "user") {
      // Only user-authored turn boundaries count: subagent/agent relay messages
      // (`source`) and internal continuation notices are not new chat turns.
      if (isUserTurnBoundary(entry)) {
        turns += 1;
        latestTurnSteps = 0;
        latestTurnDurationMs = 0;
        latestTurnCostUsd = 0;
        latestThinkingChars = 0;
        latestBodyChars = 0;
      }
      continue;
    }
    if (entry.message.role === "toolResult") {
      steps += 1;
      latestTurnSteps += 1;
      continue;
    }
    if (entry.message.role !== "assistant") continue;

    steps += 1;
    latestTurnSteps += 1;
    assistantCalls += 1;

    const chars = measureAssistantOutputChars(entry.message.content);
    latestThinkingChars += chars.thinkingChars;
    latestBodyChars += chars.bodyChars;

    const usage = entry.message.usage;
    if (!usage) continue;

    totalInput += usage.input;
    totalOutput += usage.output;
    totalCacheRead += usage.cacheRead;
    totalCacheWrite += usage.cacheWrite;
    totalTokens += usage.input + usage.output + usage.cacheRead + usage.cacheWrite;

    latestInput = usage.input;
    latestOutput = usage.output;
    latestCacheRead = usage.cacheRead;
    latestCacheWrite = usage.cacheWrite;

    const promptDenom = usage.input + usage.cacheRead;
    if (promptDenom > 0) {
      latestCachePct = computeCacheHitRatePct(usage.cacheRead, promptDenom);
    }

    const durMs = usage.durationMs;
    const ttft = usage.ttftMs;
    const streamMs =
      durMs !== undefined && durMs > 0
        ? ttft !== undefined && ttft >= 0 && durMs > ttft
          ? durMs - ttft
          : durMs
        : undefined;

    if (durMs && durMs > 0) {
      latestTurnDurationMs += durMs;
      latestDurationMs = durMs;
      latestTtftMs = ttft;
      latestStreamMs = streamMs;
      latestE2eTokPerSec = calcTokPerSec(usage.output, durMs);
      latestStreamTokPerSec = calcTokPerSec(usage.output, streamMs) || latestE2eTokPerSec;
      if (usage.output > 0 && streamMs && streamMs > 0) {
        timedStreamOutput += usage.output;
        timedStreamMs += streamMs;
        recentSpeedWindow.push({ output: usage.output, streamMs });
        recentSpeedOutput += usage.output;
        recentSpeedMs += streamMs;
        if (recentSpeedWindow.length > 20) {
          const dropped = recentSpeedWindow.shift()!;
          recentSpeedOutput -= dropped.output;
          recentSpeedMs -= dropped.streamMs;
        }
      }
    }

    const providerKey = `${entry.message.provider}/${entry.message.model}`.toLowerCase();
    const aliasName = aliasNameMap.get(providerKey);
    const cost =
      providerCostMap.get(providerKey) ??
      lookupBuiltinModelCost(entry.message.model) ??
      modelIdCostMap.get(entry.message.model.toLowerCase()) ??
      (aliasName ? lookupBuiltinModelCost(aliasName) : null);

    if (cost) {
      const stepCost = calculateTokenCostUsd(usage, cost);
      totalCostUsd += stepCost;
      latestTurnCostUsd += stepCost;
    }
  }

  const avgCachePct = computeCacheHitRatePct(totalCacheRead, totalInput + totalCacheRead);
  const avgStreamTokPerSec = calcTokPerSec(timedStreamOutput, timedStreamMs);
  const recent20StreamTokPerSec = calcTokPerSec(recentSpeedOutput, recentSpeedMs);
  const totalChars = latestThinkingChars + latestBodyChars;
  const latestThinkingPct =
    totalChars > 0 ? Math.round((latestThinkingChars / totalChars) * 100) : 0;
  const latestContentPct = totalChars > 0 ? 100 - latestThinkingPct : 0;

  return {
    turns,
    steps,
    totalTokens,
    cachePct: latestCachePct,
    totalCostUsd,
    assistantCalls,
    avgCachePct,
    totalInput,
    totalOutput,
    totalCacheRead,
    totalCacheWrite,
    latestTurnSteps,
    latestTurnDurationMs,
    latestTurnCostUsd,
    latestInput,
    latestOutput,
    latestCacheRead,
    latestCacheWrite,
    latestTtftMs,
    latestStreamMs,
    latestDurationMs,
    latestStreamTokPerSec,
    latestE2eTokPerSec,
    recent20StreamTokPerSec,
    avgStreamTokPerSec,
    latestThinkingPct,
    latestContentPct,
  };
}

/**
 * Computes the right-side SessionPanel metrics from the active linear session entries:
 * - `cachePct`: cache hit rate of the latest LLM response with prompt tokens;
 * - `totalCostUsd`: cumulative USD spent across assistant steps, falling back to
 *   built-in pricing whenever configured `ModelCost` is absent or all-zero.
 */
export function summarizeSessionPanelMetrics(
  linearEntries: readonly DisplayEntry[] | undefined,
  resolvedProviders: readonly ResolvedProvider[] | undefined
): SessionPanelMetrics {
  const full = summarizeComposerMetrics(linearEntries, resolvedProviders);
  return {
    turns: full.turns,
    steps: full.steps,
    totalTokens: full.totalTokens,
    cachePct: full.cachePct,
    totalCostUsd: full.totalCostUsd,
  };
}
