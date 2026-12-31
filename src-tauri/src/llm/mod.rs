pub mod anthropic;
pub mod desktop_probe;
pub mod gemini;
pub mod openai_chat;
pub mod openai_responses;
pub mod registry;
mod request_body;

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
    usage.total_tokens = total_tokens.unwrap_or(total_prompt.saturating_add(output));
}

/// 合并分片到达的用量帧：后到的缺失或 0 值字段不会覆盖此前已记录的非零计数。
pub fn apply_inclusive_prompt_usage_partial(
    usage: &mut TokenUsage,
    total_prompt: Option<u64>,
    output: Option<u64>,
    cache_read: Option<u64>,
    total_tokens: Option<u64>,
) {
    let prev_prompt = usage.input.saturating_add(usage.cache_read);
    let next_cache = match cache_read {
        Some(c) if c > 0 => c,
        _ => usage.cache_read,
    };
    let next_prompt = match total_prompt {
        Some(p) if p > 0 => p,
        _ => prev_prompt,
    };
    usage.cache_read = next_cache;
    usage.input = next_prompt.saturating_sub(next_cache);
    if let Some(o) = output.filter(|&v| v > 0) {
        usage.output = o;
    }
    if let Some(t) = total_tokens.filter(|&v| v > 0) {
        usage.total_tokens = t;
    } else if next_prompt > 0 || usage.output > 0 {
        usage.total_tokens = next_prompt.saturating_add(usage.output);
    }
}

/// 统一判定流内 SSE 错误是否可重试（兼容数字 HTTP code、字符串数字 code 以及 error.type）。
pub fn is_retryable_stream_error(code: Option<&serde_json::Value>, err_type: Option<&str>) -> bool {
    if let Some(c) = code {
        if let Some(status) = c
            .as_u64()
            .or_else(|| c.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
        {
            if let Ok(status_u16) = u16::try_from(status) {
                if is_retryable_status(status_u16) {
                    return true;
                }
            }
        }
        if matches!(
            c.as_str().map(str::trim),
            Some("rate_limit_exceeded" | "server_error" | "overloaded" | "timeout" | "api_error")
        ) {
            return true;
        }
    }
    matches!(
        err_type.map(str::trim),
        Some(
            "rate_limit_error"
                | "server_error"
                | "overloaded_error"
                | "timeout_error"
                | "api_error"
        )
    )
}

/// 剥离字节流最开头的 UTF-8 BOM（`0xEF 0xBB 0xBF`），避免 `eventsource-stream` 0.2.3
/// 执行 `&string[1..]` 时触发 char-boundary panic。
pub fn strip_leading_utf8_bom<S, B, E>(
    stream: S,
) -> impl futures::Stream<Item = Result<Vec<u8>, E>> + Send
where
    S: futures::Stream<Item = Result<B, E>> + Send + Unpin,
    B: AsRef<[u8]> + Send,
{
    const BOM: [u8; 3] = [0xEF, 0xBB, 0xBF];
    struct StripBom<S> {
        inner: S,
        prefix: Vec<u8>,
        done: bool,
    }
    impl<S, B, E> futures::Stream for StripBom<S>
    where
        S: futures::Stream<Item = Result<B, E>> + Unpin,
        B: AsRef<[u8]>,
    {
        type Item = Result<Vec<u8>, E>;
        fn poll_next(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Self::Item>> {
            use std::task::Poll;
            loop {
                match std::pin::Pin::new(&mut self.inner).poll_next(cx) {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(None) => {
                        if !self.done && !self.prefix.is_empty() {
                            self.done = true;
                            let bytes = std::mem::take(&mut self.prefix);
                            return Poll::Ready(Some(Ok(bytes)));
                        }
                        self.done = true;
                        return Poll::Ready(None);
                    }
                    Poll::Ready(Some(Err(e))) => return Poll::Ready(Some(Err(e))),
                    Poll::Ready(Some(Ok(chunk))) => {
                        let data = chunk.as_ref();
                        if self.done {
                            return Poll::Ready(Some(Ok(data.to_vec())));
                        }
                        if data.is_empty() {
                            continue;
                        }
                        self.prefix.extend_from_slice(data);
                        if self.prefix.len() < BOM.len() && BOM.starts_with(&self.prefix) {
                            continue;
                        }
                        self.done = true;
                        let out = if self.prefix.starts_with(&BOM) {
                            self.prefix[BOM.len()..].to_vec()
                        } else {
                            std::mem::take(&mut self.prefix)
                        };
                        self.prefix.clear();
                        if out.is_empty() {
                            continue;
                        }
                        return Poll::Ready(Some(Ok(out)));
                    }
                }
            }
        }
    }
    StripBom {
        inner: stream,
        prefix: Vec::with_capacity(3),
        done: false,
    }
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
    /// 仅本次桌面规划请求使用低延迟参数，不改模型配置或聊天档位。
    pub desktop_task: bool,
    pub max_tokens_override: Option<u32>,
    pub extra_headers: HashMap<String, String>,
    pub session_id: Option<String>,
}

impl LlmRequest {
    /// 桌面规划请求只使用模型已声明的最低延迟档位，不用 API 映射把推理调高；
    /// 未声明档位或最低档位仍高于 low 的模型不猜测参数。普通聊天保持原档位。
    pub(super) fn reasoning_effort(&self) -> Option<String> {
        if self.desktop_task {
            if !self.model.reasoning {
                return None;
            }
            return lowest_desktop_reasoning_effort(&self.model.reasoning_levels);
        }
        self.model.resolve_reasoning_effort(self.thinking_level)
    }
}

fn reasoning_effort_rank(name: &str) -> Option<u8> {
    match name.trim().to_ascii_lowercase().as_str() {
        "off" | "none" => Some(0),
        "minimal" => Some(1),
        "low" => Some(2),
        "medium" => Some(3),
        "high" => Some(4),
        "xhigh" => Some(5),
        "max" => Some(6),
        _ => None,
    }
}

/// 只接受 off/none/minimal/low 范围内的 API 值；映射到更高档位时宁可不传。
fn lowest_desktop_reasoning_effort(
    levels: &[crate::config::models::ReasoningLevelOption],
) -> Option<String> {
    const MAX_LOW_LATENCY_RANK: u8 = 2;
    levels
        .iter()
        .filter_map(|option| {
            let value = option.api_value.trim();
            // API 值必须自身可识别且在低延迟范围内，不能借声明档位放行未知参数。
            let api_rank = reasoning_effort_rank(value)?;
            if api_rank > MAX_LOW_LATENCY_RANK {
                return None;
            }
            let level_rank = reasoning_effort_rank(&option.level).unwrap_or(api_rank);
            Some((api_rank, level_rank, value))
        })
        .min_by_key(|(api_rank, level_rank, _)| (*api_rank, *level_rank))
        .map(|(_, _, value)| value.to_string())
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
    /// A Responses completion snapshot replaces streamed fragments; it is not a delta.
    ToolCallArgsSnapshot {
        content_index: usize,
        json: String,
    },
    ToolCallEnd {
        content_index: usize,
    },
    Usage(TokenUsage),
    /// Non-fatal prompt-cache diagnostic reported by a provider.
    /// `cache_recovered` clears a previously displayed warning for this session.
    CacheWarning {
        kind: String,
        message: String,
    },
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
        let body = sanitize_error_body(&response.text().await.unwrap_or_default());
        let message = if body.trim().is_empty() {
            format!("{label} returned non-SSE response (HTTP {status}, {content_type})")
        } else {
            format!("{label} returned non-SSE response (HTTP {status}, {content_type}): {body}")
        };
        let _ = tx.send(LlmStreamEvent::Error {
            message,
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

    /// 后台报告复用主会话前缀，但不应改变主会话的缓存诊断。
    async fn stream_report(
        &self,
        request: LlmRequest,
        tx: mpsc::UnboundedSender<LlmStreamEvent>,
        cancel: CancellationToken,
    ) -> AppResult<()> {
        self.stream(request, tx, cancel).await
    }
}

/// Bounds and redacts provider/MCP HTTP error bodies before they reach session JSONL
/// and the UI: proxy error pages can be megabytes, and some gateways echo credentials.
pub fn sanitize_error_body(body: &str) -> String {
    const MAX_CHARS: usize = 2000;
    // 先脱敏再截断，避免只留下凭据前缀。
    let redacted = crate::config::logging::redact_credentials(body);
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
    if let Some(ms) = headers
        .get("retry-after-ms")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 0.0)
    {
        return Some(ms.ceil() as u64);
    }
    let raw = headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())?
        .trim();
    if let Ok(secs) = raw.parse::<u64>() {
        return Some(secs.saturating_mul(1000));
    }
    if let Ok(secs) = raw.parse::<f64>() {
        if secs.is_finite() && secs >= 0.0 {
            let ms = secs * 1000.0;
            return Some(if ms >= u64::MAX as f64 {
                u64::MAX
            } else {
                ms.ceil() as u64
            });
        }
    }
    chrono::DateTime::parse_from_rfc2822(raw).ok().map(|dt| {
        let diff_ms = dt.timestamp_millis() - chrono::Utc::now().timestamp_millis();
        diff_ms.max(0) as u64
    })
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::LlmRequest;
    use crate::config::models::{ApiProtocol, ReasoningLevelOption, ResolvedModel};
    use crate::config::settings::{ThinkingBudgets, ThinkingLevel};
    use std::collections::HashMap;

    pub(crate) fn request(
        provider: &str,
        base_url: &str,
        id: &str,
        reasoning: bool,
        levels: &[(&str, &str)],
    ) -> LlmRequest {
        LlmRequest {
            model: ResolvedModel {
                id: id.to_string(),
                name: id.to_string(),
                provider: provider.to_string(),
                api: ApiProtocol::OpenaiCompletions,
                base_url: base_url.to_string(),
                reasoning,
                reasoning_levels: levels
                    .iter()
                    .map(|(level, api_value)| ReasoningLevelOption {
                        level: (*level).to_string(),
                        api_value: (*api_value).to_string(),
                    })
                    .collect(),
                supports_image: false,
                desktop_profile: Default::default(),
                context_window: 128_000,
                max_tokens: 4096,
                compaction_keep_recent_tokens: None,
                headers: HashMap::new(),
                cost: None,
                auth_header: Some(false),
                compat: None,
            },
            api_key: None,
            system_prompt: String::new(),
            messages: Vec::new(),
            tools: Vec::new(),
            thinking_level: ThinkingLevel::Off,
            thinking_budgets: ThinkingBudgets::default(),
            desktop_task: false,
            max_tokens_override: None,
            extra_headers: HashMap::new(),
            session_id: None,
        }
    }
}

#[cfg(test)]
mod desktop_reasoning_effort_tests {
    use super::test_support::request;
    use crate::config::settings::ThinkingLevel;

    #[test]
    fn desktop_takes_lowest_declared_effort_and_chat_is_unchanged() {
        let levels = [
            ("minimal", "minimal"),
            ("low", "low"),
            ("medium", "medium"),
            ("high", "high"),
        ];
        let mut req = request("test", "https://example.invalid/v1", "m", true, &levels);
        req.desktop_task = true;
        req.thinking_level = ThinkingLevel::High;
        assert_eq!(req.reasoning_effort().as_deref(), Some("minimal"));
        req.desktop_task = false;
        assert_eq!(req.reasoning_effort().as_deref(), Some("high"));
        req.thinking_level = ThinkingLevel::Off;
        assert_eq!(req.reasoning_effort(), None);
    }

    #[test]
    fn desktop_skips_raised_mapping_and_unverified_models() {
        for (levels, expected) in [
            (vec![("low", "high"), ("high", "high")], None),
            (vec![("minimal", "medium"), ("low", "low")], Some("low")),
            (vec![("minimal", " "), ("low", " low ")], Some("low")),
            (vec![("medium", "medium"), ("high", "high")], None),
            (vec![("low", "enabled")], None),
            (vec![("low", "auto")], None),
        ] {
            let mut req = request("test", "https://example.invalid/v1", "m", true, &levels);
            req.desktop_task = true;
            assert_eq!(req.reasoning_effort().as_deref(), expected, "{levels:?}");
        }
        let mut chat = request(
            "test",
            "https://example.invalid/v1",
            "m",
            true,
            &[("low", "high")],
        );
        chat.thinking_level = ThinkingLevel::Low;
        assert_eq!(chat.reasoning_effort().as_deref(), Some("high"));

        let mut unknown = request("test", "https://example.invalid/v1", "m", true, &[]);
        unknown.desktop_task = true;
        assert_eq!(unknown.reasoning_effort(), None);
        unknown.desktop_task = false;
        unknown.thinking_level = ThinkingLevel::High;
        assert_eq!(unknown.reasoning_effort().as_deref(), Some("high"));
        let mut plain = request(
            "test",
            "https://example.invalid/v1",
            "m",
            false,
            &[("low", "low")],
        );
        plain.desktop_task = true;
        assert_eq!(plain.reasoning_effort(), None);
    }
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

    #[test]
    fn supports_retry_after_ms_fractional_and_http_date() {
        let mut headers = HeaderMap::new();
        headers.insert("retry-after-ms", HeaderValue::from_static("250.2"));
        assert_eq!(parse_retry_after_ms(&headers), Some(251));

        let mut frac = HeaderMap::new();
        frac.insert(RETRY_AFTER, HeaderValue::from_static("0.5"));
        assert_eq!(parse_retry_after_ms(&frac), Some(500));

        let mut date = HeaderMap::new();
        let future = chrono::Utc::now() + chrono::Duration::seconds(5);
        date.insert(
            RETRY_AFTER,
            HeaderValue::from_str(&future.to_rfc2822()).unwrap(),
        );
        let ms = parse_retry_after_ms(&date).expect("date retry-after");
        assert!(ms > 0 && ms <= 6000);
    }

    #[test]
    fn partial_usage_does_not_clobber_recorded_counts() {
        let mut usage = super::TokenUsage::default();
        super::apply_inclusive_prompt_usage_partial(
            &mut usage,
            Some(1000),
            Some(50),
            Some(400),
            None,
        );
        assert_eq!(usage.input, 600);
        assert_eq!(usage.cache_read, 400);
        assert_eq!(usage.output, 50);
        assert_eq!(usage.total_tokens, 1050);

        super::apply_inclusive_prompt_usage_partial(&mut usage, None, Some(120), Some(0), None);
        assert_eq!(usage.input, 600);
        assert_eq!(usage.cache_read, 400);
        assert_eq!(usage.output, 120);
        assert_eq!(usage.total_tokens, 1120);
    }

    #[test]
    fn stream_error_retryable_accepts_numeric_and_string_codes() {
        assert!(super::is_retryable_stream_error(
            Some(&serde_json::json!(429)),
            None
        ));
        assert!(super::is_retryable_stream_error(
            Some(&serde_json::json!("503")),
            None
        ));
        assert!(super::is_retryable_stream_error(
            None,
            Some("rate_limit_error")
        ));
        assert!(!super::is_retryable_stream_error(
            Some(&serde_json::json!(400)),
            Some("invalid_request_error")
        ));
    }

    #[tokio::test]
    async fn strip_leading_utf8_bom_handles_single_and_split_chunks() {
        use futures::StreamExt;
        let single = futures::stream::iter(vec![Ok::<_, ()>(vec![
            0xEF, 0xBB, 0xBF, b'd', b'a', b't', b'a',
        ])]);
        let collected: Vec<u8> = super::strip_leading_utf8_bom(single)
            .collect::<Vec<_>>()
            .await
            .into_iter()
            .flat_map(|r| r.unwrap())
            .collect();
        assert_eq!(collected, b"data");

        let split = futures::stream::iter(vec![
            Ok::<_, ()>(vec![0xEF, 0xBB]),
            Ok::<_, ()>(vec![0xBF, b'o', b'k']),
        ]);
        let collected: Vec<u8> = super::strip_leading_utf8_bom(split)
            .collect::<Vec<_>>()
            .await
            .into_iter()
            .flat_map(|r| r.unwrap())
            .collect();
        assert_eq!(collected, b"ok");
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
