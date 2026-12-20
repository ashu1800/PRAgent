import type { ModelCost } from "@/types/ipc";

export interface BuiltinModelRate {
  id: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Curated USD pricing per 1M tokens sourced from BerriAI/litellm
 * (`model_prices_and_context_window.json`) plus official provider pricing pages.
 * Mirrors `src-tauri/src/config/pricing.rs` so historical sessions without active catalog entries still compute USD costs.
 */
const BUILTIN_PRICES: readonly BuiltinModelRate[] = [
  // OpenAI GPT & Reasoning
  { id: "gpt-4o", input: 2.5, output: 10.0, cacheRead: 1.25, cacheWrite: 0 },
  { id: "gpt-4o-mini", input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 },
  { id: "gpt-4.1", input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 0 },
  { id: "gpt-4.1-mini", input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0 },
  { id: "gpt-4.1-nano", input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
  { id: "gpt-4.5", input: 75.0, output: 150.0, cacheRead: 37.5, cacheWrite: 0 },
  { id: "gpt-5", input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 0 },
  { id: "gpt-5-mini", input: 0.25, output: 2.0, cacheRead: 0.025, cacheWrite: 0 },
  { id: "gpt-5-nano", input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0 },
  { id: "gpt-5-codex", input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 0 },
  { id: "gpt-5.1", input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 0 },
  { id: "gpt-5.1-codex", input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 0 },
  { id: "gpt-5.1-codex-mini", input: 0.25, output: 2.0, cacheRead: 0.025, cacheWrite: 0 },
  { id: "gpt-5.1-codex-max", input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 0 },
  { id: "gpt-5.2", input: 1.75, output: 14.0, cacheRead: 0.175, cacheWrite: 0 },
  { id: "gpt-5.2-codex", input: 1.75, output: 14.0, cacheRead: 0.175, cacheWrite: 0 },
  { id: "gpt-5.2-pro", input: 21.0, output: 168.0, cacheRead: 0, cacheWrite: 0 },
  { id: "gpt-5.3", input: 1.75, output: 14.0, cacheRead: 0.175, cacheWrite: 0 },
  { id: "gpt-5.3-codex", input: 1.75, output: 14.0, cacheRead: 0.175, cacheWrite: 0 },
  { id: "gpt-5.3-chat", input: 1.75, output: 14.0, cacheRead: 0.175, cacheWrite: 0 },
  { id: "gpt-5.4", input: 2.5, output: 15.0, cacheRead: 0.25, cacheWrite: 0 },
  { id: "gpt-5.4-mini", input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0 },
  { id: "gpt-5.4-nano", input: 0.2, output: 1.25, cacheRead: 0.02, cacheWrite: 0 },
  { id: "gpt-5.4-pro", input: 30.0, output: 180.0, cacheRead: 0, cacheWrite: 0 },
  { id: "gpt-6.2-sol", input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 0 },
  { id: "gpt-6.2-astra", input: 8.0, output: 40.0, cacheRead: 0.4, cacheWrite: 0 },
  { id: "gpt-6.3-astra", input: 8.0, output: 40.0, cacheRead: 0.4, cacheWrite: 0 },
  { id: "codex-mini", input: 1.5, output: 6.0, cacheRead: 0.375, cacheWrite: 0 },
  { id: "o1", input: 15.0, output: 60.0, cacheRead: 7.5, cacheWrite: 0 },
  { id: "o1-pro", input: 150.0, output: 600.0, cacheRead: 0, cacheWrite: 0 },
  { id: "o3", input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 0 },
  { id: "o3-mini", input: 1.1, output: 4.4, cacheRead: 0.55, cacheWrite: 0 },
  { id: "o3-pro", input: 20.0, output: 80.0, cacheRead: 0, cacheWrite: 0 },
  { id: "o4-mini", input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0 },

  // Anthropic Claude
  { id: "claude-3-5-sonnet", input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  { id: "claude-3-5-haiku", input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite: 1.0 },
  { id: "claude-3-7-sonnet", input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  { id: "claude-3-opus", input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  { id: "claude-sonnet-4", input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  { id: "claude-opus-4", input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  { id: "claude-opus-4-1", input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  { id: "claude-haiku-4-5", input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 },
  { id: "claude-sonnet-4-5", input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  { id: "claude-sonnet-4-6", input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  { id: "claude-opus-4-5", input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  { id: "claude-opus-4-6", input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  { id: "claude-opus-4-7", input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  { id: "claude-opus-4-8", input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },

  // Google Gemini
  { id: "gemini-2.0-flash", input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
  { id: "gemini-2.5-pro", input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 0 },
  { id: "gemini-2.5-flash", input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
  { id: "gemini-2.5-flash-lite", input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0 },
  { id: "gemini-3-pro", input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 0 },
  { id: "gemini-3-flash", input: 0.5, output: 3.0, cacheRead: 0.05, cacheWrite: 0 },
  { id: "gemini-3.1-pro", input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 0 },
  { id: "gemini-3.1-flash-lite", input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0 },
  { id: "gemini-3.5-pro", input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 0 },
  { id: "gemini-3.5-flash", input: 1.5, output: 9.0, cacheRead: 0.15, cacheWrite: 0 },
  { id: "gemini-3.5-flash-lite", input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
  { id: "gemini-3.6-flash", input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 },
  { id: "gemini-3.7-flash", input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 },
  { id: "gemini-3.8-flash", input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 },
  // Gemini 4 family (official Gemini API standard-tier USD / 1M tokens).
  { id: "gemini-4-carbon", input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 0 },
  { id: "gemini-4-neon", input: 3.0, output: 15.0, cacheRead: 0.15, cacheWrite: 0 },
  { id: "gemini-4-hydrogen", input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
  // Argon is deprecated after 2026-12-15 and currently routes at Carbon rates.
  { id: "gemini-4-argon", input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 0 },
  // Live models bill mixed modalities; these are the published text-token
  // equivalents (Live Translate's audio rate converts to $3.50 / $21.00).
  { id: "gemini-4-live", input: 0.75, output: 4.5, cacheRead: 0, cacheWrite: 0 },
  { id: "gemini-4-live-translate", input: 3.5, output: 21.0, cacheRead: 0, cacheWrite: 0 },

  // DeepSeek
  { id: "deepseek-chat", input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
  { id: "deepseek-reasoner", input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
  { id: "deepseek-coder", input: 0.14, output: 0.28, cacheRead: 0.014, cacheWrite: 0 },
  { id: "deepseek-v3", input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 },
  { id: "deepseek-v3.1", input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
  { id: "deepseek-v3.2", input: 0.28, output: 0.4, cacheRead: 0.028, cacheWrite: 0 },
  { id: "deepseek-r1", input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0 },
  { id: "deepseek-flash", input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
  { id: "deepseek-v4", input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 },
  { id: "deepseek-v4-flash", input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
  { id: "deepseek-v4-pro", input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 },
  // v4.1 Flash keeps the cheap Flash tier; only the version changes.
  { id: "deepseek-v4.1-flash", input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
  { id: "deepseek-v4.1-fast", input: 0.6, output: 2.4, cacheRead: 0.014, cacheWrite: 0 },

  // Zhipu GLM
  { id: "glm-4-plus", input: 0.7, output: 0.7, cacheRead: 0, cacheWrite: 0 },
  { id: "glm-4-air", input: 0.14, output: 0.14, cacheRead: 0, cacheWrite: 0 },
  { id: "glm-4-flash", input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0 },
  { id: "glm-4.5", input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  { id: "glm-4.5-air", input: 0.2, output: 1.1, cacheRead: 0, cacheWrite: 0 },
  { id: "glm-4.5-airx", input: 1.1, output: 4.5, cacheRead: 0, cacheWrite: 0 },
  { id: "glm-4.5-flash", input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0 },
  { id: "glm-4.5-x", input: 2.2, output: 8.9, cacheRead: 0, cacheWrite: 0 },
  { id: "glm-4.6", input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  { id: "glm-4.6-flash", input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0 },
  { id: "glm-4.7", input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  { id: "glm-4.7-flash", input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0 },
  { id: "glm-5", input: 1.0, output: 3.2, cacheRead: 0.2, cacheWrite: 0 },
  { id: "glm-5-code", input: 1.2, output: 5.0, cacheRead: 0.3, cacheWrite: 0 },
  { id: "glm-5.1", input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
  { id: "glm-5.2", input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
  { id: "glm-5.3", input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
  { id: "glm-5.3-flash", input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
  { id: "glm-5.4", input: 1.2, output: 4.2, cacheRead: 0.3, cacheWrite: 0 },
  { id: "glm-5v-turbo", input: 1.2, output: 4.0, cacheRead: 0.24, cacheWrite: 0 },

  // Qwen
  { id: "qwen-turbo", input: 0.05, output: 0.2, cacheRead: 0, cacheWrite: 0 },
  { id: "qwen-plus", input: 0.4, output: 1.2, cacheRead: 0, cacheWrite: 0 },
  { id: "qwen-max", input: 1.6, output: 6.4, cacheRead: 0, cacheWrite: 0 },
  { id: "qwen-coder", input: 0.3, output: 1.5, cacheRead: 0, cacheWrite: 0 },
  { id: "qwen3-flash", input: 0.05, output: 0.2, cacheRead: 0.01, cacheWrite: 0 },
  { id: "qwen3-plus", input: 0.4, output: 1.2, cacheRead: 0.08, cacheWrite: 0 },
  { id: "qwen3-max", input: 1.6, output: 6.4, cacheRead: 0.32, cacheWrite: 0 },
  { id: "qwen3-coder-plus", input: 1.0, output: 5.0, cacheRead: 0.2, cacheWrite: 0 },
  { id: "qwen3-coder-flash", input: 0.3, output: 1.5, cacheRead: 0.06, cacheWrite: 0 },
  { id: "qwen3-coder-480b-a35b", input: 0.45, output: 1.8, cacheRead: 0, cacheWrite: 0 },
  { id: "qwen3-235b-a22b", input: 0.22, output: 0.88, cacheRead: 0, cacheWrite: 0 },
  { id: "qwen3-32b", input: 0.15, output: 0.6, cacheRead: 0, cacheWrite: 0 },
  { id: "qwen3.5-flash", input: 0.05, output: 0.2, cacheRead: 0.01, cacheWrite: 0 },
  { id: "qwen3.5-plus", input: 0.4, output: 1.2, cacheRead: 0.08, cacheWrite: 0 },
  { id: "qwen3.5-max", input: 1.6, output: 6.4, cacheRead: 0.32, cacheWrite: 0 },
  { id: "qwen3.6-plus", input: 0.4, output: 1.2, cacheRead: 0.08, cacheWrite: 0 },
  { id: "qwen3.7-max", input: 2.5, output: 7.5, cacheRead: 0.5, cacheWrite: 3.125 },
  { id: "qwen3.8-max", input: 2.0, output: 6.0, cacheRead: 0.25, cacheWrite: 0 },
  { id: "qwen3.8-flash", input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0.2 },
  { id: "qwen4-max", input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 1.875 },

  // Moonshot / Kimi
  { id: "moonshot-v1-8k", input: 0.2, output: 2.0, cacheRead: 0, cacheWrite: 0 },
  { id: "moonshot-v1-32k", input: 1.0, output: 3.0, cacheRead: 0, cacheWrite: 0 },
  { id: "moonshot-v1-128k", input: 2.0, output: 5.0, cacheRead: 0, cacheWrite: 0 },
  { id: "kimi-k2", input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },
  { id: "kimi-for-coding", input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },
  { id: "kimi-k2.5", input: 0.6, output: 3.0, cacheRead: 0.1, cacheWrite: 0 },
  { id: "kimi-k2.6", input: 0.95, output: 4.0, cacheRead: 0.16, cacheWrite: 0 },
  { id: "kimi-k2.7-code", input: 0.95, output: 4.0, cacheRead: 0.19, cacheWrite: 0 },
  { id: "kimi-k3", input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.0 },
  { id: "kimi-k3.1-pro", input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite: 2.0 },

  // MiniMax
  { id: "minimax-text-01", input: 0.2, output: 1.1, cacheRead: 0, cacheWrite: 0 },
  { id: "minimax-m2", input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375 },
  { id: "minimax-m2.1", input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375 },
  { id: "minimax-m2.5", input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.375 },
  { id: "minimax-m2.5-lightning", input: 0.3, output: 2.4, cacheRead: 0.03, cacheWrite: 0.375 },
  { id: "minimax-m3", input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0 },
  { id: "minimax-m3.1-flash", input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
  { id: "minimax-m4", input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0 },

  // xAI Grok & Mistral
  { id: "grok-3", input: 3.0, output: 15.0, cacheRead: 0.75, cacheWrite: 0 },
  { id: "grok-4", input: 3.0, output: 15.0, cacheRead: 0.75, cacheWrite: 0 },
  { id: "grok-4.20", input: 1.25, output: 2.5, cacheRead: 0.2, cacheWrite: 0 },
  { id: "grok-4.3", input: 1.25, output: 2.5, cacheRead: 0.2, cacheWrite: 0 },
  { id: "grok-4.5", input: 2.0, output: 6.0, cacheRead: 0.3, cacheWrite: 0 },
  { id: "grok-4.6", input: 2.0, output: 6.0, cacheRead: 0.5, cacheWrite: 0 },
  { id: "grok-4.7", input: 2.0, output: 6.0, cacheRead: 0.5, cacheWrite: 0 },
  { id: "mistral-large", input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0 },
  { id: "mistral-large-3", input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0 },
  { id: "mistral-large-4", input: 0.7, output: 2.1, cacheRead: 0.07, cacheWrite: 0 },
  { id: "codestral", input: 0.3, output: 0.9, cacheRead: 0.03, cacheWrite: 0 },
];

export function modelIdWithoutProvider(raw: string): string {
  let s = raw.trim().toLowerCase();
  const slashIdx = s.lastIndexOf("/");
  if (slashIdx >= 0) s = s.slice(slashIdx + 1);
  // Strip leading channel tags such as `[vip]claude-sonnet-4-6`.
  s = s.replace(/^\[[^\]]+\]\s*/, "");
  // Strip trailing variant/context qualifiers (`:thinking`, `@20250929`, `[1m]`, `(1m)`).
  s = s.replace(/[:@\[(\s].*$/, "");

  for (const region of ["us.", "eu.", "global.", "apac.", "jp.", "au."]) {
    if (s.startsWith(region)) {
      s = s.slice(region.length);
      break;
    }
  }
  for (const prefix of [
    "anthropic.",
    "qwen.",
    "minimax.",
    "deepseek.",
    "google.",
    "openai.",
    "zhipu.",
    "moonshot.",
    "xai.",
    "mistralai.",
  ]) {
    if (s.startsWith(prefix)) {
      s = s.slice(prefix.length);
      break;
    }
  }
  return s;
}

function normalizeModelKey(raw: string): string {
  let s = modelIdWithoutProvider(raw);
  for (const suffix of ["-latest", "-preview", "-exp"]) {
    if (s.length > suffix.length && s.endsWith(suffix)) {
      s = s.slice(0, -suffix.length);
    }
  }
  if (s.startsWith("claude-")) {
    s = s.replace(/\./g, "-");
    // Normalize tier-after-version relay names (`claude-4-5-sonnet` -> `claude-sonnet-4-5`).
    const tierFirst = s.match(/^claude-(\d+(?:-\d+)?)-(sonnet|opus|haiku)(.*)$/);
    if (tierFirst) {
      s = `claude-${tierFirst[2]}-${tierFirst[1]}${tierFirst[3]}`;
    }
  }
  return s;
}

export function hasPositiveModelCost(cost?: ModelCost | null): cost is ModelCost {
  if (!cost) return false;
  return (
    (Number.isFinite(cost.input) && cost.input > 0) ||
    (Number.isFinite(cost.output) && cost.output > 0) ||
    (Number.isFinite(cost.cacheRead) && cost.cacheRead > 0) ||
    (Number.isFinite(cost.cacheWrite) && cost.cacheWrite > 0)
  );
}

function isBoundaryPrefixMatch(candidate: string, canonical: string): boolean {
  if (candidate === canonical) return true;
  if (!candidate.startsWith(canonical)) return false;
  const next = candidate[canonical.length];
  return next === "-" || next === "." || next === "_";
}

function toModelCost(rate: BuiltinModelRate): ModelCost {
  return {
    input: rate.input,
    output: rate.output,
    cacheRead: rate.cacheRead,
    cacheWrite: rate.cacheWrite,
  };
}

/**
 * Drops dotted version segments (`deepseek-v4.1-flash` -> `deepseek-v4-flash`) so a
 * newer minor release can still borrow its family's row before that row exists.
 */
function collapseVersionDots(id: string): string {
  return id.replace(/\.\d+(?=[-._]|$)/g, "");
}

function longestPrefixRate(candidate: string): BuiltinModelRate | null {
  let best: BuiltinModelRate | null = null;
  for (const entry of BUILTIN_PRICES) {
    if (isBoundaryPrefixMatch(candidate, entry.id)) {
      if (!best || entry.id.length > best.id.length) {
        best = entry;
      }
    }
  }
  return best;
}

// The built-in table is static, so a resolved id keeps the same rate for the
// whole session; the cache matters because this runs per assistant entry.
const MODEL_COST_CACHE = new Map<string, ModelCost | null>();

export function lookupBuiltinModelCost(modelId: string): ModelCost | null {
  const cached = MODEL_COST_CACHE.get(modelId);
  if (cached !== undefined) return cached;
  const resolved = computeBuiltinModelCost(modelId);
  MODEL_COST_CACHE.set(modelId, resolved);
  return resolved;
}

function computeBuiltinModelCost(modelId: string): ModelCost | null {
  const norm = normalizeModelKey(modelId);
  if (!norm) return null;

  const exact = BUILTIN_PRICES.find((p) => p.id === norm);
  if (exact) return toModelCost(exact);

  // An unpublished version bump such as `deepseek-v4.2-flash` keeps its family tier
  // instead of inheriting a shorter, pricier id (`deepseek-v4`) or no cost at all.
  const collapsed = collapseVersionDots(norm);
  if (collapsed !== norm) {
    const collapsedExact = BUILTIN_PRICES.find((p) => p.id === collapsed);
    if (collapsedExact) return toModelCost(collapsedExact);
  }

  const best = longestPrefixRate(norm) ?? (collapsed !== norm ? longestPrefixRate(collapsed) : null);
  return best ? toModelCost(best) : null;
}

export function calculateTokenCostUsd(
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number },
  cost: ModelCost
): number {
  const raw =
    usage.input * (cost.input || 0) +
    usage.output * (cost.output || 0) +
    usage.cacheRead * (cost.cacheRead || 0) +
    usage.cacheWrite * (cost.cacheWrite || 0);
  return Number.isFinite(raw) && raw > 0 ? raw / 1_000_000 : 0;
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}
