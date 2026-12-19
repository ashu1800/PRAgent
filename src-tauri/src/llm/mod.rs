pub mod anthropic;
pub mod gemini;
pub mod openai_chat;
pub mod openai_responses;
pub mod registry;

use std::collections::HashMap;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::config::models::{ApiProtocol, ResolvedModel};
use crate::config::settings::{ThinkingBudgets, ThinkingLevel};
use crate::error::AppResult;

/// Canonical User-Agent header sent on outbound model and provider requests.
pub const PRAGENT_USER_AGENT: &str = concat!("PRAgent/", env!("CARGO_PKG_VERSION"));

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum StopReason {
    Stop,
    Length,
    ToolUse,
    Aborted,
    Error,
}

/// Normalized token usage for a single LLM response.
/// Across all providers, `input` always represents *uncached* prompt tokens so
/// `input + cache_read + cache_write` equals total prompt tokens consistently.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input: u64,
    pub output: u64,
    #[serde(default)]
    pub cache_read: u64,
    #[serde(default)]
    pub cache_write: u64,
    #[serde(default)]
    pub total_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttft_ms: Option<u64>,
}

impl TokenUsage {
    /// 某些服务商只返回分项；在聚合每次请求前先补齐总量。
    pub(crate) fn effective_total(&self) -> u64 {
        if self.total_tokens != 0 {
            return self.total_tokens;
        }
        self.input
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write)
            .saturating_add(self.output)
    }
}

/// Normalizes providers whose prompt token count (`total_prompt`) includes cached tokens
/// (OpenAI Chat, OpenAI Responses, DeepSeek, Gemini) so `usage.input` stores only uncached tokens.
pub fn apply_inclusive_prompt_usage(
    usage: &mut TokenUsage,
    total_prompt: u64,
    output: u64,
    cache_read: u64,
    total_tokens: Option<u64>,
) {
    usage.cache_read = cache_read;
    usage.input = total_prompt.saturating_sub(cache_read);
    usage.output = output;
    usage.total_tokens = total_tokens.unwrap_or(total_prompt + output);
}

/// Detects provider errors caused by exceeding the model's context window so the runner
/// can attempt emergency compaction and retry.
pub fn is_context_overflow_error(message: &str) -> bool {
    let m = message.to_ascii_lowercase();
    [
        "context_length_exceeded",
        "context length",
        "maximum context length",
        "prompt is too long",
        "exceeds the maximum number of tokens",
        "too many tokens",
        "request too large",
        "context window",
        "max_tokens limit",
        "input length and",
    ]
    .iter()
    .any(|pat| m.contains(pat))
}

/// Detects stream errors that report the connection or an intermediate hop failing, rather than
/// the request itself being rejected.
///
/// Providers decide retryability from their own `code`/`type` fields. A gateway sitting between
/// the client and the model sends neither when its own hop fails ("Upstream HTTP/2 stream
/// failed"), so the provider-level verdict is "not retryable" even though nothing about the
/// request was rejected. Matching on wording keeps those failures retryable without turning
/// request-level errors (auth, quota, invalid request, content policy, context overflow) into
/// retries.
pub fn is_transport_failure_message(message: &str) -> bool {
    let m = message.to_ascii_lowercase();

    // A gateway may echo "upstream" inside a rejection ("400 Bad Request: upstream provider
    // rejected..."). Those are request-level errors: none of them become retryable, even if a
    // transport marker also appears in the text. Context overflow is excluded separately by the
    // caller because it has its own compaction path.
    const REQUEST_LEVEL: &[&str] = &[
        "invalid_request",
        "invalid request",
        "bad request",
        "unauthorized",
        "forbidden",
        "authentication",
        "permission",
        "insufficient_quota",
        "quota",
        "billing",
        "content policy",
        "policy violation",
        "model not found",
        "not found",
        "unprocessable",
        "validation",
        "rejected",
        "unsupported",
    ];
    if REQUEST_LEVEL.iter().any(|marker| m.contains(marker)) {
        return false;
    }

    const MARKERS: &[&str] = &[
        // A hop between the client and the model failed.
        "upstream",
        "bad gateway",
        "gateway timeout",
        "gateway error",
        "service unavailable",
        "internal server error",
        "overloaded",
        "temporarily unavailable",
        // The stream itself broke.
        "http/2",
        "http2",
        "h2 stream",
        "stream failed",
        "stream error",
        "stream reset",
        "stream closed",
        "stream aborted",
        "stream stalled",
        "stream ended before completion",
        "terminated unexpectedly",
        "ended unexpectedly",
        "premature close",
        "unexpected eof",
        "sse parse error",
        // The socket broke.
        "connection reset",
        "connection closed",
        "connection refused",
        "connection aborted",
        "connection error",
        "broken pipe",
        "socket hang up",
        "socket closed",
        "econnreset",
        "econnrefused",
        "econnaborted",
        "etimedout",
        "epipe",
        "network error",
        "network failure",
        "fetch failed",
        "timed out",
        "request timeout",
        "read timeout",
        // The runner's own wrapper for a reqwest failure raised by the stream task.
        "http request error",
    ];
    MARKERS.iter().any(|marker| m.contains(marker))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageAttachment {
    pub data: String,
    pub mime_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum UserContentPart {
    Text {
        text: String,
    },
    Image {
        data: String,
        #[serde(rename = "mimeType")]
        mime_type: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AssistantContentPart {
    Text {
        text: String,
    },
    Thinking {
        thinking: String,
        #[serde(rename = "thinkingSignature", skip_serializing_if = "Option::is_none")]
        thinking_signature: Option<String>,
    },
    ToolCall {
        id: String,
        name: String,
        arguments: serde_json::Value,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ToolResultContentPart {
    Text {
        text: String,
    },
    Image {
        data: String,
        #[serde(rename = "mimeType")]
        mime_type: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "role", rename_all = "camelCase")]
pub enum AgentMessage {
    User {
        content: Vec<UserContentPart>,
        timestamp: i64,
    },
    Assistant {
        content: Vec<AssistantContentPart>,
        api: ApiProtocol,
        provider: String,
        model: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        usage: Option<TokenUsage>,
        #[serde(rename = "stopReason", skip_serializing_if = "Option::is_none")]
        stop_reason: Option<StopReason>,
        #[serde(rename = "errorMessage", skip_serializing_if = "Option::is_none")]
        error_message: Option<String>,
        timestamp: i64,
    },
    ToolResult {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        content: Vec<ToolResultContentPart>,
        #[serde(rename = "isError")]
        is_error: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        details: Option<serde_json::Value>,
        timestamp: i64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDefinition {
    pub name: String,
    pub description: String,
    pub parameters: serde_json::Value,
}

#[derive(Debug, Clone)]
pub struct LlmRequest {
    pub model: ResolvedModel,
    pub api_key: Option<String>,
    pub system_prompt: String,
    pub messages: Vec<AgentMessage>,
    pub tools: Vec<ToolDefinition>,
    pub thinking_level: ThinkingLevel,
    pub thinking_budgets: ThinkingBudgets,
    pub max_tokens_override: Option<u32>,
    pub extra_headers: HashMap<String, String>,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone)]
pub enum LlmStreamEvent {
    Start,
    TextDelta {
        content_index: usize,
        delta: String,
    },
    ThinkingStart {
        content_index: usize,
    },
    ThinkingDelta {
        content_index: usize,
        delta: String,
    },
    ThinkingSignature {
        content_index: usize,
        signature: String,
    },
    ToolCallStart {
        content_index: usize,
        id: String,
        name: String,
    },
    ToolCallArgsDelta {
        content_index: usize,
        partial_json: String,
    },
    ToolCallEnd {
        content_index: usize,
    },
    Usage(TokenUsage),
    Done {
        stop_reason: StopReason,
    },
    Error {
        message: String,
        retryable: bool,
        retry_after_ms: Option<u64>,
    },
    HttpError {
        message: String,
        retryable: bool,
        retry_after_ms: Option<u64>,
        status: u16,
    },
}

/// Rejects a non-2xx response with `HttpError` or a non-SSE success response with `Error`.
///
/// Returns `Some(response)` only when the caller may start streaming. `label`
/// (e.g. "Anthropic") keeps each provider's user-visible error message intact.
pub async fn fail_unless_stream(
    tx: &mpsc::UnboundedSender<LlmStreamEvent>,
    label: &str,
    response: reqwest::Response,
) -> Option<reqwest::Response> {
    let status = response.status().as_u16();
    if !response.status().is_success() {
        let retry_after = parse_retry_after_ms(response.headers());
        let err_text = sanitize_error_body(&response.text().await.unwrap_or_default());
        let _ = tx.send(LlmStreamEvent::HttpError {
            message: format!("{label} HTTP {status}: {err_text}"),
            retryable: is_retryable_status(status),
            retry_after_ms: retry_after,
            status,
        });
        return None;
    }
    if let Err(content_type) = ensure_sse_content_type(&response) {
        let _ = tx.send(LlmStreamEvent::Error {
            message: format!("{label} returned non-SSE response (HTTP {status}, {content_type})"),
            retryable: false,
            retry_after_ms: None,
        });
        return None;
    }
    Some(response)
}

/// Rejects a successful HTTP response that is not an SSE stream (e.g. an HTML proxy page).
pub fn ensure_sse_content_type(response: &reqwest::Response) -> Result<(), String> {
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if content_type.is_empty()
        || content_type
            .to_ascii_lowercase()
            .contains("text/event-stream")
    {
        Ok(())
    } else {
        Err(content_type.to_string())
    }
}

#[async_trait]
pub trait LlmProvider: Send + Sync {
    async fn stream(
        &self,
        request: LlmRequest,
        tx: mpsc::UnboundedSender<LlmStreamEvent>,
        cancel: CancellationToken,
    ) -> AppResult<()>;
}

/// Bounds and redacts provider/MCP HTTP error bodies before they reach session JSONL
/// and the UI: proxy error pages can be megabytes, and some gateways echo credentials.
pub fn sanitize_error_body(body: &str) -> String {
    const MAX_CHARS: usize = 2000;
    static REDACT_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r#"(?i)(bearer\s+)[A-Za-z0-9._~+/=-]+|\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,})|((?:x-api-key|api-key)["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}"#,
        )
        .expect("valid redaction regex")
    });
    // Redact before truncating so a cut can never leave a partial REDACT_RE unmatched.
    let redacted = REDACT_RE.replace_all(body, |c: &regex::Captures| match c.get(1) {
        Some(prefix) => format!("{}[REDACTED]", prefix.as_str()),
        None => match c.get(2) {
            Some(header) => format!("{}[REDACTED]", header.as_str()),
            None => "[REDACTED]".to_string(),
        },
    });
    let mut out: String = redacted.chars().take(MAX_CHARS).collect();
    if redacted.chars().nth(MAX_CHARS).is_some() {
        out.push_str("… [truncated]");
    }
    out
}

pub fn is_retryable_status(status: u16) -> bool {
    matches!(status, 408 | 429 | 500 | 502 | 503 | 504 | 529)
}

pub fn parse_retry_after_ms(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .map(|secs| secs.saturating_mul(1000))
}

#[cfg(test)]
mod retry_after_tests {
    use super::parse_retry_after_ms;
    use reqwest::header::{HeaderMap, HeaderValue, RETRY_AFTER};

    #[test]
    fn huge_retry_after_saturates_instead_of_overflowing() {
        let mut headers = HeaderMap::new();
        // Parses fine as u64 (well under u64::MAX), but *1000 overflows u64, so the
        // result must saturate to u64::MAX rather than panicking (debug) or wrapping
        // to a small, attacker-controlled value (release).
        headers.insert(RETRY_AFTER, HeaderValue::from_static("18446744073709552"));
        assert_eq!(parse_retry_after_ms(&headers), Some(u64::MAX));
    }

    #[test]
    fn normal_retry_after_is_converted_to_ms() {
        let mut headers = HeaderMap::new();
        headers.insert(RETRY_AFTER, HeaderValue::from_static("5"));
        assert_eq!(parse_retry_after_ms(&headers), Some(5000));
    }
}

#[cfg(test)]
mod transport_failure_tests {
    use super::{is_context_overflow_error, is_transport_failure_message};

    #[test]
    fn recognises_gateway_and_socket_failures() {
        for message in [
            // The reported production failure: a gateway's own hop died, with no code or type.
            "Upstream HTTP/2 stream failed",
            "upstream overloaded",
            "502 Bad Gateway",
            "socket hang up",
            "ECONNRESET",
            "connection reset by peer",
            "error decoding response body: unexpected eof",
            "request timed out",
            // The runner's and providers' own wording for a stream that broke mid-flight.
            "Model stream ended before completion",
            "Model stream stalled with no events for 600s",
            "OpenAI-Compat stream terminated unexpectedly before completion",
            "SSE parse error: stream closed",
            "HTTP request error: connection closed before message completed",
        ] {
            assert!(is_transport_failure_message(message), "{message}");
        }
    }

    #[test]
    fn leaves_request_level_errors_alone() {
        for message in [
            "Invalid API key provided",
            "You do not have access to this model",
            "insufficient_quota: credit balance is too low",
            "invalid_request_error: tool schema rejected",
            "model not found",
            "content policy violation",
            // A timeout-shaped parameter error must not read as a transport failure.
            "invalid_request_error: timeout parameter must be between 1 and 600",
            // Gateways echo upstream wording inside request-level errors; the request was still
            // rejected, so it must not be retried as a transport failure.
            "400 Bad Request: upstream provider rejected the request: invalid tool schema",
            "403 Forbidden: upstream returned authentication error",
        ] {
            assert!(!is_transport_failure_message(message), "{message}");
        }
    }

    #[test]
    fn never_reclassifies_a_context_overflow() {
        for message in [
            "context_length_exceeded",
            "prompt is too long: 250000 tokens > 200000 maximum",
            "request too large for model",
        ] {
            assert!(is_context_overflow_error(message), "{message}");
            assert!(!is_transport_failure_message(message), "{message}");
        }
    }
}

#[cfg(test)]
mod sanitize_tests {
    use super::sanitize_error_body;

    #[test]
    fn redacts_credentials_and_truncates() {
        let key = format!("{}{}", "sk-", "a1b2c3d4e5f6g7h8");
        let auth = format!("{} {}", "Bearer", "xyz.123-abc");
        let out = sanitize_error_body(&format!("bad key {key}; header {auth}"));
        assert!(!out.contains(&key) && !out.contains("xyz.123-abc"), "{out}");
        assert!(out.contains("[REDACTED]"));
        let cut = sanitize_error_body(&"x".repeat(5000));
        assert!(cut.chars().count() < 2100 && cut.ends_with("[truncated]"));
    }

    #[test]
    fn redacts_api_key_header_values() {
        let out = sanitize_error_body(
            r#"request header: x-api-key: abcdefgh12345678 and {"x-api-key":"sk-ant-abcdefgh"} plus api-key=ZZZZZZZZ9999"#,
        );
        assert!(
            !out.contains("abcdefgh12345678") && !out.contains("sk-ant-abcdefgh"),
            "{out}"
        );
        assert!(!out.contains("ZZZZZZZZ9999"), "{out}");
        assert!(out.contains("x-api-key: [REDACTED]"), "{out}");
    }
}
