import type { DisplayEntry, ModelCost, ResolvedProvider } from "../types/ipc.ts";
import { computeCacheHitRatePct } from "./agentHelpers.ts";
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

function isGoalContinueEntry(entry: DisplayEntry): boolean {
  if (entry.kind !== "message" || entry.message.role !== "user") return false;
  return entry.message.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .some((part) => part.text.includes("<goal_continue"));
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
  let totalTokens = 0;
  let totalCostUsd = 0;
  let latestCachePct = 0;

  for (const entry of linearEntries ?? []) {
    if (entry.kind !== "message") continue;
    if (entry.message.role === "user") {
      if (!isGoalContinueEntry(entry)) turns += 1;
      continue;
    }
    if (entry.message.role === "toolResult") {
      steps += 1;
      continue;
    }
    if (entry.message.role !== "assistant") continue;

    steps += 1;
    const usage = entry.message.usage;
    if (!usage) continue;

    totalTokens += usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    const promptDenom = usage.input + usage.cacheRead;
    if (promptDenom > 0) {
      latestCachePct = computeCacheHitRatePct(usage.cacheRead, promptDenom);
    }

    const providerKey = `${entry.message.provider}/${entry.message.model}`.toLowerCase();
    const aliasName = aliasNameMap.get(providerKey);
    const cost =
      providerCostMap.get(providerKey) ??
      lookupBuiltinModelCost(entry.message.model) ??
      modelIdCostMap.get(entry.message.model.toLowerCase()) ??
      (aliasName ? lookupBuiltinModelCost(aliasName) : null);

    if (cost) {
      totalCostUsd += calculateTokenCostUsd(usage, cost);
    }
  }

  return {
    turns,
    steps,
    totalTokens,
    cachePct: latestCachePct,
    totalCostUsd,
  };
}
