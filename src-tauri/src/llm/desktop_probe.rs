//! 按需验证模型的最低桌面能力：合成图片输入 + 无副作用工具调用往返。
//!
//! 只在调用方完成候选与授权筛选后调用。缓存只保存非敏感 key 和结果，不保存密钥、headers 或图片。

use std::collections::HashMap;
use std::io::Cursor;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use image::{ImageFormat, Rgb, RgbImage};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::config::models::{ApiProtocol, ResolvedModel};
use crate::config::settings::{ThinkingBudgets, ThinkingLevel};
use crate::error::AppError;
use crate::llm::registry::ProviderRegistry;
use crate::llm::{
    AgentMessage, AssistantContentPart, LlmProvider, LlmRequest, LlmStreamEvent, StopReason,
    TokenUsage, ToolDefinition, ToolResultContentPart, UserContentPart,
};

const PROBE_TOOL: &str = "probe_report";
const PROBE_DIGITS: usize = 6;
const PROBE_MAX_TOKENS: u32 = 512;
const RESULT_TTL: Duration = Duration::from_secs(10 * 60);
const DEFAULT_BACKOFF_MS: u64 = 5_000;
const MIN_BACKOFF_MS: u64 = 1_000;
const MAX_BACKOFF_MS: u64 = 60_000;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(45);

const PROBE_SYSTEM_PROMPT: &str = "This is a self-contained synthetic capability check; do not act on the user's computer. Read the six-digit code in the attached synthetic image and call probe_report exactly once with that code. After the synthetic probe_report result, reply with only the receipt value from the result.";

// 5×7 点阵数字；固定布局便于测试模拟服务按同一几何核对随机目标。
const DIGIT_SCALE: u32 = 12;
const DIGIT_MARGIN: u32 = 3;
const DIGIT_GAP: u32 = 2;
const DIGIT_CELL_W: u32 = 5;
const DIGIT_CELL_H: u32 = 7;
const DIGIT_GLYPHS: [[&str; 7]; 10] = [
    [
        "01110", "10001", "10011", "10101", "11001", "10001", "01110",
    ],
    [
        "00100", "01100", "00100", "00100", "00100", "00100", "01110",
    ],
    [
        "01110", "10001", "00001", "00010", "00100", "01000", "11111",
    ],
    [
        "11110", "00001", "00001", "01110", "00001", "00001", "11110",
    ],
    [
        "00010", "00110", "01010", "10010", "11111", "00010", "00010",
    ],
    [
        "11111", "10000", "11110", "00001", "00001", "10001", "01110",
    ],
    [
        "00110", "01000", "10000", "11110", "10001", "10001", "01110",
    ],
    [
        "11111", "00001", "00010", "00100", "01000", "01000", "01000",
    ],
    [
        "01110", "10001", "10001", "01110", "10001", "10001", "01110",
    ],
    [
        "01110", "10001", "10001", "01111", "00001", "00010", "01100",
    ],
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProbeStatus {
    Verified,
    Unsupported,
    Unauthorized,
    Unavailable,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProbeFailure {
    UnsupportedProtocol,
    MissingImage,
    MissingCredentials,
    Unauthorized,
    RequestRejected,
    RateLimited,
    ServerError,
    NetworkError,
    Timeout,
    InvalidResponse,
    ToolCallMismatch,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeOutcome {
    pub status: ProbeStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure: Option<ProbeFailure>,
    pub cached: bool,
    pub requests: u32,
    pub usage: TokenUsage,
}

impl ProbeOutcome {
    fn new(status: ProbeStatus, failure: Option<ProbeFailure>) -> Self {
        Self {
            status,
            failure,
            cached: false,
            requests: 0,
            usage: TokenUsage::default(),
        }
    }
}

/// 缓存只保存配置和授权版本的摘要，不保留原始头、凭据或图像。
#[derive(Clone)]
pub struct ProbeTarget {
    model: ResolvedModel,
    api_key: Option<String>,
    key: [u8; 32],
}

impl ProbeTarget {
    /// 设置验证和任务选路必须使用同一份配置及授权指纹。
    pub(crate) fn configured(
        model: &ResolvedModel,
        key: Option<String>,
    ) -> crate::error::AppResult<Self> {
        let auth_version = crate::config::fingerprints::route(model, key.as_deref());
        let config_version = serde_json::to_string(&(
            model.desktop_profile,
            model.max_tokens,
            model.reasoning,
            &model.reasoning_levels,
            &model.compat,
        ))?;
        Ok(Self::new(model.clone(), key, config_version, auth_version))
    }

    pub fn new(
        model: ResolvedModel,
        api_key: Option<String>,
        config_version: impl Into<String>,
        auth_version: impl Into<String>,
    ) -> Self {
        let route = serde_json::to_vec(&(
            &model.provider,
            model.base_url.trim().trim_end_matches('/'),
            &model.id,
            model.api,
            config_version.into(),
            auth_version.into(),
        ))
        .unwrap();
        Self {
            model,
            api_key,
            key: Sha256::digest(route).into(),
        }
    }

    fn precheck(&self) -> Option<ProbeOutcome> {
        let (status, reason) = if self.model.api != ApiProtocol::OpenaiResponses {
            (ProbeStatus::Unsupported, ProbeFailure::UnsupportedProtocol)
        } else if !self.model.supports_image {
            (ProbeStatus::Unsupported, ProbeFailure::MissingImage)
        } else if self
            .api_key
            .as_deref()
            .unwrap_or_default()
            .trim()
            .is_empty()
            && self.model.auth_header != Some(false)
            && !is_local_base_url(&self.model.base_url)
        {
            (ProbeStatus::Unauthorized, ProbeFailure::MissingCredentials)
        } else {
            return None;
        };
        Some(ProbeOutcome::new(status, Some(reason)))
    }
}

impl std::fmt::Debug for ProbeTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProbeTarget")
            .field("provider", &self.model.provider)
            .field("model", &self.model.id)
            .finish_non_exhaustive()
    }
}

#[derive(Default)]
struct ProbeState {
    cache: HashMap<[u8; 32], (Instant, ProbeOutcome)>,
    gates: HashMap<[u8; 32], Arc<tokio::sync::Mutex<()>>>,
}

#[derive(Clone)]
pub struct DesktopProbe {
    state: Arc<Mutex<ProbeState>>,
    request_timeout: Duration,
    result_ttl: Duration,
}

impl Default for DesktopProbe {
    fn default() -> Self {
        Self {
            state: Default::default(),
            request_timeout: REQUEST_TIMEOUT,
            result_ttl: RESULT_TTL,
        }
    }
}

impl DesktopProbe {
    /// 不联网、不等待正在进行的验证、不刷新有效期。
    pub(crate) fn cached_status(&self, target: &ProbeTarget) -> Option<ProbeStatus> {
        if let Some(outcome) = target.precheck() {
            return Some(outcome.status);
        }
        self.state
            .lock()
            .unwrap()
            .cache
            .get(&target.key)
            .filter(|(until, _)| *until > Instant::now())
            .map(|(_, outcome)| outcome.status)
    }

    pub async fn verify(
        &self,
        registry: &ProviderRegistry,
        target: &ProbeTarget,
        cancel: CancellationToken,
    ) -> ProbeOutcome {
        self.run_cached(registry, target, cancel, false).await
    }

    /// 手动重测：清除已确认结果，但保留短退避，并继续与在途验证合并。
    pub async fn recheck(
        &self,
        registry: &ProviderRegistry,
        target: &ProbeTarget,
        cancel: CancellationToken,
    ) -> ProbeOutcome {
        self.run_cached(registry, target, cancel, true).await
    }

    async fn run_cached(
        &self,
        registry: &ProviderRegistry,
        target: &ProbeTarget,
        cancel: CancellationToken,
        force_recheck: bool,
    ) -> ProbeOutcome {
        let cancelled = || ProbeOutcome::new(ProbeStatus::Cancelled, None);
        if cancel.is_cancelled() {
            return cancelled();
        }
        if let Some(outcome) = target.precheck() {
            return outcome;
        }

        let key = target.key;
        // 相同目标只允许一组请求。等待者取消不打断持锁者；重测也复用在途结果。
        let gate = {
            let mut state = self.state.lock().unwrap();
            let now = Instant::now();
            state.cache.retain(|_, (until, _)| *until > now);
            state.gates.retain(|_, gate| Arc::strong_count(gate) > 1);
            if force_recheck
                && !state.gates.contains_key(&key)
                && state
                    .cache
                    .get(&key)
                    .is_some_and(|(_, o)| o.status != ProbeStatus::Unavailable)
            {
                state.cache.remove(&key);
            }
            state.gates.entry(key).or_default().clone()
        };
        let _guard = tokio::select! {
            biased;
            _ = cancel.cancelled() => return cancelled(),
            guard = gate.lock() => guard,
        };
        if let Some((until, previous)) = self.state.lock().unwrap().cache.get(&key) {
            if *until > Instant::now() {
                let mut hit = ProbeOutcome::new(previous.status, previous.failure);
                hit.cached = true;
                return hit;
            }
        }

        let started = Instant::now();
        let provider = registry.get(target.model.api);
        let mut outcome = cancelled();
        let result = roundtrip(
            provider.as_ref(),
            target,
            &cancel,
            self.request_timeout,
            &mut outcome,
        )
        .await;
        outcome.usage.duration_ms = Some(started.elapsed().as_millis() as u64);
        if cancel.is_cancelled() {
            return outcome;
        }
        let ttl = match result {
            Ok(()) => {
                outcome.status = ProbeStatus::Verified;
                self.result_ttl
            }
            Err(ProbeError::Cancelled) => return outcome,
            Err(ProbeError::Failed(status, failure, retry_after_ms)) => {
                outcome.status = status;
                outcome.failure = Some(failure);
                if status == ProbeStatus::Unavailable {
                    let ms = retry_after_ms.unwrap_or(DEFAULT_BACKOFF_MS);
                    Duration::from_millis(ms.clamp(MIN_BACKOFF_MS, MAX_BACKOFF_MS))
                } else {
                    self.result_ttl
                }
            }
        };
        self.state
            .lock()
            .unwrap()
            .cache
            .insert(key, (Instant::now() + ttl, outcome.clone()));
        outcome
    }
}

enum ProbeError {
    Cancelled,
    Failed(ProbeStatus, ProbeFailure, Option<u64>),
}

const MISMATCH: ProbeError = ProbeError::Failed(
    ProbeStatus::Unsupported,
    ProbeFailure::ToolCallMismatch,
    None,
);

async fn roundtrip(
    provider: &dyn LlmProvider,
    target: &ProbeTarget,
    cancel: &CancellationToken,
    timeout: Duration,
    outcome: &mut ProbeOutcome,
) -> Result<(), ProbeError> {
    let model = &target.model;
    let expected_code = random_digits(PROBE_DIGITS);
    let receipt = random_digits(PROBE_DIGITS);
    let user_message = AgentMessage::User {
        content: vec![
            UserContentPart::Text {
                text: "Read the code and call probe_report.".into(),
            },
            UserContentPart::Image {
                data: BASE64.encode(synthetic_probe_png(&expected_code)),
                mime_type: "image/png".into(),
            },
        ],
        timestamp: 0,
    };

    let request = |messages: Vec<AgentMessage>| LlmRequest {
        model: model.clone(),
        api_key: target.api_key.clone(),
        system_prompt: PROBE_SYSTEM_PROMPT.to_string(),
        messages,
        tools: vec![probe_tool()],
        thinking_level: ThinkingLevel::Off,
        thinking_budgets: ThinkingBudgets::default(),
        desktop_task: true,
        max_tokens_override: Some(model.max_tokens.clamp(1, PROBE_MAX_TOKENS)),
        extra_headers: HashMap::new(),
        session_id: None,
    };

    let first = run_round(
        provider,
        request(vec![user_message.clone()]),
        timeout,
        cancel,
        outcome,
    )
    .await?;
    let call = first.call.ok_or(MISMATCH)?;
    let arguments = serde_json::from_str::<Value>(&call.arguments).map_err(|_| MISMATCH)?;
    if first.stop != Some(StopReason::ToolUse)
        || !call.ended
        || arguments != json!({"code": expected_code})
    {
        return Err(MISMATCH);
    }
    let assistant_message = AgentMessage::Assistant {
        content: vec![AssistantContentPart::ToolCall {
            id: call.id.clone(),
            name: PROBE_TOOL.to_string(),
            arguments,
        }],
        api: model.api,
        provider: model.provider.clone(),
        model: model.id.clone(),
        usage: Some(first.usage),
        stop_reason: Some(StopReason::ToolUse),
        error_message: None,
        timestamp: 0,
    };
    let tool_result = AgentMessage::ToolResult {
        tool_call_id: call.id,
        tool_name: PROBE_TOOL.to_string(),
        content: vec![ToolResultContentPart::Text {
            text: json!({ "ok": true, "receipt": receipt }).to_string(),
        }],
        is_error: false,
        details: None,
        timestamp: 0,
    };
    let second = run_round(
        provider,
        request(vec![user_message, assistant_message, tool_result]),
        timeout,
        cancel,
        outcome,
    )
    .await?;
    if second.stop != Some(StopReason::Stop)
        || second.call.is_some()
        || second.text.trim() != receipt
    {
        return Err(MISMATCH);
    }
    Ok(())
}

struct ProbeCall {
    index: usize,
    id: String,
    arguments: String,
    ended: bool,
}

#[derive(Default)]
struct Round {
    call: Option<ProbeCall>,
    text: String,
    stop: Option<StopReason>,
    usage: TokenUsage,
}

/// 只识别一个无副作用调用。流与当前 future 同生存期，取消和超时直接丢弃 HTTP 请求。
async fn run_round(
    provider: &dyn LlmProvider,
    request: LlmRequest,
    timeout: Duration,
    cancel: &CancellationToken,
    outcome: &mut ProbeOutcome,
) -> Result<Round, ProbeError> {
    use ProbeError::{Cancelled, Failed};
    use ProbeStatus::{Unauthorized, Unavailable, Unsupported};
    let (tx, mut rx) = mpsc::unbounded_channel();
    let send = async {
        outcome.requests += 1;
        provider.stream(request, tx, cancel.clone()).await
    };
    tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(Cancelled),
        result = tokio::time::timeout(timeout, send) => {
            match result {
                Err(_) => return Err(Failed(Unavailable, ProbeFailure::Timeout, None)),
                Ok(Err(AppError::AuthMissing(_))) => return Err(Failed(Unauthorized, ProbeFailure::MissingCredentials, None)),
                Ok(Err(AppError::Aborted)) => return Err(Cancelled),
                Ok(Err(_)) => return Err(Failed(Unavailable, ProbeFailure::NetworkError, None)),
                Ok(Ok(())) => {}
            }
        }
    }
    let mut round = Round::default();
    // 工具不匹配仍需读取本轮终态，用量可能已产生。
    let mut invalid_call = false;
    while let Some(event) = rx.recv().await {
        match event {
            LlmStreamEvent::TextDelta { delta, .. } => round.text.push_str(&delta),
            LlmStreamEvent::ToolCallStart {
                content_index,
                id,
                name,
            } => {
                invalid_call |= round.call.is_some() || name != PROBE_TOOL || id.trim().is_empty();
                round.call = Some(ProbeCall {
                    index: content_index,
                    id,
                    arguments: String::new(),
                    ended: false,
                });
            }
            LlmStreamEvent::ToolCallArgsDelta {
                content_index,
                partial_json,
            } => match round.call.as_mut() {
                Some(call) if !call.ended && call.index == content_index => {
                    call.arguments.push_str(&partial_json);
                }
                _ => invalid_call = true,
            },
            LlmStreamEvent::ToolCallArgsSnapshot {
                content_index,
                json,
            } => match round.call.as_mut() {
                Some(call) if !call.ended && call.index == content_index => call.arguments = json,
                _ => invalid_call = true,
            },
            LlmStreamEvent::ToolCallEnd { content_index } => match round.call.as_mut() {
                Some(call) if !call.ended && call.index == content_index => call.ended = true,
                _ => invalid_call = true,
            },
            LlmStreamEvent::Usage(usage) => round.usage = usage,
            LlmStreamEvent::Done { stop_reason } => {
                add_usage(&mut outcome.usage, &round.usage);
                match stop_reason {
                    StopReason::Aborted => return Err(Cancelled),
                    StopReason::Length | StopReason::Error => {
                        return Err(Failed(Unsupported, ProbeFailure::InvalidResponse, None))
                    }
                    _ if invalid_call => return Err(MISMATCH),
                    StopReason::Stop | StopReason::ToolUse => round.stop = Some(stop_reason),
                }
                return Ok(round);
            }
            LlmStreamEvent::Error {
                retryable,
                retry_after_ms,
                ..
            } => {
                return Err(Failed(
                    if retryable { Unavailable } else { Unsupported },
                    ProbeFailure::InvalidResponse,
                    retry_after_ms,
                ));
            }
            LlmStreamEvent::HttpError {
                status,
                retryable,
                retry_after_ms,
                ..
            } => {
                let (status, failure) = match status {
                    401 | 403 => (Unauthorized, ProbeFailure::Unauthorized),
                    408 => (Unavailable, ProbeFailure::Timeout),
                    429 => (Unavailable, ProbeFailure::RateLimited),
                    500..=599 => (Unavailable, ProbeFailure::ServerError),
                    _ if retryable => (Unavailable, ProbeFailure::InvalidResponse),
                    _ => (Unsupported, ProbeFailure::RequestRejected),
                };
                return Err(Failed(status, failure, retry_after_ms));
            }
            _ => {}
        }
    }
    Err(Failed(Unavailable, ProbeFailure::InvalidResponse, None))
}

fn add_usage(total: &mut TokenUsage, usage: &TokenUsage) {
    total.input = total.input.saturating_add(usage.input);
    total.output = total.output.saturating_add(usage.output);
    total.cache_read = total.cache_read.saturating_add(usage.cache_read);
    total.cache_write = total.cache_write.saturating_add(usage.cache_write);
    total.total_tokens = total.total_tokens.saturating_add(usage.effective_total());
}

fn probe_tool() -> ToolDefinition {
    ToolDefinition {
        name: PROBE_TOOL.to_string(),
        description: "Report the six-digit code shown in the synthetic probe image. This is a capability check; it performs no real action.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": { "code": { "type": "string", "minLength": 6, "maxLength": 6 } },
            "required": ["code"],
            "additionalProperties": false
        }),
    }
}

fn is_local_base_url(base_url: &str) -> bool {
    let Ok(url) = url::Url::parse(base_url.trim()) else {
        return false;
    };
    matches!(
        url.host_str(),
        Some("localhost" | "127.0.0.1" | "::1" | "[::1]")
    )
}

fn random_digits(count: usize) -> String {
    uuid::Uuid::new_v4()
        .as_bytes()
        .iter()
        .take(count)
        .map(|b| char::from(b'0' + (b % 10)))
        .collect()
}

fn synthetic_probe_png(code: &str) -> Vec<u8> {
    let width = (2 * DIGIT_MARGIN
        + PROBE_DIGITS as u32 * DIGIT_CELL_W
        + (PROBE_DIGITS as u32 - 1) * DIGIT_GAP)
        * DIGIT_SCALE;
    let height = (2 * DIGIT_MARGIN + DIGIT_CELL_H) * DIGIT_SCALE;
    let mut image = RgbImage::from_pixel(width, height, Rgb([255, 255, 255]));
    for (digit_index, ch) in code.chars().take(PROBE_DIGITS).enumerate() {
        let Some(glyph) = ch.to_digit(10).and_then(|d| DIGIT_GLYPHS.get(d as usize)) else {
            continue;
        };
        let origin_x =
            (DIGIT_MARGIN + digit_index as u32 * (DIGIT_CELL_W + DIGIT_GAP)) * DIGIT_SCALE;
        let origin_y = DIGIT_MARGIN * DIGIT_SCALE;
        for (row, line) in glyph.iter().enumerate() {
            for (col, cell) in line.bytes().enumerate() {
                if cell != b'1' {
                    continue;
                }
                let x0 = origin_x + col as u32 * DIGIT_SCALE;
                let y0 = origin_y + row as u32 * DIGIT_SCALE;
                for y in y0..y0 + DIGIT_SCALE {
                    for x in x0..x0 + DIGIT_SCALE {
                        image.put_pixel(x, y, Rgb([0, 0, 0]));
                    }
                }
            }
        }
    }
    let mut cursor = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgb8(image)
        .write_to(&mut cursor, ImageFormat::Png)
        .expect("encode synthetic probe PNG");
    cursor.into_inner()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    struct MiniServer {
        base_url: String,
        hits: Arc<Mutex<u32>>,
        stop: CancellationToken,
        task: tokio::task::JoinHandle<()>,
    }

    impl Drop for MiniServer {
        fn drop(&mut self) {
            self.stop.cancel();
            self.task.abort();
        }
    }

    impl MiniServer {
        async fn completed_without_tool(delay: Duration) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let hits = Arc::new(Mutex::new(0u32));
            let stop = CancellationToken::new();
            let hits_ref = hits.clone();
            let stop_ref = stop.clone();
            let task = tokio::spawn(async move {
                loop {
                    let accepted = tokio::select! {
                        _ = stop_ref.cancelled() => break,
                        result = listener.accept() => result,
                    };
                    let Ok((mut socket, _)) = accepted else { break };
                    let hits_ref = hits_ref.clone();
                    tokio::spawn(async move {
                        let mut buf = vec![0u8; 64 * 1024];
                        let _ = socket.read(&mut buf).await;
                        *hits_ref.lock().unwrap_or_else(|e| e.into_inner()) += 1;
                        tokio::time::sleep(delay).await;
                        let body = format!(
                            "data: {}\n\n",
                            json!({"type":"response.completed","response":{"id":"r","status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}})
                        );
                        let response = format!(
                            "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = socket.write_all(response.as_bytes()).await;
                    });
                }
            });
            Self {
                base_url: format!("http://{addr}"),
                hits,
                stop,
                task,
            }
        }
    }

    fn model(base_url: &str) -> ResolvedModel {
        ResolvedModel {
            id: "gpt-6.1-terra".to_string(),
            name: "GPT-6.1 Terra".to_string(),
            provider: "probe-test".to_string(),
            api: ApiProtocol::OpenaiResponses,
            base_url: base_url.to_string(),
            reasoning: false,
            reasoning_levels: Vec::new(),
            supports_image: true,
            desktop_profile: Default::default(),
            context_window: 128_000,
            max_tokens: 4096,
            compaction_keep_recent_tokens: None,
            headers: HashMap::new(),
            cost: None,
            auth_header: Some(false),
            compat: None,
        }
    }

    #[tokio::test]
    async fn timeout_stops_request_and_short_backs_off() {
        let server = MiniServer::completed_without_tool(Duration::from_secs(5)).await;
        let probe = DesktopProbe {
            request_timeout: Duration::from_millis(80),
            ..Default::default()
        };
        let registry = ProviderRegistry::new();
        let target = ProbeTarget::new(model(&server.base_url), None, "cfg", "auth");
        let outcome = probe
            .verify(&registry, &target, CancellationToken::new())
            .await;
        assert_eq!(outcome.status, ProbeStatus::Unavailable);
        assert_eq!(outcome.failure, Some(ProbeFailure::Timeout));
        assert_eq!(outcome.requests, 1);
        assert!(!outcome.cached);
        let second = probe
            .verify(&registry, &target, CancellationToken::new())
            .await;
        assert!(second.cached, "timeout should enter short backoff cache");
        assert_eq!(second.failure, Some(ProbeFailure::Timeout));
        assert_eq!(second.requests, 0);
        assert_eq!(second.usage.input, 0);
        assert_eq!(*server.hits.lock().unwrap_or_else(|e| e.into_inner()), 1);
    }

    #[tokio::test]
    async fn negative_cache_expires_after_policy_ttl() {
        let server = MiniServer::completed_without_tool(Duration::ZERO).await;
        let probe = DesktopProbe {
            result_ttl: Duration::from_millis(40),
            ..Default::default()
        };
        let registry = ProviderRegistry::new();
        let target = ProbeTarget::new(model(&server.base_url), None, "cfg", "auth");
        let first = probe
            .verify(&registry, &target, CancellationToken::new())
            .await;
        assert_eq!(first.status, ProbeStatus::Unsupported);
        assert_eq!(first.failure, Some(ProbeFailure::ToolCallMismatch));
        assert_eq!(probe.cached_status(&target), Some(ProbeStatus::Unsupported));
        let second = probe
            .verify(&registry, &target, CancellationToken::new())
            .await;
        assert!(second.cached);
        assert_eq!(second.requests, 0);
        assert_eq!(second.usage.input, 0);
        assert_eq!(*server.hits.lock().unwrap_or_else(|e| e.into_inner()), 1);
        tokio::time::sleep(Duration::from_millis(80)).await;
        // 任务选路只查本地结论：过期后应回到未验证，不能自行触发收费验证。
        assert_eq!(probe.cached_status(&target), None);
        assert_eq!(*server.hits.lock().unwrap_or_else(|e| e.into_inner()), 1);
        let third = probe
            .verify(&registry, &target, CancellationToken::new())
            .await;
        assert!(!third.cached);
        assert_eq!(*server.hits.lock().unwrap_or_else(|e| e.into_inner()), 2);
    }
}
