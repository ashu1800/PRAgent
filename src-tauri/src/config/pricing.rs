use crate::config::models::ModelCost;

#[derive(Debug, Clone, Copy)]
struct BuiltinModelPrice {
    id: &'static str,
    input: f64,
    output: f64,
    cache_read: f64,
    cache_write: f64,
}

/// Curated USD pricing per 1M tokens sourced from BerriAI/litellm
/// (`model_prices_and_context_window.json`) plus official provider pricing pages.
const BUILTIN_PRICES: &[BuiltinModelPrice] = &[
    // OpenAI GPT & Reasoning
    BuiltinModelPrice {
        id: "gpt-4o",
        input: 2.5,
        output: 10.0,
        cache_read: 1.25,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-4o-mini",
        input: 0.15,
        output: 0.6,
        cache_read: 0.075,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-4.1",
        input: 2.0,
        output: 8.0,
        cache_read: 0.5,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-4.1-mini",
        input: 0.4,
        output: 1.6,
        cache_read: 0.1,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-4.1-nano",
        input: 0.1,
        output: 0.4,
        cache_read: 0.025,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-4.5",
        input: 75.0,
        output: 150.0,
        cache_read: 37.5,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5",
        input: 1.25,
        output: 10.0,
        cache_read: 0.125,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5-mini",
        input: 0.25,
        output: 2.0,
        cache_read: 0.025,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5-nano",
        input: 0.05,
        output: 0.4,
        cache_read: 0.005,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5-codex",
        input: 1.25,
        output: 10.0,
        cache_read: 0.125,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5.1",
        input: 1.25,
        output: 10.0,
        cache_read: 0.125,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5.1-codex",
        input: 1.25,
        output: 10.0,
        cache_read: 0.125,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5.1-codex-mini",
        input: 0.25,
        output: 2.0,
        cache_read: 0.025,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5.1-codex-max",
        input: 1.25,
        output: 10.0,
        cache_read: 0.125,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5.2",
        input: 1.75,
        output: 14.0,
        cache_read: 0.175,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5.2-codex",
        input: 1.75,
        output: 14.0,
        cache_read: 0.175,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5.2-pro",
        input: 21.0,
        output: 168.0,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5.3",
        input: 1.75,
        output: 14.0,
        cache_read: 0.175,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5.3-codex",
        input: 1.75,
        output: 14.0,
        cache_read: 0.175,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5.3-chat",
        input: 1.75,
        output: 14.0,
        cache_read: 0.175,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5.4",
        input: 2.5,
        output: 15.0,
        cache_read: 0.25,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5.4-mini",
        input: 0.75,
        output: 4.5,
        cache_read: 0.075,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5.4-nano",
        input: 0.2,
        output: 1.25,
        cache_read: 0.02,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-5.4-pro",
        input: 30.0,
        output: 180.0,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-6.2-sol",
        input: 2.0,
        output: 10.0,
        cache_read: 0.1,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-6.2-astra",
        input: 8.0,
        output: 40.0,
        cache_read: 0.4,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gpt-6.3-astra",
        input: 8.0,
        output: 40.0,
        cache_read: 0.4,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "codex-mini",
        input: 1.5,
        output: 6.0,
        cache_read: 0.375,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "o1",
        input: 15.0,
        output: 60.0,
        cache_read: 7.5,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "o1-pro",
        input: 150.0,
        output: 600.0,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "o3",
        input: 2.0,
        output: 8.0,
        cache_read: 0.5,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "o3-mini",
        input: 1.1,
        output: 4.4,
        cache_read: 0.55,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "o3-pro",
        input: 20.0,
        output: 80.0,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "o4-mini",
        input: 1.1,
        output: 4.4,
        cache_read: 0.275,
        cache_write: 0.0,
    },
    // Anthropic Claude
    BuiltinModelPrice {
        id: "claude-3-5-sonnet",
        input: 3.0,
        output: 15.0,
        cache_read: 0.3,
        cache_write: 3.75,
    },
    BuiltinModelPrice {
        id: "claude-3-5-haiku",
        input: 0.8,
        output: 4.0,
        cache_read: 0.08,
        cache_write: 1.0,
    },
    BuiltinModelPrice {
        id: "claude-3-7-sonnet",
        input: 3.0,
        output: 15.0,
        cache_read: 0.3,
        cache_write: 3.75,
    },
    BuiltinModelPrice {
        id: "claude-3-opus",
        input: 15.0,
        output: 75.0,
        cache_read: 1.5,
        cache_write: 18.75,
    },
    BuiltinModelPrice {
        id: "claude-sonnet-4",
        input: 3.0,
        output: 15.0,
        cache_read: 0.3,
        cache_write: 3.75,
    },
    BuiltinModelPrice {
        id: "claude-opus-4",
        input: 15.0,
        output: 75.0,
        cache_read: 1.5,
        cache_write: 18.75,
    },
    BuiltinModelPrice {
        id: "claude-opus-4-1",
        input: 15.0,
        output: 75.0,
        cache_read: 1.5,
        cache_write: 18.75,
    },
    BuiltinModelPrice {
        id: "claude-haiku-4-5",
        input: 1.0,
        output: 5.0,
        cache_read: 0.1,
        cache_write: 1.25,
    },
    BuiltinModelPrice {
        id: "claude-sonnet-4-5",
        input: 3.0,
        output: 15.0,
        cache_read: 0.3,
        cache_write: 3.75,
    },
    BuiltinModelPrice {
        id: "claude-sonnet-4-6",
        input: 3.0,
        output: 15.0,
        cache_read: 0.3,
        cache_write: 3.75,
    },
    BuiltinModelPrice {
        id: "claude-opus-4-5",
        input: 5.0,
        output: 25.0,
        cache_read: 0.5,
        cache_write: 6.25,
    },
    BuiltinModelPrice {
        id: "claude-opus-4-6",
        input: 5.0,
        output: 25.0,
        cache_read: 0.5,
        cache_write: 6.25,
    },
    BuiltinModelPrice {
        id: "claude-opus-4-7",
        input: 5.0,
        output: 25.0,
        cache_read: 0.5,
        cache_write: 6.25,
    },
    BuiltinModelPrice {
        id: "claude-opus-4-8",
        input: 5.0,
        output: 25.0,
        cache_read: 0.5,
        cache_write: 6.25,
    },
    // Google Gemini
    BuiltinModelPrice {
        id: "gemini-2.0-flash",
        input: 0.1,
        output: 0.4,
        cache_read: 0.025,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gemini-2.5-pro",
        input: 1.25,
        output: 10.0,
        cache_read: 0.125,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gemini-2.5-flash",
        input: 0.3,
        output: 2.5,
        cache_read: 0.03,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gemini-2.5-flash-lite",
        input: 0.1,
        output: 0.4,
        cache_read: 0.01,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gemini-3-pro",
        input: 2.0,
        output: 12.0,
        cache_read: 0.2,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gemini-3-flash",
        input: 0.5,
        output: 3.0,
        cache_read: 0.05,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gemini-3.1-pro",
        input: 2.0,
        output: 12.0,
        cache_read: 0.2,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gemini-3.1-flash-lite",
        input: 0.25,
        output: 1.5,
        cache_read: 0.025,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gemini-3.5-pro",
        input: 2.0,
        output: 12.0,
        cache_read: 0.2,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gemini-3.5-flash",
        input: 1.5,
        output: 9.0,
        cache_read: 0.15,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gemini-3.5-flash-lite",
        input: 0.3,
        output: 2.5,
        cache_read: 0.03,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gemini-3.6-flash",
        input: 0.75,
        output: 3.75,
        cache_read: 0.075,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gemini-3.7-flash",
        input: 0.75,
        output: 3.75,
        cache_read: 0.075,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gemini-3.8-flash",
        input: 0.75,
        output: 3.75,
        cache_read: 0.075,
        cache_write: 0.0,
    },
    // Gemini 4 family (official Gemini API standard-tier USD / 1M tokens).
    BuiltinModelPrice {
        id: "gemini-4-carbon",
        input: 4.0,
        output: 20.0,
        cache_read: 0.2,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gemini-4-neon",
        input: 3.0,
        output: 15.0,
        cache_read: 0.15,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gemini-4-hydrogen",
        input: 1.5,
        output: 7.5,
        cache_read: 0.075,
        cache_write: 0.0,
    },
    // Argon is deprecated after 2026-12-15 and currently routes at Carbon rates.
    BuiltinModelPrice {
        id: "gemini-4-argon",
        input: 4.0,
        output: 20.0,
        cache_read: 0.2,
        cache_write: 0.0,
    },
    // Live models bill mixed modalities; these are the published text-token
    // equivalents (Live Translate's audio rate converts to $3.50 / $21.00).
    BuiltinModelPrice {
        id: "gemini-4-live",
        input: 0.75,
        output: 4.5,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "gemini-4-live-translate",
        input: 3.5,
        output: 21.0,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    // DeepSeek
    BuiltinModelPrice {
        id: "deepseek-chat",
        input: 0.28,
        output: 0.42,
        cache_read: 0.028,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "deepseek-reasoner",
        input: 0.28,
        output: 0.42,
        cache_read: 0.028,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "deepseek-coder",
        input: 0.14,
        output: 0.28,
        cache_read: 0.014,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "deepseek-v3",
        input: 0.27,
        output: 1.1,
        cache_read: 0.07,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "deepseek-v3.1",
        input: 0.28,
        output: 0.42,
        cache_read: 0.028,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "deepseek-v3.2",
        input: 0.28,
        output: 0.4,
        cache_read: 0.028,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "deepseek-r1",
        input: 0.55,
        output: 2.19,
        cache_read: 0.14,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "deepseek-flash",
        input: 0.3,
        output: 1.2,
        cache_read: 0.006,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "deepseek-v4",
        input: 1.32,
        output: 3.96,
        cache_read: 0.044,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "deepseek-v4-flash",
        input: 0.3,
        output: 1.2,
        cache_read: 0.006,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "deepseek-v4-pro",
        input: 1.32,
        output: 3.96,
        cache_read: 0.044,
        cache_write: 0.0,
    },
    // v4.1 Flash keeps the cheap Flash tier; only the version changes.
    BuiltinModelPrice {
        id: "deepseek-v4.1-flash",
        input: 0.3,
        output: 1.2,
        cache_read: 0.006,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "deepseek-v4.1-fast",
        input: 0.6,
        output: 2.4,
        cache_read: 0.014,
        cache_write: 0.0,
    },
    // Zhipu GLM
    BuiltinModelPrice {
        id: "glm-4-plus",
        input: 0.7,
        output: 0.7,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-4-air",
        input: 0.14,
        output: 0.14,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-4-flash",
        input: 0.01,
        output: 0.01,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-4.5",
        input: 0.6,
        output: 2.2,
        cache_read: 0.11,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-4.5-air",
        input: 0.2,
        output: 1.1,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-4.5-airx",
        input: 1.1,
        output: 4.5,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-4.5-flash",
        input: 0.01,
        output: 0.01,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-4.5-x",
        input: 2.2,
        output: 8.9,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-4.6",
        input: 0.6,
        output: 2.2,
        cache_read: 0.11,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-4.6-flash",
        input: 0.01,
        output: 0.01,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-4.7",
        input: 0.6,
        output: 2.2,
        cache_read: 0.11,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-4.7-flash",
        input: 0.01,
        output: 0.01,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-5",
        input: 1.0,
        output: 3.2,
        cache_read: 0.2,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-5-code",
        input: 1.2,
        output: 5.0,
        cache_read: 0.3,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-5.1",
        input: 1.4,
        output: 4.4,
        cache_read: 0.26,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-5.2",
        input: 1.4,
        output: 4.4,
        cache_read: 0.26,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-5.3",
        input: 1.4,
        output: 4.4,
        cache_read: 0.26,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-5.3-flash",
        input: 0.15,
        output: 0.5,
        cache_read: 0.03,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-5.4",
        input: 1.2,
        output: 4.2,
        cache_read: 0.3,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "glm-5v-turbo",
        input: 1.2,
        output: 4.0,
        cache_read: 0.24,
        cache_write: 0.0,
    },
    // Qwen
    BuiltinModelPrice {
        id: "qwen-turbo",
        input: 0.05,
        output: 0.2,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen-plus",
        input: 0.4,
        output: 1.2,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen-max",
        input: 1.6,
        output: 6.4,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen-coder",
        input: 0.3,
        output: 1.5,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen3-flash",
        input: 0.05,
        output: 0.2,
        cache_read: 0.01,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen3-plus",
        input: 0.4,
        output: 1.2,
        cache_read: 0.08,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen3-max",
        input: 1.6,
        output: 6.4,
        cache_read: 0.32,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen3-coder-plus",
        input: 1.0,
        output: 5.0,
        cache_read: 0.2,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen3-coder-flash",
        input: 0.3,
        output: 1.5,
        cache_read: 0.06,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen3-coder-480b-a35b",
        input: 0.45,
        output: 1.8,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen3-235b-a22b",
        input: 0.22,
        output: 0.88,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen3-32b",
        input: 0.15,
        output: 0.6,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen3.5-flash",
        input: 0.05,
        output: 0.2,
        cache_read: 0.01,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen3.5-plus",
        input: 0.4,
        output: 1.2,
        cache_read: 0.08,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen3.5-max",
        input: 1.6,
        output: 6.4,
        cache_read: 0.32,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen3.6-plus",
        input: 0.4,
        output: 1.2,
        cache_read: 0.08,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen3.7-max",
        input: 2.5,
        output: 7.5,
        cache_read: 0.5,
        cache_write: 3.125,
    },
    BuiltinModelPrice {
        id: "qwen3.8-max",
        input: 2.0,
        output: 6.0,
        cache_read: 0.25,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "qwen3.8-flash",
        input: 0.15,
        output: 0.47,
        cache_read: 0.016,
        cache_write: 0.2,
    },
    BuiltinModelPrice {
        id: "qwen4-max",
        input: 1.5,
        output: 4.5,
        cache_read: 0.075,
        cache_write: 1.875,
    },
    // Moonshot / Kimi
    BuiltinModelPrice {
        id: "moonshot-v1-8k",
        input: 0.2,
        output: 2.0,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "moonshot-v1-32k",
        input: 1.0,
        output: 3.0,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "moonshot-v1-128k",
        input: 2.0,
        output: 5.0,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "kimi-k2",
        input: 0.6,
        output: 2.5,
        cache_read: 0.15,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "kimi-for-coding",
        input: 0.6,
        output: 2.5,
        cache_read: 0.15,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "kimi-k2.5",
        input: 0.6,
        output: 3.0,
        cache_read: 0.1,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "kimi-k2.6",
        input: 0.95,
        output: 4.0,
        cache_read: 0.16,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "kimi-k2.7-code",
        input: 0.95,
        output: 4.0,
        cache_read: 0.19,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "kimi-k3",
        input: 3.0,
        output: 15.0,
        cache_read: 0.3,
        cache_write: 3.0,
    },
    BuiltinModelPrice {
        id: "kimi-k3.1-pro",
        input: 2.0,
        output: 10.0,
        cache_read: 0.2,
        cache_write: 2.0,
    },
    // MiniMax
    BuiltinModelPrice {
        id: "minimax-text-01",
        input: 0.2,
        output: 1.1,
        cache_read: 0.0,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "minimax-m2",
        input: 0.3,
        output: 1.2,
        cache_read: 0.03,
        cache_write: 0.375,
    },
    BuiltinModelPrice {
        id: "minimax-m2.1",
        input: 0.3,
        output: 1.2,
        cache_read: 0.03,
        cache_write: 0.375,
    },
    BuiltinModelPrice {
        id: "minimax-m2.5",
        input: 0.3,
        output: 1.2,
        cache_read: 0.03,
        cache_write: 0.375,
    },
    BuiltinModelPrice {
        id: "minimax-m2.5-lightning",
        input: 0.3,
        output: 2.4,
        cache_read: 0.03,
        cache_write: 0.375,
    },
    BuiltinModelPrice {
        id: "minimax-m3",
        input: 0.3,
        output: 1.2,
        cache_read: 0.06,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "minimax-m3.1-flash",
        input: 0.15,
        output: 0.6,
        cache_read: 0.015,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "minimax-m4",
        input: 0.8,
        output: 3.1,
        cache_read: 0.05,
        cache_write: 0.0,
    },
    // xAI Grok & Mistral
    BuiltinModelPrice {
        id: "grok-3",
        input: 3.0,
        output: 15.0,
        cache_read: 0.75,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "grok-4",
        input: 3.0,
        output: 15.0,
        cache_read: 0.75,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "grok-4.20",
        input: 1.25,
        output: 2.5,
        cache_read: 0.2,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "grok-4.3",
        input: 1.25,
        output: 2.5,
        cache_read: 0.2,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "grok-4.5",
        input: 2.0,
        output: 6.0,
        cache_read: 0.3,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "grok-4.6",
        input: 2.0,
        output: 6.0,
        cache_read: 0.5,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "grok-4.7",
        input: 2.0,
        output: 6.0,
        cache_read: 0.5,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "mistral-large",
        input: 0.7,
        output: 2.1,
        cache_read: 0.07,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "mistral-large-3",
        input: 0.5,
        output: 1.5,
        cache_read: 0.05,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "mistral-large-4",
        input: 0.7,
        output: 2.1,
        cache_read: 0.07,
        cache_write: 0.0,
    },
    BuiltinModelPrice {
        id: "codestral",
        input: 0.3,
        output: 0.9,
        cache_read: 0.03,
        cache_write: 0.0,
    },
];

pub(super) fn model_id_without_provider(raw: &str) -> String {
    let mut s = raw.trim().to_ascii_lowercase();
    if let Some((_, tail)) = s.rsplit_once('/') {
        s = tail.to_string();
    }
    if let Some(rest) = s.strip_prefix('[') {
        if let Some((_, after)) = rest.split_once(']') {
            s = after.trim_start().to_string();
        }
    }
    if let Some(idx) = s.find([':', '@', '[', '(']) {
        s.truncate(idx);
        s = s.trim_end().to_string();
    }
    for region in ["us.", "eu.", "global.", "apac.", "jp.", "au."] {
        if let Some(rest) = s.strip_prefix(region) {
            s = rest.to_string();
            break;
        }
    }
    // Strip vendor prefix on Bedrock-style dot IDs like `anthropic.claude-...` or `qwen.qwen3-...`
    if let Some((prefix, rest)) = s.split_once('.') {
        if matches!(
            prefix,
            "anthropic"
                | "qwen"
                | "minimax"
                | "deepseek"
                | "google"
                | "openai"
                | "zhipu"
                | "moonshot"
                | "xai"
                | "mistralai"
        ) {
            s = rest.to_string();
        }
    }
    s
}

pub(super) fn normalize_model_key(raw: &str) -> String {
    let mut s = model_id_without_provider(raw);
    // Strip common trailing version/preview suffixes
    for suffix in ["-latest", "-preview", "-exp"] {
        if s.len() > suffix.len() {
            if let Some(stripped) = s.strip_suffix(suffix) {
                s = stripped.to_string();
            }
        }
    }
    // Normalize dotted Claude minor separators and tier-first relay aliases (`claude-4-5-sonnet` -> `claude-sonnet-4-5`)
    if s.starts_with("claude-") {
        s = s.replace('.', "-");
        if let Some(after_claude) = s.strip_prefix("claude-") {
            for tier in ["sonnet", "opus", "haiku"] {
                let marker = format!("-{tier}");
                if let Some(idx) = after_claude.find(&marker) {
                    let ver = &after_claude[..idx];
                    if !ver.is_empty() && ver.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
                        let tail = &after_claude[idx + marker.len()..];
                        s = format!("claude-{tier}-{ver}{tail}");
                    }
                    break;
                }
            }
        }
    }
    s
}

pub fn has_positive_model_cost(cost: &ModelCost) -> bool {
    [cost.input, cost.output, cost.cache_read, cost.cache_write]
        .into_iter()
        .flatten()
        .any(|v| v.is_finite() && v > 0.0)
}

fn is_prefix_match(candidate: &str, canonical: &str) -> bool {
    if candidate == canonical {
        return true;
    }
    let Some(rest) = candidate.strip_prefix(canonical) else {
        return false;
    };
    matches!(rest.as_bytes().first(), Some(b'-' | b'.' | b'_'))
}

fn model_cost(rate: &BuiltinModelPrice) -> ModelCost {
    ModelCost {
        input: Some(rate.input),
        output: Some(rate.output),
        cache_read: Some(rate.cache_read),
        cache_write: Some(rate.cache_write),
    }
}

/// Drops dotted version segments (`deepseek-v4.1-flash` -> `deepseek-v4-flash`) so a
/// newer minor release can still borrow its family's row before that row exists.
fn collapse_version_dots(id: &str) -> String {
    let chars: Vec<char> = id.chars().collect();
    let mut out = String::with_capacity(id.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '.' && chars.get(i + 1).is_some_and(|c| c.is_ascii_digit()) {
            // Skip the dot plus the digit run when it ends the id or starts a new segment.
            let mut j = i + 1;
            while chars.get(j).is_some_and(|c| c.is_ascii_digit()) {
                j += 1;
            }
            if matches!(chars.get(j), None | Some('-' | '.' | '_')) {
                i = j;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn longest_prefix_rate(candidate: &str) -> Option<&'static BuiltinModelPrice> {
    BUILTIN_PRICES
        .iter()
        .filter(|p| is_prefix_match(candidate, p.id))
        .max_by_key(|p| p.id.len())
}

pub fn lookup_builtin_model_cost(model_id: &str) -> Option<ModelCost> {
    let norm = normalize_model_key(model_id);
    if norm.is_empty() {
        return None;
    }

    if let Some(hit) = BUILTIN_PRICES.iter().find(|p| p.id == norm) {
        return Some(model_cost(hit));
    }

    // An unpublished version bump such as `deepseek-v4.2-flash` keeps its family tier
    // instead of inheriting a shorter, pricier id (`deepseek-v4`) or no cost at all.
    let collapsed = collapse_version_dots(&norm);
    if collapsed != norm {
        if let Some(hit) = BUILTIN_PRICES.iter().find(|p| p.id == collapsed) {
            return Some(model_cost(hit));
        }
    }

    let best = longest_prefix_rate(&norm).or_else(|| {
        if collapsed != norm {
            longest_prefix_rate(&collapsed)
        } else {
            None
        }
    })?;
    Some(model_cost(best))
}

pub fn calculate_cost_usd(
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    cost: &ModelCost,
) -> f64 {
    let raw = (input as f64) * cost.input.unwrap_or(0.0)
        + (output as f64) * cost.output.unwrap_or(0.0)
        + (cache_read as f64) * cost.cache_read.unwrap_or(0.0)
        + (cache_write as f64) * cost.cache_write.unwrap_or(0.0);
    if raw.is_finite() && raw > 0.0 {
        raw / 1_000_000.0
    } else {
        0.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_exact_prefixed_and_variant_model_names() {
        let glm_flash = lookup_builtin_model_cost("magpie/GLM-5.3-Flash").unwrap();
        assert_eq!(glm_flash.input, Some(0.15));
        assert_eq!(glm_flash.output, Some(0.5));

        let claude = lookup_builtin_model_cost("anthropic/claude-sonnet-4.6:thinking").unwrap();
        assert_eq!(claude.input, Some(3.0));
        assert_eq!(claude.cache_write, Some(3.75));

        let gpt_mini = lookup_builtin_model_cost("gpt-4o-mini-2024-07-18").unwrap();
        assert_eq!(gpt_mini.input, Some(0.15));

        let gemini = lookup_builtin_model_cost("gemini-3.1-pro-preview-customtools").unwrap();
        assert_eq!(gemini.input, Some(2.0));

        // Gemini 4 standard-tier pricing, including deprecated Argon and Live models.
        let carbon = lookup_builtin_model_cost("gemini-4-carbon-preview").unwrap();
        assert_eq!(carbon.input, Some(4.0));
        assert_eq!(carbon.output, Some(20.0));
        assert_eq!(carbon.cache_read, Some(0.2));
        let neon = lookup_builtin_model_cost("google/gemini-4-neon").unwrap();
        assert_eq!(neon.input, Some(3.0));
        assert_eq!(neon.output, Some(15.0));
        let hydrogen = lookup_builtin_model_cost("gemini-4-hydrogen").unwrap();
        assert_eq!(hydrogen.input, Some(1.5));
        assert_eq!(hydrogen.cache_read, Some(0.075));
        assert_eq!(
            lookup_builtin_model_cost("gemini-4-argon").unwrap().input,
            Some(4.0)
        );
        assert_eq!(
            lookup_builtin_model_cost("gemini-4-live").unwrap().input,
            Some(0.75)
        );
        assert_eq!(
            lookup_builtin_model_cost("gemini-4-live-translate")
                .unwrap()
                .input,
            Some(3.5)
        );

        let minimax_m4 = lookup_builtin_model_cost("MiniMax-M4").unwrap();
        assert_eq!(minimax_m4.input, Some(0.8));
        assert_eq!(minimax_m4.output, Some(3.1));
        assert_eq!(minimax_m4.cache_read, Some(0.05));
        assert_eq!(minimax_m4.cache_write, Some(0.0));

        assert_eq!(
            lookup_builtin_model_cost("claude-sonnet-4-6[1m]")
                .unwrap()
                .input,
            Some(3.0)
        );
        assert_eq!(
            lookup_builtin_model_cost("us.anthropic.claude-sonnet-4-6-v1:0")
                .unwrap()
                .input,
            Some(3.0)
        );
        assert_eq!(
            lookup_builtin_model_cost("claude-4.5-sonnet")
                .unwrap()
                .input,
            Some(3.0)
        );
        assert_eq!(
            lookup_builtin_model_cost("kimi-k2-turbo-preview")
                .unwrap()
                .input,
            Some(0.6)
        );
        assert_eq!(
            lookup_builtin_model_cost("qwen3.5-plus").unwrap().input,
            Some(0.4)
        );
        assert_eq!(
            lookup_builtin_model_cost("glm-4.7-flash").unwrap().input,
            Some(0.01)
        );

        // A dotted version bump is a new model version, not a variant: v4.1 Flash
        // must keep Flash rates instead of inheriting the pricier `deepseek-v4` tier.
        let v41_flash = lookup_builtin_model_cost("deepseek-v4.1-flash").unwrap();
        assert_eq!(v41_flash.input, Some(0.3));
        assert_eq!(v41_flash.output, Some(1.2));
        assert_eq!(v41_flash.cache_read, Some(0.006));
        assert_eq!(
            lookup_builtin_model_cost("deepseek-v4.1-flash-1017")
                .unwrap()
                .input,
            Some(0.3)
        );
        // Unknown dotted versions keep the family tier instead of inheriting a
        // shorter, pricier id (`deepseek-v4` is the Pro tier).
        assert_eq!(
            lookup_builtin_model_cost("deepseek-v4.2-flash")
                .unwrap()
                .input,
            Some(0.3)
        );
        assert_eq!(
            lookup_builtin_model_cost("glm-5.4").unwrap().input,
            Some(1.2)
        );
        assert_eq!(
            lookup_builtin_model_cost("gpt-6.2-sol").unwrap().input,
            Some(2.0)
        );
        let gpt63_astra = lookup_builtin_model_cost("gpt-6.3-astra").unwrap();
        assert_eq!(gpt63_astra.input, Some(8.0));
        assert_eq!(gpt63_astra.output, Some(40.0));
        assert_eq!(gpt63_astra.cache_read, Some(0.4));
        assert_eq!(gpt63_astra.cache_write, Some(0.0));
        assert!(!has_positive_model_cost(&ModelCost {
            input: Some(0.0),
            output: Some(0.0),
            cache_read: Some(0.0),
            cache_write: Some(0.0),
        }));
    }

    #[test]
    fn calculates_usd_cost_with_cache_rates() {
        let cost = lookup_builtin_model_cost("deepseek-chat").unwrap();
        let usd = calculate_cost_usd(1_000_000, 500_000, 1_000_000, 0, &cost);
        // 0.28 + 0.21 + 0.028 = 0.518
        assert!((usd - 0.518).abs() < 1e-9);
    }
}
