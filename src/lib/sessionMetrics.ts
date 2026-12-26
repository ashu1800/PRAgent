import type { DisplayEntry, ModelCost, ResolvedProvider } from "../types/ipc.ts";
import { computeCacheHitRatePct } from "./agentHelpers.ts";
import { smartContextSnapshot } from "./contextStats.ts";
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
  /** 会话累计输入，包含未缓存输入、缓存读取和缓存写入。 */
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
  /** 会话内输出量和总耗时均为正的请求：累计输出词元 / 累计请求秒数（含首字等待）。 */
  streamTokPerSec?: number;
  latestThinkingPct: number;
  latestContentPct: number;
  /** 本分支工具结果智能上下文累计处理字节数（缩减前的原始字节）。 */
  scProcessedBytes: number;
  /** 扣除 context_search 回查恢复字节后的净减少字节数，避免重复计算。 */
  scNetReductionBytes: number;
  /** 成功的 context_search 回查次数。 */
  scLookups: number;
}

// 历史消息以不可变内容数组共享，追加一步时无需重新序列化旧的工具参数。
const outputChars = new WeakMap<readonly unknown[], { thinkingChars: number; bodyChars: number }>();

function measureAssistantOutputChars(content: readonly unknown[]): {
  thinkingChars: number;
  bodyChars: number;
} {
  const cached = outputChars.get(content);
  if (cached) return cached;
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
  const measured = { thinkingChars, bodyChars };
  outputChars.set(content, measured);
  return measured;
}

interface PricingContext {
  /** 影响费用查找的所有值的指纹；变化时旧累加器不可复用。 */
  key: string;
  providerCostMap: Map<string, ModelCost>;
  modelIdCostMap: Map<string, ModelCost>;
  aliasNameMap: Map<string, string>;
}

function costKey(cost?: ModelCost | null): string {
  if (!cost) return "";
  const input = Number.isFinite(cost.input) ? String(cost.input) : "0";
  const output = Number.isFinite(cost.output) ? String(cost.output) : "0";
  const cacheRead = Number.isFinite(cost.cacheRead) ? String(cost.cacheRead) : "0";
  const cacheWrite = Number.isFinite(cost.cacheWrite) ? String(cost.cacheWrite) : "0";
  return `${input}/${output}/${cacheRead}/${cacheWrite}`;
}

function resolvePricingContext(resolvedProviders: readonly ResolvedProvider[] | undefined): PricingContext {
  const providerCostMap = new Map<string, ModelCost>();
  const modelIdCostMap = new Map<string, ModelCost>();
  const aliasNameMap = new Map<string, string>();
  const keyParts: string[] = [];

  for (const p of resolvedProviders ?? []) {
    keyParts.push(`P:${p.id}:${p.models.length}`);
    for (const m of p.models) {
      const providerKey = `${m.provider}/${m.id}`.toLowerCase();
      const hasCost = hasPositiveModelCost(m.cost);
      if (hasCost && m.cost) {
        providerCostMap.set(providerKey, m.cost);
        const idKey = m.id.toLowerCase();
        if (!modelIdCostMap.has(idKey)) {
          modelIdCostMap.set(idKey, m.cost);
        }
      }
      if (m.name && m.name !== m.id) {
        aliasNameMap.set(providerKey, m.name);
      }
      keyParts.push(`${providerKey}\u0001${m.name ?? ""}\u0001${hasCost ? costKey(m.cost) : ""}`);
    }
  }

  return { key: keyParts.join("\u0002"), providerCostMap, modelIdCostMap, aliasNameMap };
}

/**
 * 截至某个条目前缀的统计累加器。它只保存标量：
 * - 追加时浅拷贝后只累加新增后缀，旧条目的统计开销不重算；
 * - 旧快照的累加器从不被原地修改，因此旧数组与旧返回值始终可重复使用。
 */
interface MetricsAccumulator {
  entryCount: number;
  turns: number;
  steps: number;
  assistantCalls: number;
  totalUncachedInput: number;
  totalOutput: number;
  totalCacheRead: number;
  totalCacheWrite: number;
  totalCostUsd: number;
  latestCachePct: number;
  scProcessedBytes: number;
  scReductionBytes: number;
  scRecoveredBytes: number;
  scLookups: number;
  latestTurnSteps: number;
  latestTurnDurationMs: number;
  latestTurnCostUsd: number;
  latestThinkingChars: number;
  latestBodyChars: number;
  latestInput: number;
  latestOutput: number;
  latestCacheRead: number;
  latestCacheWrite: number;
  latestTtftMs?: number;
  latestStreamMs?: number;
  latestDurationMs?: number;
  tpsOutputTokens: number;
  tpsDurationMs: number;
}

function createEmptyAccumulator(): MetricsAccumulator {
  return {
    entryCount: 0,
    turns: 0,
    steps: 0,
    assistantCalls: 0,
    totalUncachedInput: 0,
    totalOutput: 0,
    totalCacheRead: 0,
    totalCacheWrite: 0,
    totalCostUsd: 0,
    latestCachePct: 0,
    scProcessedBytes: 0,
    scReductionBytes: 0,
    scRecoveredBytes: 0,
    scLookups: 0,
    latestTurnSteps: 0,
    latestTurnDurationMs: 0,
    latestTurnCostUsd: 0,
    latestThinkingChars: 0,
    latestBodyChars: 0,
    latestInput: 0,
    latestOutput: 0,
    latestCacheRead: 0,
    latestCacheWrite: 0,
    latestTtftMs: undefined,
    latestStreamMs: undefined,
    latestDurationMs: undefined,
    tpsOutputTokens: 0,
    tpsDurationMs: 0,
  };
}

function accumulateEntry(
  state: MetricsAccumulator,
  entry: DisplayEntry,
  pricing: PricingContext
): void {
  if (entry.kind !== "message") return;
  if (entry.message.role === "user") {
    // Only user-authored turn boundaries count: subagent/agent relay messages
    // (`source`) and internal continuation notices are not new chat turns.
    if (isUserTurnBoundary(entry)) {
      state.turns += 1;
      state.latestTurnSteps = 0;
      state.latestTurnDurationMs = 0;
      state.latestTurnCostUsd = 0;
      state.latestThinkingChars = 0;
      state.latestBodyChars = 0;
    }
    return;
  }
  if (entry.message.role === "toolResult") {
    const details = entry.message.details;
    if (entry.message.isError) return;
    const snapshot = smartContextSnapshot(details);
    if (snapshot) {
      state.scProcessedBytes += snapshot.originalBytes;
      state.scReductionBytes += Math.max(0, snapshot.originalBytes - snapshot.previewBytes);
    }
    const bytes = details?.searchBytes;
    if (entry.message.toolName === "context_search" && bytes !== undefined && Number.isSafeInteger(bytes) && bytes >= 0) {
      state.scLookups += 1;
      state.scRecoveredBytes += bytes;
    }
    return;
  }
  if (entry.message.role !== "assistant") return;

  // 一次模型请求落一条 assistant 记录；工具结果只是该次请求的执行产物，不算一步。
  state.steps += 1;
  state.latestTurnSteps += 1;
  state.assistantCalls += 1;

  const chars = measureAssistantOutputChars(entry.message.content);
  state.latestThinkingChars += chars.thinkingChars;
  state.latestBodyChars += chars.bodyChars;

  const usage = entry.message.usage;
  if (!usage) return;

  state.totalUncachedInput += usage.input;
  state.totalOutput += usage.output;
  state.totalCacheRead += usage.cacheRead;
  state.totalCacheWrite += usage.cacheWrite;

  state.latestInput = usage.input;
  state.latestOutput = usage.output;
  state.latestCacheRead = usage.cacheRead;
  state.latestCacheWrite = usage.cacheWrite;

  const promptDenom = usage.input + usage.cacheRead;
  if (promptDenom > 0) {
    state.latestCachePct = computeCacheHitRatePct(usage.cacheRead, promptDenom);
  }

  const { output, durationMs, ttftMs } = usage;
  const hasDuration = durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0;
  const streamMs = hasDuration && ttftMs !== undefined && ttftMs >= 0 && ttftMs <= durationMs
    ? durationMs - ttftMs
    : undefined;
  state.latestDurationMs = durationMs;
  state.latestTtftMs = ttftMs;
  state.latestStreamMs = streamMs;
  if (hasDuration) state.latestTurnDurationMs += durationMs;

  // 与 sub2api 的 formatUsageOutputRate 一致：使用完整请求耗时，不扣除 TTFT。
  if (hasDuration && durationMs > 0 && Number.isFinite(output) && output > 0) {
    state.tpsOutputTokens += output;
    state.tpsDurationMs += durationMs;
  }

  const providerKey = `${entry.message.provider}/${entry.message.model}`.toLowerCase();
  const aliasName = pricing.aliasNameMap.get(providerKey);
  const cost =
    pricing.providerCostMap.get(providerKey) ??
    lookupBuiltinModelCost(entry.message.model) ??
    pricing.modelIdCostMap.get(entry.message.model.toLowerCase()) ??
    (aliasName ? lookupBuiltinModelCost(aliasName) : null);

  if (cost) {
    const stepCost = calculateTokenCostUsd(usage, cost);
    state.totalCostUsd += stepCost;
    state.latestTurnCostUsd += stepCost;
  }
}

function accumulateRange(
  state: MetricsAccumulator,
  entries: readonly DisplayEntry[],
  from: number,
  to: number,
  pricing: PricingContext
): void {
  for (let i = from; i < to; i += 1) {
    accumulateEntry(state, entries[i], pricing);
  }
  state.entryCount = to;
}

function finalizeMetrics(state: MetricsAccumulator): ComposerSessionMetrics {
  const totalInput = state.totalUncachedInput + state.totalCacheRead + state.totalCacheWrite;
  const avgCachePct = computeCacheHitRatePct(state.totalCacheRead, state.totalUncachedInput + state.totalCacheRead);
  const totalChars = state.latestThinkingChars + state.latestBodyChars;
  const latestThinkingPct =
    totalChars > 0 ? Math.round((state.latestThinkingChars / totalChars) * 100) : 0;
  const latestContentPct = totalChars > 0 ? 100 - latestThinkingPct : 0;

  return {
    turns: state.turns,
    steps: state.steps,
    totalTokens: totalInput + state.totalOutput,
    cachePct: state.latestCachePct,
    totalCostUsd: state.totalCostUsd,
    assistantCalls: state.assistantCalls,
    avgCachePct,
    totalInput,
    totalOutput: state.totalOutput,
    totalCacheRead: state.totalCacheRead,
    totalCacheWrite: state.totalCacheWrite,
    latestTurnSteps: state.latestTurnSteps,
    latestTurnDurationMs: state.latestTurnDurationMs,
    latestTurnCostUsd: state.latestTurnCostUsd,
    latestInput: state.latestInput,
    latestOutput: state.latestOutput,
    latestCacheRead: state.latestCacheRead,
    latestCacheWrite: state.latestCacheWrite,
    latestTtftMs: state.latestTtftMs,
    latestStreamMs: state.latestStreamMs,
    latestDurationMs: state.latestDurationMs,
    streamTokPerSec: state.tpsDurationMs > 0 ? (state.tpsOutputTokens * 1000) / state.tpsDurationMs : undefined,
    latestThinkingPct,
    latestContentPct,
    scProcessedBytes: state.scProcessedBytes,
    scNetReductionBytes: state.scReductionBytes - state.scRecoveredBytes,
    scLookups: state.scLookups,
  };
}

interface CachedMetricsSnapshot {
  entries: readonly DisplayEntry[];
  pricingKey: string;
  state: MetricsAccumulator;
}

// 各条目数组快照独立缓存：切换会话、重载或回到旧数组时不会串用统计。
// 用 WeakMap 以数组为键，避免长期持有已经被丢弃的会话快照。
const metricsSnapshots = new WeakMap<readonly DisplayEntry[], CachedMetricsSnapshot>();
let latestMetricsSnapshot: CachedMetricsSnapshot | undefined;
const emptyEntries: readonly DisplayEntry[] = [];

/**
 * O(n) 引用比较：只有新数组的整个旧前缀与旧快照逐项为同一引用时，
 * 才能确认这次变化只是尾部追加，而不是插入、替换、撤回或重排。
 */
function hasSameReferencePrefix(prefix: readonly DisplayEntry[], entries: readonly DisplayEntry[]): boolean {
  if (entries.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (entries[i] !== prefix[i]) return false;
  }
  return true;
}

/**
 * Computes rich session & latest-turn metrics for the composer footer and hover popovers.
 *
 * 增量复用：同一数组快照与同一份定价直接命中缓存；数组只在尾部追加时复用上一份
 * 累加器并只扫描新增后缀。数组被替换、插入/回退、条目的元数据或定价变化时，
 * 前缀引用比较会在首个不一致处失败并回退到完整重算，保证结果与逐条全算一致。
 */
export function summarizeComposerMetrics(
  linearEntries: readonly DisplayEntry[] | undefined,
  resolvedProviders: readonly ResolvedProvider[] | undefined
): ComposerSessionMetrics {
  const entries = linearEntries ?? emptyEntries;
  const pricing = resolvePricingContext(resolvedProviders);

  const cached = metricsSnapshots.get(entries);
  if (cached && cached.pricingKey === pricing.key && cached.state.entryCount === entries.length) {
    latestMetricsSnapshot = cached;
    return finalizeMetrics(cached.state);
  }

  const base = latestMetricsSnapshot;
  let snapshot: CachedMetricsSnapshot;
  if (
    base &&
    base.pricingKey === pricing.key &&
    base.entries !== entries &&
    base.entries.length <= entries.length &&
    hasSameReferencePrefix(base.entries, entries)
  ) {
    const state = { ...base.state };
    accumulateRange(state, entries, state.entryCount, entries.length, pricing);
    snapshot = { entries, pricingKey: pricing.key, state };
  } else {
    const state = createEmptyAccumulator();
    accumulateRange(state, entries, 0, entries.length, pricing);
    snapshot = { entries, pricingKey: pricing.key, state };
  }

  metricsSnapshots.set(entries, snapshot);
  latestMetricsSnapshot = snapshot;
  return finalizeMetrics(snapshot.state);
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
