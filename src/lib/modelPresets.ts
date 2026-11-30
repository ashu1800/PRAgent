import type { ModelPreset, ResolvedModel, ThinkingLevel } from "../types/ipc.ts";

export const MODEL_PRESET_SLOTS = ["fast", "deep", "review"] as const;

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

export function modelThinkingLevels(model?: ResolvedModel | null): ThinkingLevel[] {
  if (!model?.reasoning) return ["off"];
  if (!model.reasoningLevels?.length) return [...THINKING_LEVELS];
  const allowed = new Set(model.reasoningLevels.map(({ level }) => level.toLowerCase()));
  return THINKING_LEVELS.filter((level) =>
    level === "off" || allowed.has(level) || (level === "xhigh" && allowed.has("max")));
}

export function normalizeThinkingLevel(level: ThinkingLevel): ThinkingLevel {
  return level === "max" ? "xhigh" : level;
}

export function getPresetModel(models: ResolvedModel[], preset: ModelPreset) {
  return models.find(({ provider, id }) => provider === preset.provider && id === preset.modelId);
}

export function isPresetAvailable(models: ResolvedModel[], preset: ModelPreset) {
  const model = getPresetModel(models, preset);
  return Boolean(model && modelThinkingLevels(model).includes(normalizeThinkingLevel(preset.thinkingLevel)));
}
