import type { ReasoningLevelOption, ResolvedModel, ThinkingLevel } from "../types/ipc.ts";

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
