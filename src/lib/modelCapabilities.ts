import type { ApiProtocol, ReasoningLevelOption } from "../types/ipc.ts";
import { modelIdWithoutProvider } from "./modelPricing.ts";
import profiles from "./modelCapabilities.json" with { type: "json" };
import families from "./modelFamilies.json" with { type: "json" };

const catalog = new Map(profiles.flatMap((p) => p.ids.map((id) => [id, p] as const)));
const excluded = new RegExp(families.exclude);
const vision = new RegExp(families.image.join("|"));
const reasoningRules = families.reasoning.map(({ pattern, levels }) => ({ pattern: new RegExp(pattern), levels }));

function toLevelOptions(levels: readonly string[]): ReasoningLevelOption[] {
  return levels.map((level) => ({ level, apiValue: level }));
}

// 仅用于新增和主动匹配。已保存的模型及服务商显式声明的能力不由预设改写。
export function inferModelCapabilities(modelId: string) {
  const name = modelId.slice(modelId.lastIndexOf("/") + 1).trim().toLowerCase();
  const id = modelIdWithoutProvider(name);
  const exact = catalog.get(name) ?? catalog.get(id);
  const skip = !exact && (excluded.test(id) || excluded.test(name));
  const image = exact?.image ?? (!skip && vision.test(id));
  const levels = exact?.levels ?? (skip ? [] : reasoningRules.find(({ pattern }) => pattern.test(id))?.levels);
  return {
    matched: image || levels !== undefined,
    input: image ? ["text", "image"] : ["text"],
    reasoning: Boolean(levels?.length),
    reasoningLevels: toLevelOptions(levels ?? []),
  };
}

export function defaultReasoningLevelsForModel(modelId: string, protocol?: ApiProtocol): ReasoningLevelOption[] {
  const inferred = inferModelCapabilities(modelId);
  if (inferred.reasoning) return inferred.reasoningLevels;
  return toLevelOptions(protocol === "anthropic-messages" ? ["low", "medium", "high", "max"] : ["low", "medium", "high"]);
}
