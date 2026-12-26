import { strict as assert } from "node:assert";
import { test } from "node:test";
import { computeCacheHitRatePct } from "../src/lib/agentHelpers.ts";
import { isUserTurnBoundary } from "../src/lib/chatTurns.ts";
import { smartContextSnapshot } from "../src/lib/contextStats.ts";
import {
  calculateTokenCostUsd,
  hasPositiveModelCost,
  lookupBuiltinModelCost,
} from "../src/lib/modelPricing.ts";
import { summarizeComposerMetrics, summarizeSessionPanelMetrics } from "../src/lib/sessionMetrics.ts";
import type { DisplayEntry, ModelCost, ResolvedProvider } from "../src/types/ipc.ts";

const makeCost = (input: number, output: number, cacheRead: number, cacheWrite: number): ModelCost => ({
  input, output, cacheRead, cacheWrite,
});

const makeProvider = (
  cost: ModelCost,
  name = "Mock Sonnet",
  modelId = "mock-sonnet"
): ResolvedProvider => ({
  id: "mock",
  name: "Mock",
  baseUrl: "https://mock.local",
  api: "anthropic-messages" as const,
  isBuiltin: false,
  models: [
    {
      id: modelId,
      name,
      provider: "mock",
      api: "anthropic-messages" as const,
      baseUrl: "https://mock.local",
      reasoning: false,
      reasoningLevels: [],
      supportsImage: false,
      contextWindow: 200000,
      maxTokens: 8192,
      headers: {},
      cost,
    },
  ],
});

const textPart = (value: string) => ({ type: "text" as const, text: value });

const userEntry = (id: string, text = id, source?: Record<string, unknown>): DisplayEntry => ({
  kind: "message",
  id,
  timestamp: "",
  ...(source ? { source } : {}),
  message: { role: "user", timestamp: 1, content: [textPart(text)] },
}) as DisplayEntry;

const makeUsage = (
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  durationMs?: number,
  ttftMs?: number
): Record<string, unknown> => {
  const usage: Record<string, unknown> = {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
  };
  if (durationMs !== undefined) usage.durationMs = durationMs;
  if (ttftMs !== undefined) usage.ttftMs = ttftMs;
  return usage;
};

interface AssistantOptions {
  usage?: Record<string, unknown>;
  provider?: string;
  model?: string;
  thoughts?: string;
  text?: string;
  toolCall?: { id: string; name: string; arguments: Record<string, unknown> };
  stopReason?: string;
}

const assistantEntry = (id: string, options: AssistantOptions = {}): DisplayEntry => {
  const content: unknown[] = [];
  if (options.thoughts !== undefined) {
    content.push({ type: "thinking", thinking: options.thoughts });
  }
  if (options.toolCall !== undefined) {
    content.push({
      type: "toolCall",
      id: options.toolCall.id,
      name: options.toolCall.name,
      arguments: options.toolCall.arguments,
    });
  }
  if (options.text !== undefined) {
    content.push({ type: "text", text: options.text });
  }
  const message: Record<string, unknown> = {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: options.provider ?? "mock",
    model: options.model ?? "mock-sonnet",
    stopReason: options.stopReason ?? "stop",
    timestamp: 1,
  };
  if (options.usage !== undefined) message.usage = options.usage;
  return { kind: "message", id, timestamp: "", message } as unknown as DisplayEntry;
};

interface ToolResultOptions {
  toolName?: string;
  isError?: boolean;
  details?: Record<string, unknown>;
}

const resultEntry = (
  id: string,
  toolCallId: string,
  options: ToolResultOptions = {}
): DisplayEntry => ({
  kind: "message",
  id,
  timestamp: "",
  message: {
    role: "toolResult",
    timestamp: 1,
    toolCallId,
    toolName: options.toolName ?? "read",
    isError: options.isError ?? false,
    content: [textPart(id)],
    ...(options.details ? { details: options.details } : {}),
  },
}) as DisplayEntry;

// 独立的逐条全量参考实现：测试不依赖被测缓存路径，直接按原始定义重算。
function measureOutput(content: readonly unknown[]): { thinkingChars: number; bodyChars: number } {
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

function referenceMetrics(
  linearEntries: readonly DisplayEntry[] | undefined,
  resolvedProviders: readonly ResolvedProvider[] | undefined
): Record<string, unknown> {
  const providerCostMap = new Map<string, ModelCost>();
  const modelIdCostMap = new Map<string, ModelCost>();
  const aliasNameMap = new Map<string, string>();
  for (const p of resolvedProviders ?? []) {
    for (const m of p.models) {
      const providerKey = `${m.provider}/${m.id}`.toLowerCase();
      if (hasPositiveModelCost(m.cost)) {
        providerCostMap.set(providerKey, m.cost);
        const idKey = m.id.toLowerCase();
        if (!modelIdCostMap.has(idKey)) modelIdCostMap.set(idKey, m.cost);
      }
      if (m.name && m.name !== m.id) aliasNameMap.set(providerKey, m.name);
    }
  }

  let turns = 0;
  let steps = 0;
  let assistantCalls = 0;
  let totalUncachedInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalCostUsd = 0;
  let latestCachePct = 0;
  let scProcessedBytes = 0;
  let scReductionBytes = 0;
  let scRecoveredBytes = 0;
  let scLookups = 0;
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
  let tpsOutputTokens = 0;
  let tpsDurationMs = 0;

  for (const entry of linearEntries ?? []) {
    if (entry.kind !== "message") continue;
    if (entry.message.role === "user") {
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
      const details = entry.message.details;
      if (entry.message.isError) continue;
      const snapshot = smartContextSnapshot(details);
      if (snapshot) {
        scProcessedBytes += snapshot.originalBytes;
        scReductionBytes += Math.max(0, snapshot.originalBytes - snapshot.previewBytes);
      }
      const bytes = details?.searchBytes;
      if (entry.message.toolName === "context_search" && bytes !== undefined && Number.isSafeInteger(bytes) && bytes >= 0) {
        scLookups += 1;
        scRecoveredBytes += bytes;
      }
      continue;
    }
    if (entry.message.role !== "assistant") continue;
    steps += 1;
    latestTurnSteps += 1;
    assistantCalls += 1;
    const chars = measureOutput(entry.message.content);
    latestThinkingChars += chars.thinkingChars;
    latestBodyChars += chars.bodyChars;
    const usage = entry.message.usage;
    if (!usage) continue;
    totalUncachedInput += usage.input;
    totalOutput += usage.output;
    totalCacheRead += usage.cacheRead;
    totalCacheWrite += usage.cacheWrite;
    latestInput = usage.input;
    latestOutput = usage.output;
    latestCacheRead = usage.cacheRead;
    latestCacheWrite = usage.cacheWrite;
    const promptDenom = usage.input + usage.cacheRead;
    if (promptDenom > 0) latestCachePct = computeCacheHitRatePct(usage.cacheRead, promptDenom);
    const { output, durationMs, ttftMs } = usage;
    const hasDuration = durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0;
    const streamMs = hasDuration && ttftMs !== undefined && ttftMs >= 0 && ttftMs <= durationMs
      ? durationMs - ttftMs
      : undefined;
    latestDurationMs = durationMs;
    latestTtftMs = ttftMs;
    latestStreamMs = streamMs;
    if (hasDuration) latestTurnDurationMs += durationMs;
    if (hasDuration && durationMs > 0 && Number.isFinite(output) && output > 0) {
      tpsOutputTokens += output;
      tpsDurationMs += durationMs;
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

  const totalInput = totalUncachedInput + totalCacheRead + totalCacheWrite;
  const avgCachePct = computeCacheHitRatePct(totalCacheRead, totalUncachedInput + totalCacheRead);
  const totalChars = latestThinkingChars + latestBodyChars;
  const latestThinkingPct = totalChars > 0 ? Math.round((latestThinkingChars / totalChars) * 100) : 0;
  const latestContentPct = totalChars > 0 ? 100 - latestThinkingPct : 0;
  return {
    turns,
    steps,
    totalTokens: totalInput + totalOutput,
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
    streamTokPerSec: tpsDurationMs > 0 ? (tpsOutputTokens * 1000) / tpsDurationMs : undefined,
    latestThinkingPct,
    latestContentPct,
    scProcessedBytes,
    scNetReductionBytes: scReductionBytes - scRecoveredBytes,
    scLookups,
  };
}

function referencePanel(full: Record<string, unknown>): Record<string, unknown> {
  return {
    turns: full.turns,
    steps: full.steps,
    totalTokens: full.totalTokens,
    cachePct: full.cachePct,
    totalCostUsd: full.totalCostUsd,
  };
}

test("逐次追加复用旧前缀，求和/最新轮次/智能上下文指标与全量重算一致", () => {
  const providers = [makeProvider(makeCost(2, 8, 0.5, 1))];
  let entries: DisplayEntry[] = [];

  const append = (entry: DisplayEntry) => {
    entries = [...entries, entry];
    const actual = summarizeComposerMetrics(entries, providers);
    const expected = referenceMetrics(entries, providers);
    assert.deepEqual(actual, expected);
    assert.deepEqual(summarizeSessionPanelMetrics(entries, providers), referencePanel(expected));
  };

  append(userEntry("u1", "first prompt"));
  append(
    assistantEntry("a1", {
      thoughts: "think".repeat(10),
      text: "body".repeat(15),
      usage: makeUsage(100, 20, 900, 50, 2500, 500),
    })
  );
  append(
    resultEntry("t1", "c1", {
      toolName: "read",
      details: { smartContext: { id: "r_1", originalBytes: 20000, previewBytes: 4000, indexedBytes: 60000 } },
    })
  );
  append(resultEntry("t2", "c2", { toolName: "context_search", details: { searchBytes: 5000 } }));
  append(
    resultEntry("t3", "c3", {
      toolName: "bash",
      isError: true,
      details: { smartContext: { id: "r_2", originalBytes: 9000, previewBytes: 100, indexedBytes: 9000 } },
    })
  );
  append(
    assistantEntry("a2", {
      text: "done",
      toolCall: { id: "call-1", name: "grep", arguments: { pattern: "foo", path: "src" } },
      usage: makeUsage(200, 30, 1100, 0, 1200, 200),
      stopReason: "toolUse",
    })
  );
  append(
    userEntry("relay1", "Subagent worker completed", {
      kind: "subagentSettled",
      senderSessionId: "c1",
      senderName: "worker",
      stopReason: "completed",
      summary: "done",
    })
  );
  append(userEntry("goal1", '<goal_continue goal_id="g1">continue</goal_continue>'));
  append(userEntry("u2", "second prompt"));
  append(assistantEntry("a3", { text: "no usage row" }));
  append(
    assistantEntry("a4", {
      thoughts: "later".repeat(5),
      text: "final",
      usage: makeUsage(50, 10, 0, 0, 500, undefined),
    })
  );

  const metrics = summarizeComposerMetrics(entries, providers);
  assert.equal(metrics.turns, 2);
  assert.equal(metrics.steps, 4);
  assert.equal(metrics.assistantCalls, 4);
  assert.equal(metrics.scProcessedBytes, 20000);
  assert.equal(metrics.scNetReductionBytes, 11000);
  assert.equal(metrics.scLookups, 1);
});

test("插入、条目元数据替换、删除回退与重排均在首个失配处回退重算", () => {
  const providers = [makeProvider(makeCost(2, 8, 0.5, 1))];
  const base = [
    userEntry("u1", "one"),
    assistantEntry("a1", {
      thoughts: "t".repeat(40),
      text: "b".repeat(60),
      usage: makeUsage(100, 20, 900, 50, 2500, 500),
    }),
    resultEntry("t1", "c1", {
      toolName: "read",
      details: { smartContext: { id: "r_1", originalBytes: 20000, previewBytes: 4000, indexedBytes: 60000 } },
    }),
    userEntry("u2", "two"),
    assistantEntry("a2", {
      text: "answer",
      usage: makeUsage(200, 30, 1100, 0, 1200, 200),
    }),
  ];
  const first = summarizeComposerMetrics(base, providers);
  assert.deepEqual(first, referenceMetrics(base, providers));
  const firstSnapshot = { ...first };
  const baseLength = base.length;

  const variants: DisplayEntry[][] = [];

  // 中间插入：后半段引用整体右移，前缀比较必须在插入点失败。
  variants.push([...base.slice(0, 2), userEntry("inserted", "插入"), ...base.slice(2)]);

  // 条目元数据替换：label 不参与统计，但条目对象已换，必须在失配处回退。
  const labeled = { ...base[1], label: "已改标签" } as DisplayEntry;
  variants.push(base.map((entry, index) => (index === 1 ? labeled : entry)));

  // assistant 元数据（模型/用量）替换。
  const replacedAssistant = assistantEntry("a2", {
    text: "answer changed",
    usage: makeUsage(999, 77, 0, 0, 300, 100),
  });
  variants.push(base.map((entry) => (entry.id === "a2" ? replacedAssistant : entry)));

  // 删除中间工具结果。
  variants.push(base.filter((entry) => entry.id !== "t1"));

  // 撤回尾部两步。
  variants.push(base.slice(0, base.length - 2));

  // 尾部只剩一条消息。
  variants.push(base.slice(0, 1));

  // 重排。
  variants.push([base[0], base[2], base[1], ...base.slice(3)]);

  for (const variant of variants) {
    const actual = summarizeComposerMetrics(variant, providers);
    assert.deepEqual(actual, referenceMetrics(variant, providers));
    assert.deepEqual(summarizeSessionPanelMetrics(variant, providers), referencePanel(referenceMetrics(variant, providers)));
  }

  // 旧快照与其返回值不被后续变体污染。
  assert.deepEqual(first, firstSnapshot);
  assert.deepEqual(summarizeComposerMetrics(base, providers), firstSnapshot);
  assert.equal(base.length, baseLength);

  // 空数组与 undefined 也走同一稳定出口。
  assert.deepEqual(summarizeComposerMetrics([], providers), referenceMetrics([], providers));
  assert.deepEqual(summarizeComposerMetrics(undefined, providers), referenceMetrics(undefined, providers));
});

test("定价与模型元数据变化立即失效费用缓存，旧快照保持原值", () => {
  const entries = [
    userEntry("u1", "price check"),
    assistantEntry("a1", {
      text: "reply",
      usage: makeUsage(1000, 500, 200, 100, 2000, 400),
    }),
  ];
  const baseProviders = [makeProvider(makeCost(2, 10, 0.5, 1))];
  const first = summarizeComposerMetrics(entries, baseProviders);
  assert.deepEqual(first, referenceMetrics(entries, baseProviders));
  assert.equal(first.totalCostUsd > 0, true);
  const firstSnapshot = { ...first };

  // 新定价数组：相同模型翻倍价格。
  const doubledProviders = [makeProvider(makeCost(4, 20, 1, 2))];
  const doubled = summarizeComposerMetrics(entries, doubledProviders);
  assert.equal(doubled.totalCostUsd, first.totalCostUsd * 2);
  assert.deepEqual(doubled, referenceMetrics(entries, doubledProviders));
  assert.deepEqual(first, firstSnapshot);

  // 同一 providers 数组内原地改价：指纹按值计算，也必须重算。
  const mutableProviders = [makeProvider(makeCost(2, 10, 0.5, 1))];
  const beforeMutation = summarizeComposerMetrics(entries, mutableProviders);
  mutableProviders[0].models[0].cost.output = 100;
  const afterMutation = summarizeComposerMetrics(entries, mutableProviders);
  assert.notEqual(afterMutation.totalCostUsd, beforeMutation.totalCostUsd);
  assert.deepEqual(afterMutation, referenceMetrics(entries, mutableProviders));

  // 清除自定义定价后回退到内建价表/无价。
  const zeroCostProviders = [makeProvider(makeCost(0, 0, 0, 0))];
  const zeroed = summarizeComposerMetrics(entries, zeroCostProviders);
  assert.equal(zeroed.totalCostUsd, 0);
  assert.deepEqual(zeroed, referenceMetrics(entries, zeroCostProviders));

  // 别名元数据会改变内建价表查找结果。
  const aliasEntries = [
    userEntry("u1", "alias check"),
    assistantEntry("a1", {
      text: "reply",
      provider: "mock",
      model: "custom-model",
      usage: makeUsage(1000, 500, 200, 100, 2000, 400),
    }),
  ];
  const deepseekAlias = [makeProvider(makeCost(0, 0, 0, 0), "deepseek-chat", "custom-model")];
  const gptAlias = [makeProvider(makeCost(0, 0, 0, 0), "gpt-4o", "custom-model")];
  const deeepseekResult = summarizeComposerMetrics(aliasEntries, deepseekAlias);
  assert.equal(deeepseekResult.totalCostUsd > 0, true);
  assert.deepEqual(deeepseekResult, referenceMetrics(aliasEntries, deepseekAlias));
  const gptResult = summarizeComposerMetrics(aliasEntries, gptAlias);
  assert.notEqual(gptResult.totalCostUsd, deeepseekResult.totalCostUsd);
  assert.deepEqual(gptResult, referenceMetrics(aliasEntries, gptAlias));
});

test("切换会话、重载与共享前缀分支不会串用统计且旧返回对象不可变", () => {
  const providers = [makeProvider(makeCost(2, 8, 0.5, 1))];
  const shared = [
    userEntry("u1", "shared"),
    assistantEntry("a1", { text: "shared answer", usage: makeUsage(100, 20, 900, 50, 2500, 500) }),
  ];
  const sessionA = [
    ...shared,
    assistantEntry("a2", { text: "A next", usage: makeUsage(200, 30, 1100, 0, 1200, 200) }),
    resultEntry("t1", "c1", { toolName: "context_search", details: { searchBytes: 2500 } }),
  ];
  const sessionB = [
    userEntry("b1", "other session"),
    assistantEntry("b1a", { text: "B answer", usage: makeUsage(700, 40, 0, 0, 800, undefined) }),
  ];

  const firstA = summarizeComposerMetrics(sessionA, providers);
  assert.deepEqual(firstA, referenceMetrics(sessionA, providers));
  const firstASnapshot = { ...firstA };

  const firstB = summarizeComposerMetrics(sessionB, providers);
  assert.deepEqual(firstB, referenceMetrics(sessionB, providers));
  const firstBSnapshot = { ...firstB };

  // 切回旧会话：走该数组的独立缓存，不串用 B 的累加器。
  assert.deepEqual(summarizeComposerMetrics(sessionA, providers), firstASnapshot);
  assert.deepEqual(summarizeComposerMetrics(sessionB, providers), firstBSnapshot);

  // 共享同一前缀引用的分支（插入点不同）：只有整段引用前缀一致才能复用。
  const sessionC = [...sessionA.slice(0, 2), userEntry("c1", "branch from shared")];
  assert.deepEqual(summarizeComposerMetrics(sessionC, providers), referenceMetrics(sessionC, providers));

  // 旧会话追加：只处理 A 的新尾项，旧完整快照与旧返回对象保持原样。
  const extendedA = [
    ...sessionA,
    assistantEntry("a3", { text: "A appended", usage: makeUsage(50, 5, 20, 0, 300, 100) }),
  ];
  assert.deepEqual(summarizeComposerMetrics(extendedA, providers), referenceMetrics(extendedA, providers));
  assert.deepEqual(firstA, firstASnapshot);
  assert.deepEqual(firstB, firstBSnapshot);
  assert.deepEqual(summarizeComposerMetrics(sessionA, providers), firstASnapshot);

  // 重载生成新数组但内容相同：结果正确，旧快照照旧可用。
  const reloadedA = sessionA.map((entry) => ({ ...entry } as DisplayEntry));
  assert.deepEqual(summarizeComposerMetrics(reloadedA, providers), referenceMetrics(reloadedA, providers));
  assert.deepEqual(summarizeComposerMetrics(sessionA, providers), firstASnapshot);

  // 相同定价值但新的 providers 数组对象不触发无谓重算错误。
  const cloneProviders = [makeProvider(makeCost(2, 8, 0.5, 1))];
  assert.deepEqual(summarizeComposerMetrics(extendedA, cloneProviders), referenceMetrics(extendedA, providers));
});

test("追加时不再读取已处理旧条目的元数据，旧快照隔离", () => {
  const providers = [makeProvider(makeCost(2, 8, 0.5, 1))];
  let locked = false;
  let oldReads = 0;

  const guarded = (entry: DisplayEntry): DisplayEntry => {
    const raw = entry as unknown as { kind: string; id: string; timestamp: string; message: unknown };
    const plain = { kind: raw.kind, id: raw.id, timestamp: raw.timestamp } as Record<string, unknown>;
    Object.defineProperty(plain, "message", {
      configurable: true,
      enumerable: true,
      get: () => {
        oldReads += 1;
        if (locked) throw new Error("已处理的旧条目被重新读取");
        return raw.message;
      },
    });
    return plain as unknown as DisplayEntry;
  };

  const firstEntry = guarded(userEntry("u1", "locked prompt"));
  const secondEntry = guarded(
    assistantEntry("a1", {
      thoughts: "t".repeat(30),
      text: "b".repeat(40),
      usage: makeUsage(100, 20, 900, 40, 2000, 500),
    })
  );
  const base = [firstEntry, secondEntry];
  const baseResult = summarizeComposerMetrics(base, providers);
  assert.deepEqual(baseResult, referenceMetrics(base, providers));
  const baseSnapshot = { ...baseResult };
  assert.equal(oldReads > 0, true);

  oldReads = 0;
  locked = true;
  const appended = [...base, assistantEntry("a2", { text: "only new", usage: makeUsage(30, 10, 100, 0, 600, 100) })];
  const appendedResult = summarizeComposerMetrics(appended, providers);
  assert.equal(oldReads, 0);
  assert.notEqual(appendedResult.steps, baseSnapshot.steps);

  // 连续第二次追加仍然不重读任何旧条目（包括第一轮新增的旧条）。
  oldReads = 0;
  const appendedTwice = [
    ...appended,
    resultEntry("t1", "c1", {
      toolName: "read",
      details: { smartContext: { id: "r_1", originalBytes: 1000, previewBytes: 200, indexedBytes: 1000 } },
    }),
  ];
  const finalResult = summarizeComposerMetrics(appendedTwice, providers);
  assert.equal(oldReads, 0);
  locked = false;

  assert.deepEqual(finalResult, referenceMetrics(appendedTwice, providers));
  assert.deepEqual(baseResult, baseSnapshot);
  assert.deepEqual(summarizeComposerMetrics(base, providers), baseSnapshot);
});

test("10000 步会话逐步追加保持线性重用且只需读取旧条目一次", () => {
  const providers = [makeProvider(makeCost(2, 8, 0.5, 1))];
  let locked = false;
  let firstEntryReads = 0;

  const rawFirst = userEntry("u1", "10000 step prompt");
  const rawMessage = (rawFirst as unknown as { message: unknown }).message;
  const guardedFirst = { kind: "message", id: "u1", timestamp: "" } as Record<string, unknown>;
  Object.defineProperty(guardedFirst, "message", {
    configurable: true,
    enumerable: true,
    get: () => {
      firstEntryReads += 1;
      if (locked) throw new Error("旧快照条目被重算读取");
      return rawMessage;
    },
  });
  const firstEntry = guardedFirst as unknown as DisplayEntry;

  let entries: DisplayEntry[] = [firstEntry];
  const initial = summarizeComposerMetrics(entries, providers);
  assert.equal(firstEntryReads > 0, true);
  assert.equal(initial.steps, 0);

  const startedAt = Date.now();
  firstEntryReads = 0;
  locked = true;
  for (let i = 0; i < 10000; i += 1) {
    const step = assistantEntry(`a${i}`, {
      thoughts: i % 5 === 0 ? "th".repeat(i % 11) : undefined,
      text: `step-${i}`,
      usage: makeUsage(10 + (i % 7), 5 + (i % 3), 100 + (i % 13), i % 4, 1000 + (i % 9) * 100, i % 3 === 0 ? 200 : 0),
    });
    entries = [...entries, step];
    const metrics = summarizeComposerMetrics(entries, providers);
    assert.equal(metrics.steps, i + 1);
    assert.equal(metrics.turns, 1);
    assert.equal(metrics.latestTurnSteps, i + 1);
  }
  const elapseedMs = Date.now() - startedAt;
  assert.equal(firstEntryReads, 0);
  locked = false;

  const final = summarizeComposerMetrics(entries, providers);
  const expected = referenceMetrics(entries, providers);
  assert.deepEqual(final, expected);
  assert.equal(final.steps, 10000);
  assert.equal(final.assistantCalls, 10000);
  assert.equal(final.latestTurnSteps, 10000);
  assert.equal(final.turns, 1);
  assert.equal(final.totalTokens, expected.totalTokens);
  assert.equal(final.totalCostUsd, expected.totalCostUsd);
  // 1 万次数组前缀引用比较仍应远低于全量迭代式退化（此界限宽松，仅防明显回退）。
  assert.equal(elapseedMs < 10000, true);
  assert.equal(summarizeComposerMetrics(entries.slice(0, 5001), providers).steps, 5000);
});
