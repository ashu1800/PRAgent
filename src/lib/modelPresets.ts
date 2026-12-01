import type { ModelPreset, ResolvedModel, ThinkingLevel } from "../types/ipc.ts";

export const MODEL_PRESET_SLOTS = ["fast", "deep", "review"] as const;

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function modelThinkingLevels(model?: ResolvedModel | null): ThinkingLevel[] {
  if (!model?.reasoning) return ["off"];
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

export function getPresetModel(models: ResolvedModel[], preset: ModelPreset) {
  return models.find(({ provider, id }) => provider === preset.provider && id === preset.modelId);
}

export function isPresetAvailable(models: ResolvedModel[], preset: ModelPreset) {
  const model = getPresetModel(models, preset);
  if (!model) return false;
  const levels = modelThinkingLevels(model);
  return levels.includes(resolveThinkingLevel(preset.thinkingLevel, levels));
}
