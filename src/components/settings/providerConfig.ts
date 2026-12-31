import type { ApiKeyConfig, ApiProtocol, ModelDefinition, ResolvedProvider } from "@/types/ipc";
import { modelIdWithoutProvider } from "../../lib/modelPricing.ts";

export const DEFAULT_PROVIDER_PROTOCOL: ApiProtocol = "openai-completions";

export const PROTOCOL_OPTIONS: { value: ApiProtocol; label: string }[] = [
  { value: "openai-completions", label: "OpenAI Chat Completions" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "anthropic-messages", label: "Anthropic Messages" },
  { value: "google-generative-ai", label: "Google Gemini" },
];

export function modelKeyProfile(profiles: ApiKeyConfig[], id?: string) {
  return profiles.find((key) => key.id === id) ?? profiles.find((key) => key.id === "default") ?? profiles[0];
}

export function generateProviderId(
  providers: Record<string, unknown>,
  timestamp: number,
): string {
  const base = `custom-${timestamp}`;
  let candidate = base;
  let suffix = 1;
  while (Object.prototype.hasOwnProperty.call(providers, candidate)) {
    candidate = `${base}-${suffix++}`;
  }
  return candidate;
}

export function getProviderDisplayName(
  provider: Pick<ResolvedProvider, "id" | "name" | "baseUrl">,
  configuredName?: string,
): string {
  const name = configuredName?.trim() || provider.name.trim();
  if (name && (configuredName?.trim() || name !== provider.id)) return name;
  try {
    return new URL(provider.baseUrl).hostname || provider.id;
  } catch {
    return provider.id;
  }
}

export function defaultGptContextWindow(modelId: string): number | undefined {
  return /^(?:openai-)?gpt-/.test(modelIdWithoutProvider(modelId)) ? 272_000 : undefined;
}

// 输入中的 K/M 文本跟随模型行移动，保存前才需要保证两个字段都是数值。
export type ModelDraft = Omit<ModelDefinition, "contextWindow" | "maxTokens"> & {
  contextWindow?: number | string;
  maxTokens?: number | string;
};

export function parseTokenCountK(value: number | string | undefined): number | undefined {
  if (value === undefined) return undefined;
  let count = value;
  if (typeof count === "string") {
    const match = /^(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d+))?([KM])?$/i.exec(count.trim());
    if (!match) return undefined;
    const [, whole, fraction = "", suffix] = match;
    const places = suffix?.toUpperCase() === "M" ? 6 : suffix ? 3 : 0;
    // 按十进制移位，避免浮点取整把不足一个 token 或越界的输入变成有效值。
    const decimals = fraction.replace(/0+$/, "");
    if (decimals.length > places || (fraction && !suffix)) return undefined;
    count = Number(whole.replace(/,/g, "") + decimals.padEnd(places, "0"));
  }
  return Number.isInteger(count) && count > 0 && count <= 0xffff_ffff ? count : undefined;
}

export function modelCatalogIssues(models: ModelDraft[]) {
  const counts = new Map<string, number>();
  for (const model of models) {
    const id = model.id.trim();
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return models.map((model) => {
    const id = model.id.trim();
    const missingId = !id;
    const duplicateId = !missingId && (counts.get(id) ?? 0) > 1;
    const contextWindow = model.contextWindow !== undefined && parseTokenCountK(model.contextWindow) === undefined;
    const maxTokens = model.maxTokens !== undefined && parseTokenCountK(model.maxTokens) === undefined;
    return missingId || duplicateId || contextWindow || maxTokens
      ? { missingId, duplicateId, contextWindow, maxTokens } : null;
  });
}

export function normalizeProviderModel(model: ModelDraft): ModelDefinition {
  const id = model.id.trim();
  return {
    ...model,
    id,
    name: model.name?.trim() || id,
    contextWindow: parseTokenCountK(model.contextWindow) ?? defaultGptContextWindow(id),
    maxTokens: parseTokenCountK(model.maxTokens),
  };
}
