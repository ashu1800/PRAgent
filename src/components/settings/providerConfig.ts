import type { ApiProtocol } from "@/types/ipc";

export const DEFAULT_PROVIDER_PROTOCOL: ApiProtocol = "openai-completions";

export const PROTOCOL_OPTIONS: { value: ApiProtocol; label: string }[] = [
  { value: "openai-completions", label: "OpenAI Chat Completions" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "anthropic-messages", label: "Anthropic Messages" },
  { value: "google-generative-ai", label: "Google Gemini" },
];

export function validProviderBaseUrl(value: string) {
  try {
    const url = new URL(value.trim());
    return /^https?:\/\//i.test(value.trim()) && !url.username && !url.password && !/[?#]/.test(value);
  } catch {
    return false;
  }
}
