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

export function normalizeProviderModel(model: ModelDefinition): ModelDefinition {
  const id = model.id.trim();
  return {
    ...model,
    id,
    name: model.name?.trim() || id,
    contextWindow: model.contextWindow ?? defaultGptContextWindow(id),
  };
}

export function validProviderBaseUrl(value: string) {
  try {
    const url = new URL(value.trim());
    return /^https?:\/\//i.test(value.trim()) && !url.username && !url.password && !/[?#]/.test(value);
  } catch {
    return false;
  }
}
