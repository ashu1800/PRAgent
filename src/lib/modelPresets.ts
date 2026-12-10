import type { ApiProtocol, ReasoningLevelOption, ResolvedModel, ThinkingLevel } from "../types/ipc.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Canonical effort order used by the per-model reasoning tier editor. */
export const REASONING_LEVEL_ORDER = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

/**
 * Options a tier dropdown may offer: the row's current level plus every unused preset.
 * Levels already configured on other rows are omitted instead of shown as disabled.
 */
export function availableReasoningLevels(
  configured: readonly ReasoningLevelOption[],
  current: string
): string[] {
  const currentLevel = current.toLowerCase();
  const used = new Set(configured.map((item) => item.level.toLowerCase()));
  return REASONING_LEVEL_ORDER.filter((level) => level === currentLevel || !used.has(level));
}

/**
 * Next tier to append. It follows the last configured tier in canonical order, so
 * "low" → "medium" and "high" → "xhigh"; returns null once nothing stronger is left.
 */
export function nextReasoningLevel(
  configured: readonly ReasoningLevelOption[]
): string | null {
  const used = new Set(configured.map((item) => item.level.toLowerCase()));
  const last = configured[configured.length - 1]?.level.toLowerCase();
  const start = last ? REASONING_LEVEL_ORDER.indexOf(last as (typeof REASONING_LEVEL_ORDER)[number]) : -1;
  for (let index = start + 1; index < REASONING_LEVEL_ORDER.length; index += 1) {
    if (!used.has(REASONING_LEVEL_ORDER[index])) return REASONING_LEVEL_ORDER[index];
  }
  return null;
}

function toLevelOptions(levels: readonly string[]): ReasoningLevelOption[] {
  return levels.map((level) => ({ level, apiValue: level }));
}

function normalizeModelLookupId(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  if (!trimmed) return "";
  const afterSlash = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  return afterSlash.includes(":") ? afterSlash.slice(0, afterSlash.indexOf(":")) : afterSlash;
}

export interface InferredReasoningProfile {
  matched: boolean;
  reasoning: boolean;
  reasoningLevels: ReasoningLevelOption[];
}

/**
 * Infers whether a model supports reasoning and which effort tiers it accepts based on model ID.
 * Used when adding or fetching models in the catalog editor so tiers match the model out of the box.
 */
export function inferModelReasoningProfile(modelId: string): InferredReasoningProfile {
  const base = normalizeModelLookupId(modelId);
  if (!base) {
    return { matched: false, reasoning: false, reasoningLevels: [] };
  }

  // Explicitly non-reasoning variants even under reasoning-capable families.
  if (
    base.startsWith("gpt-5-chat") ||
    base.endsWith("-non-reasoning") ||
    base.endsWith("-instruct") ||
    base.startsWith("text-embedding") ||
    base.startsWith("embedding") ||
    base.startsWith("whisper") ||
    base.startsWith("tts-") ||
    base.startsWith("dall-e")
  ) {
    return { matched: true, reasoning: false, reasoningLevels: [] };
  }

  // OpenAI GPT-5 & o-series / Codex reasoning models
  if (base.startsWith("gpt-oss")) {
    return { matched: true, reasoning: true, reasoningLevels: toLevelOptions(["low", "medium", "high"]) };
  }
  if (
    base.startsWith("gpt-5.2") ||
    base.startsWith("gpt-5.3") ||
    base.startsWith("gpt-5.4") ||
    base.startsWith("gpt-5.1-codex-max")
  ) {
    if (base.includes("-pro")) {
      return { matched: true, reasoning: true, reasoningLevels: toLevelOptions(["medium", "high", "xhigh"]) };
    }
    return { matched: true, reasoning: true, reasoningLevels: toLevelOptions(["low", "medium", "high", "xhigh"]) };
  }
  if (base.startsWith("gpt-5") && base.includes("codex")) {
    return { matched: true, reasoning: true, reasoningLevels: toLevelOptions(["low", "medium", "high"]) };
  }
  if (base.startsWith("gpt-5")) {
    if (base.includes("-pro")) {
      return { matched: true, reasoning: true, reasoningLevels: toLevelOptions(["medium", "high", "xhigh"]) };
    }
    return { matched: true, reasoning: true, reasoningLevels: toLevelOptions(["minimal", "low", "medium", "high"]) };
  }
  if (
    base === "o1" ||
    base.startsWith("o1-pro") ||
    base.startsWith("o1-preview") ||
    base.startsWith("o3") ||
    base.startsWith("o4") ||
    base.startsWith("codex-mini")
  ) {
    return { matched: true, reasoning: true, reasoningLevels: toLevelOptions(["low", "medium", "high"]) };
  }

  // Anthropic Claude 3.7 / 4.x / 4.5 / 4.6 models
  if (
    base.startsWith("claude") &&
    (base.includes("4-6") || base.includes("4.6"))
  ) {
    return { matched: true, reasoning: true, reasoningLevels: toLevelOptions(["low", "medium", "high", "max"]) };
  }
  if (
    base.startsWith("claude-3-7-sonnet") ||
    base.startsWith("claude-3.7-sonnet") ||
    base.startsWith("claude-sonnet-4") ||
    base.startsWith("claude-opus-4") ||
    base.startsWith("claude-haiku-4-5") ||
    base.startsWith("claude-haiku-4.5") ||
    base.startsWith("claude-4")
  ) {
    return { matched: true, reasoning: true, reasoningLevels: toLevelOptions(["low", "medium", "high"]) };
  }

  // Zhipu GLM-4.5 / 4.6 / 4.7 / 5 / Z1 series
  if (
    base.startsWith("glm-5") ||
    base.startsWith("glm-4.7") ||
    base.startsWith("glm-4.6") ||
    base.startsWith("glm-4.5") ||
    base.startsWith("glm-z1")
  ) {
    return { matched: true, reasoning: true, reasoningLevels: toLevelOptions(["low", "medium", "high"]) };
  }

  // Google Gemini 2.5 / 3 / 2.0-thinking series
  if (base.startsWith("gemini-3")) {
    if (base.includes("-pro")) {
      return { matched: true, reasoning: true, reasoningLevels: toLevelOptions(["low", "high"]) };
    }
    return { matched: true, reasoning: true, reasoningLevels: toLevelOptions(["minimal", "low", "medium", "high"]) };
  }
  if (
    base.startsWith("gemini-2.5") ||
    base.startsWith("gemini-2-5") ||
    base.startsWith("gemini-2.0-flash-thinking") ||
    base.startsWith("gemini-2-0-flash-thinking")
  ) {
    return { matched: true, reasoning: true, reasoningLevels: toLevelOptions(["low", "medium", "high"]) };
  }

  // xAI Grok reasoning models
  if (
    base.startsWith("grok-3-mini") ||
    base.startsWith("grok-4") ||
    base.startsWith("grok-code")
  ) {
    return { matched: true, reasoning: true, reasoningLevels: toLevelOptions(["low", "high"]) };
  }

  // DeepSeek / Qwen3 / QwQ / Kimi / MiniMax / Seed / generic reasoning tags
  if (
    base.startsWith("deepseek-reasoner") ||
    base.startsWith("deepseek-r1") ||
    base.startsWith("deepseek-v3.1") ||
    base.startsWith("deepseek-v3-1") ||
    base.startsWith("deepseek-v3.2") ||
    base.startsWith("deepseek-v3-2") ||
    base.startsWith("deepseek-v4") ||
    base.startsWith("qwq") ||
    base.startsWith("qwen3") ||
    base.startsWith("kimi-k1") ||
    base.startsWith("kimi-k2") ||
    base.startsWith("kimi-thinking") ||
    base.startsWith("kimi-latest") ||
    base.startsWith("minimax-m") ||
    base.startsWith("doubao-seed-1") ||
    base.includes("-r1") ||
    base.includes("reasoner") ||
    base.includes("thinking")
  ) {
    return { matched: true, reasoning: true, reasoningLevels: toLevelOptions(["low", "medium", "high"]) };
  }

  return { matched: false, reasoning: false, reasoningLevels: [] };
}

export function defaultReasoningLevelsForModel(
  modelId: string,
  protocol?: ApiProtocol
): ReasoningLevelOption[] {
  const inferred = inferModelReasoningProfile(modelId);
  if (inferred.reasoningLevels.length > 0) {
    return inferred.reasoningLevels;
  }
  if (protocol === "anthropic-messages") {
    return toLevelOptions(["low", "medium", "high", "max"]);
  }
  return toLevelOptions(["low", "medium", "high"]);
}

export function sameReasoningLevels(
  a?: readonly ReasoningLevelOption[],
  b?: readonly ReasoningLevelOption[]
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  return left.every(
    (item, idx) =>
      item.level.toLowerCase() === right[idx].level.toLowerCase() &&
      item.apiValue.trim() === right[idx].apiValue.trim()
  );
}

export function modelThinkingLevels(model?: ResolvedModel | null): ThinkingLevel[] {
  // Unknown model (e.g. the catalog has not loaded yet right after a relaunch/update):
  // keep every tier selectable so the stored session level is not misrendered as "off".
  if (!model) return [...THINKING_LEVELS];
  if (!model.reasoning) return ["off"];
  if (!model.reasoningLevels?.length) return THINKING_LEVELS.filter((level) => level !== "max");
  const allowed = new Set(model.reasoningLevels.map(({ level }) => level.toLowerCase()));
  return THINKING_LEVELS.filter((level) => level === "off" || allowed.has(level));
}

export function resolveThinkingLevel(level: ThinkingLevel, levels: readonly ThinkingLevel[]): ThinkingLevel {
  if (levels.includes(level)) return level;
  if (level === "max" && levels.includes("xhigh")) return "xhigh";
  if (level === "xhigh" && levels.includes("max")) return "max";
  return level;
}

/**
 * Display-only clamp for a level the active model may no longer support.
 *
 * A session keeps the level it was started with, so after a model catalog change
 * (or an app update that narrows a model's reasoning tiers) that level can fall
 * outside `levels`. Returning it unchanged used to make the effort slider's index
 * lookup miss and silently render the first option — "off" — which reads like the
 * session's reasoning was disabled. Clamp to the nearest supported tier instead
 * (ties prefer the stronger tier) so the label stays truthful.
 *
 * Never writes anything: only an explicit user pick changes the persisted level.
 */
export function clampThinkingLevel(
  level: ThinkingLevel,
  levels: readonly ThinkingLevel[]
): ThinkingLevel {
  if (levels.length === 0) return level;
  if (levels.includes(level)) return level;
  const aliased = resolveThinkingLevel(level, levels);
  if (levels.includes(aliased)) return aliased;
  const order = THINKING_LEVELS as readonly ThinkingLevel[];
  const wanted = order.indexOf(level);
  if (wanted < 0) return levels[0];
  const supported = order.filter((candidate) => levels.includes(candidate));
  if (supported.length === 0) return levels[0];
  let best = supported[0];
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of supported) {
    const distance = Math.abs(order.indexOf(candidate) - wanted);
    // `supported` is in ascending order, so `<=` lets a tie prefer the stronger tier.
    if (distance <= bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}
