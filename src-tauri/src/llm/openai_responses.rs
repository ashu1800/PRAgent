use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use async_trait::async_trait;
use eventsource_stream::Eventsource;
use futures::StreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::config::models::ApiProtocol;
use crate::error::{AppError, AppResult};
use crate::llm::{
    apply_inclusive_prompt_usage, fail_unless_stream, is_retryable_stream_error,
    sanitize_error_body, AgentMessage, AssistantContentPart, LlmProvider, LlmRequest,
    LlmStreamEvent, StopReason, TokenUsage, ToolResultContentPart, UserContentPart,
};

pub struct OpenAiResponsesProvider {
    client: reqwest::Client,
}

impl OpenAiResponsesProvider {
    pub fn new(client: reqwest::Client) -> Self {
        Self { client }
    }
}

#[async_trait]
impl LlmProvider for OpenAiResponsesProvider {
    async fn stream(
        &self,
        req: LlmRequest,
        tx: mpsc::UnboundedSender<LlmStreamEvent>,
        cancel: CancellationToken,
    ) -> AppResult<()> {
        let api_key = req.api_key.clone().unwrap_or_default();
        if api_key.is_empty() && req.model.auth_header != Some(false) {
            let is_local = req.model.base_url.contains("localhost")
                || req.model.base_url.contains("127.0.0.1");
            if !is_local {
                return Err(AppError::AuthMissing(req.model.provider.clone()));
            }
        }

        let endpoint = format!("{}/responses", req.model.base_url.trim_end_matches('/'));
        let (body, fingerprint) = build_responses_body_with_meta(&req);
        let req_started = Instant::now();
        let mut ttft_ms: Option<u64> = None;
        let prefix_diff = record_request_fingerprint(&fingerprint);
        tracing::debug!(
            target: "pragent::responses_cache",
            cache_key = ?fingerprint.cache_key,
            instructions_hash = %fingerprint.instructions_hash,
            tools_hash = %fingerprint.tools_hash,
            input_items = fingerprint.item_hashes.len(),
            prompt_chars = fingerprint.prompt_chars,
            replayed_reasoning = fingerprint.replayed_reasoning,
            dropped_reasoning = fingerprint.dropped_reasoning,
            store = fingerprint.store,
            prefix_change = prefix_diff.change,
            shared_items = prefix_diff.shared_items,
            prev_items = prefix_diff.prev_items,
            "Prepared OpenAI Responses request"
        );

        let mut builder = self
            .client
            .post(&endpoint)
            .header("content-type", "application/json");
        if !api_key.is_empty() && req.model.auth_header != Some(false) {
            builder = builder.header("authorization", format!("Bearer {api_key}"));
        }
        for (k, v) in &req.model.headers {
            builder = builder.header(k, v);
        }
        for (k, v) in &req.extra_headers {
            builder = builder.header(k, v);
        }

        let response = tokio::select! {
            _ = cancel.cancelled() => return Err(AppError::Aborted),
            res = builder.json(&super::request_body::RequestBody(&body)).send() => res.map_err(|e| AppError::Http(e.without_url()))?,
        };

        let Some(response) = fail_unless_stream(&tx, "OpenAI Responses", response).await else {
            return Ok(());
        };
        let _ = tx.send(LlmStreamEvent::Start);

        let mut stream = super::strip_leading_utf8_bom(response.bytes_stream()).eventsource();
        let mut usage = TokenUsage::default();
        let mut item_to_idx: HashMap<String, usize> = HashMap::new();
        let mut calls: HashMap<String, ResponseCall> = HashMap::new();
        let mut pending_ends = Vec::new();
        let mut unnamed_text_idx: Option<usize> = None;
        let mut unnamed_thinking_idx: Option<usize> = None;
        let mut thinking_stream_kind: HashMap<usize, &'static str> = HashMap::new();
        let mut emitted_thinking_delta: HashSet<usize> = HashSet::new();
        let mut next_idx: usize = 0;
        let mut saw_tool_call = false;

        loop {
            let next = tokio::select! {
                _ = cancel.cancelled() => return Err(AppError::Aborted),
                item = stream.next() => item,
            };
            let Some(item) = next else { break };
            let event = match item {
                Ok(ev) => ev,
                Err(e) => {
                    let _ = tx.send(LlmStreamEvent::Error {
                        message: format!("OpenAI Responses SSE error: {e}"),
                        retryable: true,
                        retry_after_ms: None,
                    });
                    return Ok(());
                }
            };

            if event.data.trim().is_empty() {
                continue;
            }
            if event.data.trim() == "[DONE]" {
                break;
            }
            let val: Value = match serde_json::from_str(&event.data) {
                Ok(v) => v,
                Err(_) => continue,
            };

            let ev_type = val
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or(event.event.as_str());

            match ev_type {
                "response.output_item.added" => {
                    if let Some(item_obj) = val.get("item") {
                        let item_id = item_obj
                            .get("id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let kind = item_obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        if kind == "function_call" {
                            let id = response_call_id(item_obj);
                            if !id.is_empty() {
                                saw_tool_call = true;
                                calls.entry(id.to_owned()).or_default().start(
                                    item_obj,
                                    &mut next_idx,
                                    &tx,
                                );
                            }
                            continue;
                        }
                        let idx = next_idx;
                        next_idx += 1;
                        if !item_id.is_empty() {
                            item_to_idx.insert(item_id, idx);
                        } else if kind == "reasoning" {
                            unnamed_thinking_idx = Some(idx);
                        } else if kind == "message" {
                            unnamed_text_idx = Some(idx);
                        }
                        if kind == "reasoning" {
                            let _ = tx.send(LlmStreamEvent::ThinkingStart { content_index: idx });
                        }
                    }
                }
                "response.output_text.delta" => {
                    let item_id = val.get("item_id").and_then(|v| v.as_str()).unwrap_or("");
                    let idx = if !item_id.is_empty() {
                        *item_to_idx.entry(item_id.to_string()).or_insert_with(|| {
                            let i = next_idx;
                            next_idx += 1;
                            i
                        })
                    } else {
                        *unnamed_text_idx.get_or_insert_with(|| {
                            let i = next_idx;
                            next_idx += 1;
                            i
                        })
                    };
                    if let Some(delta) = val.get("delta").and_then(|v| v.as_str()) {
                        if ttft_ms.is_none() && !delta.is_empty() {
                            ttft_ms = Some(req_started.elapsed().as_millis() as u64);
                        }
                        let _ = tx.send(LlmStreamEvent::TextDelta {
                            content_index: idx,
                            delta: delta.to_string(),
                        });
                    }
                }
                "response.reasoning_summary_text.delta"
                | "response.reasoning_text.delta"
                | "response.reasoning.delta" => {
                    let item_id = val.get("item_id").and_then(|v| v.as_str()).unwrap_or("");
                    let idx = resolve_thinking_idx(
                        item_id,
                        &mut item_to_idx,
                        &mut unnamed_thinking_idx,
                        &mut next_idx,
                        &tx,
                    );
                    let stream_kind = match ev_type {
                        "response.reasoning_summary_text.delta" => "summary",
                        "response.reasoning_text.delta" => "text",
                        _ => "raw",
                    };
                    let primary = *thinking_stream_kind.entry(idx).or_insert(stream_kind);
                    if primary == stream_kind {
                        if let Some(delta) = val.get("delta").and_then(|v| v.as_str()) {
                            if !delta.is_empty() {
                                emitted_thinking_delta.insert(idx);
                                let _ = tx.send(LlmStreamEvent::ThinkingDelta {
                                    content_index: idx,
                                    delta: delta.to_string(),
                                });
                            }
                        }
                    }
                }
                "response.reasoning_summary_text.done" | "response.reasoning_text.done" => {
                    let item_id = val.get("item_id").and_then(|v| v.as_str()).unwrap_or("");
                    let idx = resolve_thinking_idx(
                        item_id,
                        &mut item_to_idx,
                        &mut unnamed_thinking_idx,
                        &mut next_idx,
                        &tx,
                    );
                    if !emitted_thinking_delta.contains(&idx) {
                        if let Some(text) = val
                            .get("text")
                            .or_else(|| val.get("delta"))
                            .and_then(|v| v.as_str())
                        {
                            if !text.is_empty() {
                                emitted_thinking_delta.insert(idx);
                                let _ = tx.send(LlmStreamEvent::ThinkingDelta {
                                    content_index: idx,
                                    delta: text.to_string(),
                                });
                            }
                        }
                    }
                }
                "response.function_call_arguments.delta"
                | "response.function_call_arguments.done" => {
                    let item_id = val["item_id"].as_str().unwrap_or_default();
                    if item_id.is_empty() {
                        continue;
                    }
                    let call = calls.entry(item_id.to_owned()).or_default();
                    if ev_type == "response.function_call_arguments.done" {
                        call.snapshot(&val);
                    } else if let Some(delta) = val["delta"].as_str().filter(|s| !s.is_empty()) {
                        // 兼容中转按调用重置序号。不同序号的相同字符不能去重。
                        if val["sequence_number"]
                            .as_u64()
                            .is_some_and(|seq| !call.sequences.insert(seq))
                        {
                            continue;
                        }
                        if call.item_done && !call.finished {
                            // 保持结束边界：迟到的片段不能参与组装，能力探测也要能识别乱序。
                            call.finish(&tx);
                        }
                        if !call.finished {
                            call.buffer.push_str(delta);
                        }
                        if let Some(content_index) = call.index {
                            let _ = tx.send(LlmStreamEvent::ToolCallArgsDelta {
                                content_index,
                                partial_json: delta.to_owned(),
                            });
                        }
                    }
                }
                "response.output_item.done" => {
                    if let Some(item_obj) = val.get("item") {
                        let item_type = item_obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        let raw_item_id = item_obj.get("id").and_then(|v| v.as_str()).unwrap_or("");
                        if item_type == "function_call" {
                            let id = response_call_id(item_obj);
                            if id.is_empty() {
                                continue;
                            }
                            saw_tool_call = true;
                            let call = calls.entry(id.to_owned()).or_default();
                            call.start(item_obj, &mut next_idx, &tx);
                            if call.item_done {
                                continue;
                            }
                            call.item_done = true;
                            call.snapshot(item_obj);
                            // 完整分片仍在 item.done 时预览，只有缺失或损坏的参数需要等终态。
                            if call.arguments.is_some() || complete_arguments(&call.buffer) {
                                call.finish(&tx);
                            } else {
                                // 部分网关只在 response.completed.output 返回完整参数。
                                pending_ends.push(id.to_owned());
                            }
                        } else if item_type == "reasoning" {
                            let idx = if !raw_item_id.is_empty() {
                                item_to_idx.get(raw_item_id).copied()
                            } else {
                                unnamed_thinking_idx.take()
                            };
                            if let Some(idx) = idx {
                                if !emitted_thinking_delta.contains(&idx) {
                                    if let Some(fallback) = extract_reasoning_item_text(item_obj) {
                                        emitted_thinking_delta.insert(idx);
                                        let _ = tx.send(LlmStreamEvent::ThinkingDelta {
                                            content_index: idx,
                                            delta: fallback,
                                        });
                                    }
                                }
                                if let Ok(signature) = serde_json::to_string(item_obj) {
                                    let _ = tx.send(LlmStreamEvent::ThinkingSignature {
                                        content_index: idx,
                                        signature,
                                    });
                                }
                            }
                        }
                    }
                }
                "response.completed" | "response.incomplete" => {
                    if let Some(u) = val.pointer("/response/usage") {
                        let raw_in = u.get("input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                        let output = u.get("output_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                        let cached = u
                            .pointer("/input_tokens_details/cached_tokens")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(0);
                        let total = u.get("total_tokens").and_then(|v| v.as_u64());
                        apply_inclusive_prompt_usage(&mut usage, raw_in, output, cached, total);
                        if let Some((kind, message)) = report_responses_cache_telemetry(
                            &fingerprint,
                            &prefix_diff,
                            raw_in,
                            cached,
                            output,
                            ttft_ms,
                        ) {
                            let _ = tx.send(LlmStreamEvent::CacheWarning {
                                kind: kind.to_string(),
                                message,
                            });
                        }
                    }
                    let incomplete = val
                        .pointer("/response/incomplete_details/reason")
                        .and_then(|v| v.as_str());
                    let stop_reason = if ev_type == "response.incomplete"
                        || incomplete == Some("max_output_tokens")
                    {
                        StopReason::Length
                    } else if saw_tool_call {
                        StopReason::ToolUse
                    } else {
                        StopReason::Stop
                    };
                    if !pending_ends.is_empty() && stop_reason == StopReason::ToolUse {
                        if let Some(output) =
                            val.pointer("/response/output").and_then(Value::as_array)
                        {
                            for item in output.iter().filter(|item| item["type"] == "function_call")
                            {
                                if let Some(call) = calls.get_mut(response_call_id(item)) {
                                    call.snapshot(item);
                                }
                            }
                        }
                    }
                    // 仅补全已收到 output_item.done 的调用，不从终态创建工具。
                    for id in pending_ends {
                        if let Some(call) = calls.get_mut(&id) {
                            call.finish(&tx);
                        }
                    }
                    let _ = tx.send(LlmStreamEvent::Usage(usage.clone()));
                    let _ = tx.send(LlmStreamEvent::Done {
                        stop_reason: stop_reason.clone(),
                    });
                    return Ok(());
                }
                "response.failed" | "error" => {
                    let msg = sanitize_error_body(
                        val.pointer("/response/error/message")
                            .or_else(|| val.pointer("/error/message"))
                            .or_else(|| val.get("message"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("OpenAI Responses error"),
                    );
                    let code = val
                        .pointer("/response/error/code")
                        .or_else(|| val.pointer("/error/code"));
                    let err_type = val
                        .pointer("/response/error/type")
                        .or_else(|| val.pointer("/error/type"))
                        .and_then(|v| v.as_str());
                    let retryable = is_retryable_stream_error(code, err_type);
                    let _ = tx.send(LlmStreamEvent::Error {
                        message: msg,
                        retryable,
                        retry_after_ms: None,
                    });
                    return Ok(());
                }
                _ => {}
            }
        }

        let _ = tx.send(LlmStreamEvent::Error {
            message: "OpenAI Responses stream ended unexpectedly before completion".to_string(),
            retryable: true,
            retry_after_ms: None,
        });
        Ok(())
    }
}

fn response_call_id(item: &Value) -> &str {
    item["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| item["call_id"].as_str())
        .unwrap_or_default()
}

fn complete_arguments(json: &str) -> bool {
    json.trim_start().starts_with('{') && serde_json::from_str::<Value>(json).is_ok()
}

#[derive(Default)]
struct ResponseCall {
    index: Option<usize>,
    sequences: HashSet<u64>,
    buffer: String,
    arguments: Option<String>,
    invalid_snapshot: Option<String>,
    item_done: bool,
    finished: bool,
}

impl ResponseCall {
    fn start(
        &mut self,
        item: &Value,
        next: &mut usize,
        tx: &mpsc::UnboundedSender<LlmStreamEvent>,
    ) {
        if self.index.is_some() {
            return;
        }
        let content_index = *next;
        *next += 1;
        self.index = Some(content_index);
        let _ = tx.send(LlmStreamEvent::ToolCallStart {
            content_index,
            id: item["call_id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| response_call_id(item))
                .to_owned(),
            name: item["name"].as_str().unwrap_or_default().to_owned(),
        });
        // 中转可能延迟或省略 added，收到带名称的 item 后再转发先到的片段。
        if !self.buffer.is_empty() {
            let _ = tx.send(LlmStreamEvent::ToolCallArgsDelta {
                content_index,
                partial_json: self.buffer.clone(),
            });
        }
    }

    fn snapshot(&mut self, event: &Value) {
        if self.finished {
            return;
        }
        let Some(args) = event["arguments"].as_str().filter(|s| !s.trim().is_empty()) else {
            return;
        };
        if self.arguments.as_deref() == Some(args) {
            return;
        }
        if complete_arguments(args) {
            self.arguments = Some(args.to_owned());
        } else if self.buffer.trim().is_empty() && self.arguments.is_none() {
            // 只有损坏的快照时不能把缺失的参数当作合法的 {} 执行。
            self.invalid_snapshot = Some(args.to_owned());
        }
    }

    fn finish(&mut self, tx: &mpsc::UnboundedSender<LlmStreamEvent>) {
        let Some(content_index) = self.index else {
            return;
        };
        if self.finished {
            return;
        }
        self.finished = true;
        if self.buffer.trim().is_empty() && self.arguments.is_none() {
            self.arguments = self.invalid_snapshot.take();
        }
        if let Some(json) = self.arguments.take().filter(|json| *json != self.buffer) {
            let _ = tx.send(LlmStreamEvent::ToolCallArgsSnapshot {
                content_index,
                json,
            });
        }
        self.buffer = String::new();
        let _ = tx.send(LlmStreamEvent::ToolCallEnd { content_index });
    }
}

fn resolve_thinking_idx(
    item_id: &str,
    item_to_idx: &mut HashMap<String, usize>,
    unnamed_thinking_idx: &mut Option<usize>,
    next_idx: &mut usize,
    tx: &mpsc::UnboundedSender<LlmStreamEvent>,
) -> usize {
    if !item_id.is_empty() {
        *item_to_idx.entry(item_id.to_string()).or_insert_with(|| {
            let i = *next_idx;
            *next_idx += 1;
            let _ = tx.send(LlmStreamEvent::ThinkingStart { content_index: i });
            i
        })
    } else {
        *unnamed_thinking_idx.get_or_insert_with(|| {
            let i = *next_idx;
            *next_idx += 1;
            let _ = tx.send(LlmStreamEvent::ThinkingStart { content_index: i });
            i
        })
    }
}

fn extract_reasoning_item_text(item: &Value) -> Option<String> {
    let mut parts = Vec::new();
    for field in ["content", "summary"] {
        if let Some(arr) = item.get(field).and_then(|v| v.as_array()) {
            for entry in arr {
                if let Some(text) = entry.get("text").and_then(|v| v.as_str()) {
                    if !text.is_empty() {
                        parts.push(text);
                    }
                }
            }
            if !parts.is_empty() {
                return Some(parts.join("\n"));
            }
        }
    }
    None
}

const MAX_PROMPT_CACHE_KEY_LEN: usize = 64;
const MAX_TELEMETRY_KEYS: usize = 64;

/// 规范化 `prompt_cache_key`：保留合规的短 ASCII key（如 UUID 及 `{uuid}-{short_id}`），
/// 超长或含非 ASCII 字符时折叠为确定性的 59 字符 SHA-256 前缀键。
pub(crate) fn normalize_prompt_cache_key(raw: &str) -> String {
    if raw.len() <= MAX_PROMPT_CACHE_KEY_LEN && raw.is_ascii() {
        return raw.to_string();
    }
    let digest = format!("{:x}", Sha256::digest(raw.as_bytes()));
    format!("pk-{}", &digest[..56])
}

struct ResponsesPrefixFingerprint {
    cache_key: Option<String>,
    instructions_hash: String,
    tools_hash: String,
    item_hashes: Vec<String>,
    prompt_chars: usize,
    replayed_reasoning: usize,
    dropped_reasoning: usize,
    store: bool,
}

struct PrefixDiff {
    change: &'static str,
    shared_items: usize,
    prev_items: usize,
    prev_chars_per_token: Option<f64>,
}

struct LastResponsesTelemetry {
    instructions_hash: String,
    tools_hash: String,
    item_hashes: Vec<String>,
    last_chars_per_token: Option<f64>,
    last_prompt_tokens: u64,
    order: u64,
}

#[derive(Default)]
struct TelemetryStore {
    entries: HashMap<String, LastResponsesTelemetry>,
    seq: u64,
}

fn telemetry_store() -> &'static Mutex<TelemetryStore> {
    static STORE: OnceLock<Mutex<TelemetryStore>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(TelemetryStore::default()))
}

fn short_hash(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(12);
    for byte in &digest[..6] {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn record_request_fingerprint(fp: &ResponsesPrefixFingerprint) -> PrefixDiff {
    let Some(key) = fp.cache_key.as_deref() else {
        return PrefixDiff {
            change: "no_key",
            shared_items: 0,
            prev_items: 0,
            prev_chars_per_token: None,
        };
    };
    let mut store = telemetry_store()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let diff = if let Some(prev) = store.entries.get(key) {
        let shared = prev
            .item_hashes
            .iter()
            .zip(&fp.item_hashes)
            .take_while(|(a, b)| a == b)
            .count();
        let change = if prev.instructions_hash != fp.instructions_hash {
            "instructions"
        } else if prev.tools_hash != fp.tools_hash {
            "tools"
        } else if shared < prev.item_hashes.len() {
            "input_prefix"
        } else {
            "none"
        };
        PrefixDiff {
            change,
            shared_items: shared,
            prev_items: prev.item_hashes.len(),
            prev_chars_per_token: prev.last_chars_per_token,
        }
    } else {
        PrefixDiff {
            change: "first",
            shared_items: 0,
            prev_items: 0,
            prev_chars_per_token: None,
        }
    };
    store.seq = store.seq.wrapping_add(1);
    let order = store.seq;
    let prev_ratio = store
        .entries
        .get(key)
        .and_then(|prev| prev.last_chars_per_token);
    let prev_prompt_tokens = store
        .entries
        .get(key)
        .map_or(0, |prev| prev.last_prompt_tokens);
    if store.entries.len() >= MAX_TELEMETRY_KEYS && !store.entries.contains_key(key) {
        if let Some(oldest) = store
            .entries
            .iter()
            .min_by_key(|(_, entry)| entry.order)
            .map(|(k, _)| k.clone())
        {
            store.entries.remove(&oldest);
        }
    }
    store.entries.insert(
        key.to_string(),
        LastResponsesTelemetry {
            instructions_hash: fp.instructions_hash.clone(),
            tools_hash: fp.tools_hash.clone(),
            item_hashes: fp.item_hashes.clone(),
            last_chars_per_token: prev_ratio,
            last_prompt_tokens: prev_prompt_tokens,
            order,
        },
    );
    diff
}

fn report_responses_cache_telemetry(
    fp: &ResponsesPrefixFingerprint,
    diff: &PrefixDiff,
    input_tokens: u64,
    cached_tokens: u64,
    output_tokens: u64,
    ttft_ms: Option<u64>,
) -> Option<(&'static str, String)> {
    let hit_pct = if input_tokens > 0 {
        (cached_tokens as f64 / input_tokens as f64) * 100.0
    } else {
        0.0
    };
    let chars_per_token = if input_tokens > 0 {
        Some(fp.prompt_chars as f64 / input_tokens as f64)
    } else {
        None
    };
    let block_aligned = cached_tokens == 0 || cached_tokens.is_multiple_of(128);
    let mut prev_tokens = 0u64;
    if let Some(key) = fp.cache_key.as_deref() {
        let mut store = telemetry_store()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(entry) = store.entries.get_mut(key) {
            prev_tokens = entry.last_prompt_tokens;
            if input_tokens >= 1024 {
                entry.last_chars_per_token = chars_per_token;
                entry.last_prompt_tokens = input_tokens;
            }
        }
    }
    tracing::debug!(
        target: "pragent::responses_cache",
        cache_key = ?fp.cache_key,
        prefix_change = diff.change,
        shared_items = diff.shared_items,
        prev_items = diff.prev_items,
        input_tokens,
        cached_tokens,
        output_tokens,
        cache_hit_pct = format!("{hit_pct:.1}"),
        block_aligned,
        chars_per_token = ?chars_per_token.map(|v| format!("{v:.2}")),
        ttft_ms = ?ttft_ms,
        replayed_reasoning = fp.replayed_reasoning,
        dropped_reasoning = fp.dropped_reasoning,
        "OpenAI Responses cache telemetry"
    );
    if diff.change == "none" && diff.prev_items > 0 && input_tokens >= 1024 && cached_tokens == 0 {
        tracing::warn!(
            target: "pragent::responses_cache",
            cache_key = ?fp.cache_key,
            input_tokens,
            ttft_ms = ?ttft_ms,
            "Responses prefix matched previous request byte-for-byte, but upstream returned cached_tokens=0 (possible shard miss, TTL expiry, or relay stripping usage)"
        );
        return Some((
            "zero_cache_unchanged_prefix",
            format!("input_tokens={input_tokens}, cached_tokens=0"),
        ));
    }
    if let (Some(prev), Some(now)) = (diff.prev_chars_per_token, chars_per_token) {
        if input_tokens >= 4096
            && prev_tokens >= 4096
            && prev > 0.0
            && now > 0.0
            && (now / prev > 1.35 || prev / now > 1.35)
        {
            tracing::warn!(
                target: "pragent::responses_cache",
                cache_key = ?fp.cache_key,
                prev_chars_per_token = format!("{prev:.2}"),
                chars_per_token = format!("{now:.2}"),
                input_tokens,
                cached_tokens,
                "Abrupt tokenizer ratio shift detected on Responses endpoint (possible heterogeneous upstream channel switching)"
            );
            return Some((
                "tokenizer_ratio_shift",
                format!("chars/token {prev:.2} -> {now:.2} (input_tokens={input_tokens})"),
            ));
        }
    }
    None
}

pub fn build_responses_body(req: &LlmRequest) -> Value {
    build_responses_body_with_meta(req).0
}

fn build_responses_body_with_meta(req: &LlmRequest) -> (Value, ResponsesPrefixFingerprint) {
    let store = req
        .model
        .compat
        .as_ref()
        .and_then(|c| c.supports_store)
        .unwrap_or(false);
    let mut input: Vec<Value> = Vec::new();
    let mut replayed_reasoning = 0usize;
    let mut dropped_reasoning = 0usize;
    for msg in &req.messages {
        match msg {
            AgentMessage::User { content, .. } => {
                let parts: Vec<Value> = content
                    .iter()
                    .map(|p| match p {
                        UserContentPart::Text { text } => {
                            json!({ "type": "input_text", "text": text })
                        }
                        UserContentPart::Image { data, mime_type } => json!({
                            "type": "input_image",
                            "image_url": format!("data:{mime_type};base64,{data}")
                        }),
                    })
                    .collect();
                input.push(json!({ "role": "user", "content": parts }));
            }
            AgentMessage::Assistant { content, api, .. } => {
                let mut text_parts: Vec<Value> = Vec::new();
                for p in content {
                    match p {
                        AssistantContentPart::Text { text } if !text.is_empty() => {
                            text_parts.push(json!({ "type": "output_text", "text": text }));
                        }
                        // Only replay reasoning items this protocol itself produced.
                        // In stateless mode (`store: false`), skip placeholder items that lack
                        // `encrypted_content` (e.g. chat-to-responses relay stubs).
                        AssistantContentPart::Thinking {
                            thinking_signature: Some(sig),
                            ..
                        } if !sig.is_empty() && *api == ApiProtocol::OpenaiResponses => {
                            if let Ok(item) = serde_json::from_str::<Value>(sig) {
                                if item.get("type").and_then(|v| v.as_str()) == Some("reasoning") {
                                    let has_encrypted = item
                                        .get("encrypted_content")
                                        .and_then(Value::as_str)
                                        .is_some_and(|s| !s.is_empty());
                                    if !store && !has_encrypted {
                                        dropped_reasoning += 1;
                                        continue;
                                    }
                                    if !text_parts.is_empty() {
                                        input.push(json!({
                                            "role": "assistant",
                                            "content": std::mem::take(&mut text_parts)
                                        }));
                                    }
                                    replayed_reasoning += 1;
                                    input.push(item);
                                }
                            }
                        }
                        AssistantContentPart::ToolCall {
                            id,
                            name,
                            arguments,
                        } => {
                            if !text_parts.is_empty() {
                                input.push(json!({
                                    "role": "assistant",
                                    "content": std::mem::take(&mut text_parts)
                                }));
                            }
                            input.push(json!({
                                "type": "function_call",
                                "call_id": id,
                                "name": name,
                                "arguments": serde_json::to_string(arguments).unwrap_or_else(|_| "{}".to_string())
                            }));
                        }
                        _ => {}
                    }
                }
                if !text_parts.is_empty() {
                    input.push(json!({ "role": "assistant", "content": text_parts }));
                }
            }
            AgentMessage::ToolResult {
                tool_call_id,
                content,
                ..
            } => {
                let mut output_items: Vec<Value> = Vec::new();
                let mut text_parts: Vec<String> = Vec::new();
                for p in content {
                    match p {
                        ToolResultContentPart::Text { text } => text_parts.push(text.clone()),
                        ToolResultContentPart::Image { data, mime_type } => {
                            output_items.push(json!({
                                "type": "input_image",
                                "image_url": format!("data:{mime_type};base64,{data}")
                            }));
                        }
                    }
                }
                let text = text_parts.join("\n");
                let output = if output_items.is_empty() {
                    json!(text)
                } else {
                    let mut items = vec![json!({ "type": "input_text", "text": text })];
                    items.extend(output_items);
                    json!(items)
                };
                input.push(json!({
                    "type": "function_call_output",
                    "call_id": tool_call_id,
                    "output": output
                }));
            }
        }
    }

    let instructions_hash = short_hash(req.system_prompt.as_bytes());
    let mut prompt_chars = req.system_prompt.len();
    let item_hashes: Vec<String> = input
        .iter()
        .map(|item| {
            let serialized = serde_json::to_string(item).unwrap_or_default();
            prompt_chars = prompt_chars.saturating_add(serialized.len());
            short_hash(serialized.as_bytes())
        })
        .collect();

    let mut body = json!({
        "model": req.model.id,
        "instructions": req.system_prompt,
        "input": input,
        "max_output_tokens": req.max_tokens_override.unwrap_or(req.model.max_tokens),
        "stream": true
    });

    let tools_hash = if !req.tools.is_empty() {
        let tools_json: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                json!({
                    "type": "function",
                    "name": t.name,
                    "description": t.description,
                    "parameters": t.parameters
                })
            })
            .collect();
        let tools_bytes = serde_json::to_vec(&tools_json).unwrap_or_default();
        prompt_chars = prompt_chars.saturating_add(tools_bytes.len());
        let hash = short_hash(&tools_bytes);
        if let Some(obj) = body.as_object_mut() {
            obj.insert("tools".to_string(), Value::Array(tools_json));
        }
        hash
    } else {
        short_hash(b"[]")
    };

    if let Some(effort) = req.reasoning_effort() {
        if let Some(obj) = body.as_object_mut() {
            obj.insert(
                "reasoning".to_string(),
                json!({ "effort": effort, "summary": "auto" }),
            );
        }
    }

    if let Some(obj) = body.as_object_mut() {
        obj.insert("store".to_string(), json!(store));
        if req.model.reasoning {
            obj.insert(
                "include".to_string(),
                json!(["reasoning.encrypted_content"]),
            );
        }
    }

    let cache_key = req
        .session_id
        .as_deref()
        .filter(|sid| !sid.is_empty())
        .map(normalize_prompt_cache_key);
    if let Some(ref key) = cache_key {
        if let Some(obj) = body.as_object_mut() {
            obj.insert("prompt_cache_key".to_string(), json!(key));
        }
    }

    if let Some(retention) = resolve_prompt_cache_retention(req) {
        if let Some(obj) = body.as_object_mut() {
            obj.insert("prompt_cache_retention".to_string(), json!(retention));
        }
    }

    (
        body,
        ResponsesPrefixFingerprint {
            cache_key,
            instructions_hash,
            tools_hash,
            item_hashes,
            prompt_chars,
            replayed_reasoning,
            dropped_reasoning,
            store,
        },
    )
}

fn resolve_prompt_cache_retention(req: &LlmRequest) -> Option<String> {
    if let Some(explicit) = req
        .model
        .compat
        .as_ref()
        .and_then(|c| c.prompt_cache_retention.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if matches!(
            explicit.to_ascii_lowercase().as_str(),
            "off" | "none" | "false"
        ) {
            return None;
        }
        return Some(explicit.to_string());
    }
    let is_openai = req.model.provider == "openai" || req.model.base_url.contains("api.openai.com");
    if !is_openai {
        return None;
    }
    let id = req.model.id.to_ascii_lowercase();
    if id.starts_with("gpt-5")
        || id.starts_with("gpt-4.1")
        || id.starts_with("o3")
        || id.starts_with("o4")
    {
        Some("24h".to_string())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::extract_reasoning_item_text;
    use serde_json::json;

    #[test]
    fn desktop_responses_uses_lowest_declared_effort_and_chat_is_unchanged() {
        use super::build_responses_body;
        use crate::config::models::ApiProtocol;
        use crate::config::settings::ThinkingLevel;
        use crate::llm::test_support::request;

        let mut req = request(
            "openai",
            "https://api.openai.com/v1",
            "gpt-5.2",
            true,
            &[("low", "low"), ("medium", "medium"), ("high", "high")],
        );
        req.model.api = ApiProtocol::OpenaiResponses;
        req.desktop_task = true;
        assert_eq!(
            build_responses_body(&req)["reasoning"]["effort"],
            json!("low")
        );
        req.thinking_level = ThinkingLevel::High;
        assert_eq!(
            build_responses_body(&req)["reasoning"]["effort"],
            json!("low"),
            "desktop_task must ignore the chat thinking level"
        );
        req.desktop_task = false;
        assert_eq!(
            build_responses_body(&req)["reasoning"]["effort"],
            json!("high")
        );
        req.desktop_task = true;
        req.model.reasoning_levels.clear();
        assert!(build_responses_body(&req).get("reasoning").is_none());
    }

    #[test]
    fn open_skydive_style_body_keeps_images_in_user_content_and_disables_storage() {
        use super::build_responses_body;
        use crate::config::models::ApiProtocol;
        use crate::llm::test_support::request;
        use crate::llm::{AgentMessage, ToolDefinition, UserContentPart};

        let mut req = request(
            "openai",
            "https://api.openai.com/v1",
            "gpt-6.1-terra",
            false,
            &[],
        );
        req.model.api = ApiProtocol::OpenaiResponses;
        req.system_prompt = "Operate the selected window.".into();
        req.messages = vec![AgentMessage::User {
            content: vec![
                UserContentPart::Text {
                    text: "Inspect the current window.".into(),
                },
                UserContentPart::Image {
                    data: "encoded-frame".into(),
                    mime_type: "image/jpeg".into(),
                },
            ],
            timestamp: 0,
        }];
        req.tools = vec![ToolDefinition {
            name: "computer_windows".into(),
            description: "List windows".into(),
            parameters: json!({"type":"object","properties":{}}),
        }];

        let body = build_responses_body(&req);
        assert_eq!(body["model"], "gpt-6.1-terra");
        assert_eq!(body["stream"], true);
        assert_eq!(body["store"], false);
        assert_eq!(body["instructions"], "Operate the selected window.");
        assert_eq!(body["input"][0]["role"], "user");
        assert_eq!(body["input"][0]["content"][0]["type"], "input_text");
        assert_eq!(
            body["input"][0]["content"][1]["image_url"],
            "data:image/jpeg;base64,encoded-frame"
        );
        assert_eq!(body["tools"][0]["type"], "function");
        assert_eq!(body["tools"][0]["name"], "computer_windows");
    }

    #[test]
    fn extracts_reasoning_text_from_done_item_content_or_summary() {
        let with_content = json!({
            "type": "reasoning",
            "content": [
                { "type": "reasoning_text", "text": "line 1" },
                { "type": "reasoning_text", "text": "line 2" }
            ]
        });
        assert_eq!(
            extract_reasoning_item_text(&with_content).as_deref(),
            Some("line 1\nline 2")
        );

        let with_summary = json!({
            "type": "reasoning",
            "summary": [{ "type": "summary_text", "text": "summary step" }]
        });
        assert_eq!(
            extract_reasoning_item_text(&with_summary).as_deref(),
            Some("summary step")
        );
    }

    #[test]
    fn normalizes_prompt_cache_key_length_and_charset() {
        use super::normalize_prompt_cache_key;

        let uuid = "f6c77c8c-8ec4-4cce-9095-bb85afc917a9";
        assert_eq!(normalize_prompt_cache_key(uuid), uuid);

        let scoped = format!("{uuid}-abcd1234ef56");
        assert_eq!(scoped.len(), 49);
        assert_eq!(normalize_prompt_cache_key(&scoped), scoped);

        let exact_64 = "a".repeat(64);
        assert_eq!(normalize_prompt_cache_key(&exact_64), exact_64);

        let over_64 = "b".repeat(65);
        let folded = normalize_prompt_cache_key(&over_64);
        assert_eq!(folded.len(), 59);
        assert!(folded.starts_with("pk-"));
        assert!(folded.is_ascii());
        assert_eq!(folded, normalize_prompt_cache_key(&over_64));

        let non_ascii = "会话-cache-key";
        let folded_unicode = normalize_prompt_cache_key(non_ascii);
        assert_eq!(folded_unicode.len(), 59);
        assert!(folded_unicode.starts_with("pk-"));
        assert!(folded_unicode.is_ascii());
        assert_ne!(folded_unicode, folded);
    }

    #[test]
    fn filters_unencrypted_reasoning_placeholders_only_when_stateless() {
        use super::build_responses_body_with_meta;
        use crate::config::models::{ApiProtocol, OpenAiCompat};
        use crate::llm::test_support::request;
        use crate::llm::{AgentMessage, AssistantContentPart, StopReason, TokenUsage};

        let placeholder = json!({
            "id": "rs_resp_chatcmpl-ft_1",
            "type": "reasoning",
            "summary": [{ "type": "summary_text", "text": "仍在推理中，请稍候…" }]
        });
        let empty_encrypted = json!({
            "id": "rs_empty",
            "type": "reasoning",
            "encrypted_content": "",
            "summary": []
        });
        let valid_encrypted = json!({
            "id": "rs_real_1",
            "type": "reasoning",
            "encrypted_content": "opaque-encrypted-blob",
            "summary": [{ "type": "summary_text", "text": "checked" }]
        });

        let mut req = request(
            "custom",
            "https://relay.example.com/v1",
            "gpt-6.3-astra",
            true,
            &[],
        );
        req.model.api = ApiProtocol::OpenaiResponses;
        req.messages = vec![AgentMessage::Assistant {
            content: vec![
                AssistantContentPart::Thinking {
                    thinking: "stub".into(),
                    thinking_signature: Some(placeholder.to_string()),
                },
                AssistantContentPart::Thinking {
                    thinking: "empty".into(),
                    thinking_signature: Some(empty_encrypted.to_string()),
                },
                AssistantContentPart::Thinking {
                    thinking: "real".into(),
                    thinking_signature: Some(valid_encrypted.to_string()),
                },
                AssistantContentPart::Text {
                    text: "done".into(),
                },
            ],
            api: ApiProtocol::OpenaiResponses,
            provider: "custom".into(),
            model: "gpt-6.3-astra".into(),
            usage: Some(TokenUsage::default()),
            stop_reason: Some(StopReason::Stop),
            error_message: None,
            timestamp: 0,
        }];

        let (stateless_body, stateless_fp) = build_responses_body_with_meta(&req);
        let stateless_input = stateless_body["input"].as_array().unwrap();
        assert_eq!(stateless_fp.dropped_reasoning, 2);
        assert_eq!(stateless_fp.replayed_reasoning, 1);
        assert_eq!(stateless_input[0]["id"], "rs_real_1");
        assert_eq!(stateless_input[1]["role"], "assistant");

        req.model.compat = Some(OpenAiCompat {
            supports_store: Some(true),
            ..OpenAiCompat::default()
        });
        let (stored_body, stored_fp) = build_responses_body_with_meta(&req);
        let stored_input = stored_body["input"].as_array().unwrap();
        assert_eq!(stored_fp.dropped_reasoning, 0);
        assert_eq!(stored_fp.replayed_reasoning, 3);
        assert_eq!(stored_input.len(), 4);
    }

    #[test]
    fn records_prefix_fingerprint_change_reasons() {
        use super::{record_request_fingerprint, ResponsesPrefixFingerprint};

        let key = format!("test-fp-{}", uuid::Uuid::new_v4());
        let make = |cache_key: Option<String>, instructions: &str, tools: &str, items: &[&str]| {
            ResponsesPrefixFingerprint {
                cache_key,
                instructions_hash: instructions.into(),
                tools_hash: tools.into(),
                item_hashes: items.iter().map(|s| (*s).to_string()).collect(),
                prompt_chars: 2048,
                replayed_reasoning: 0,
                dropped_reasoning: 0,
                store: false,
            }
        };

        assert_eq!(
            record_request_fingerprint(&make(None, "i1", "t1", &["a"])).change,
            "no_key"
        );
        assert_eq!(
            record_request_fingerprint(&make(Some(key.clone()), "i1", "t1", &["a"])).change,
            "first"
        );
        let appended =
            record_request_fingerprint(&make(Some(key.clone()), "i1", "t1", &["a", "b"]));
        assert_eq!(appended.change, "none");
        assert_eq!(appended.shared_items, 1);
        assert_eq!(appended.prev_items, 1);

        let mutated = record_request_fingerprint(&make(Some(key.clone()), "i1", "t1", &["a", "c"]));
        assert_eq!(mutated.change, "input_prefix");
        assert_eq!(mutated.shared_items, 1);
        assert_eq!(mutated.prev_items, 2);

        assert_eq!(
            record_request_fingerprint(&make(Some(key.clone()), "i1", "t2", &["a", "c"])).change,
            "tools"
        );
        assert_eq!(
            record_request_fingerprint(&make(Some(key), "i2", "t2", &["a", "c"])).change,
            "instructions"
        );
    }

    #[test]
    fn reports_cache_anomalies_for_zero_cache_and_tokenizer_shift() {
        use super::{
            record_request_fingerprint, report_responses_cache_telemetry,
            ResponsesPrefixFingerprint,
        };

        let key = format!("test-warn-{}", uuid::Uuid::new_v4());
        let fp1 = ResponsesPrefixFingerprint {
            cache_key: Some(key.clone()),
            instructions_hash: "i1".into(),
            tools_hash: "t1".into(),
            item_hashes: vec!["a".into()],
            prompt_chars: 40_000,
            replayed_reasoning: 0,
            dropped_reasoning: 0,
            store: false,
        };
        let d1 = record_request_fingerprint(&fp1);
        assert!(report_responses_cache_telemetry(&fp1, &d1, 10_000, 0, 50, None).is_none());

        // Same prefix, cached_tokens=0 -> zero_cache_unchanged_prefix.
        let d2 = record_request_fingerprint(&fp1);
        let warn1 = report_responses_cache_telemetry(&fp1, &d2, 10_000, 0, 50, None)
            .expect("expected zero-cache warning");
        assert_eq!(warn1.0, "zero_cache_unchanged_prefix");

        // Healthy cache hit with stable ratio -> None.
        let d3 = record_request_fingerprint(&fp1);
        assert!(report_responses_cache_telemetry(&fp1, &d3, 10_000, 8_192, 50, None).is_none());

        // Same chars, abrupt input_tokens jump (chars/tok 4.0 -> 2.0) -> tokenizer_ratio_shift.
        let fp4 = ResponsesPrefixFingerprint {
            cache_key: Some(key),
            instructions_hash: "i1".into(),
            tools_hash: "t1".into(),
            item_hashes: vec!["a".into(), "b".into()],
            prompt_chars: 40_000,
            replayed_reasoning: 0,
            dropped_reasoning: 0,
            store: false,
        };
        let d4 = record_request_fingerprint(&fp4);
        let warn2 = report_responses_cache_telemetry(&fp4, &d4, 20_000, 4_096, 50, None)
            .expect("expected tokenizer ratio shift warning");
        assert_eq!(warn2.0, "tokenizer_ratio_shift");
    }
}

#[cfg(test)]
mod stream_transport_tests {
    use super::OpenAiResponsesProvider;
    use crate::config::models::ApiProtocol;
    use crate::error::AppError;
    use crate::llm::{test_support, LlmProvider, LlmStreamEvent};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::oneshot;
    use tokio_util::sync::CancellationToken;

    struct LocalResponse {
        base_url: String,
        first_chunk_sent: Option<oneshot::Receiver<()>>,
        release: Option<oneshot::Sender<()>>,
        task: tokio::task::JoinHandle<()>,
    }

    async fn local_response(
        status: u16,
        headers: &str,
        chunks: Vec<String>,
        pause_after_first_chunk: bool,
    ) -> LocalResponse {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (ready_tx, ready_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let headers = headers.to_string();
        let task = tokio::spawn(async move {
            let mut ready_tx = Some(ready_tx);
            let mut release_rx = Some(release_rx);
            let (mut socket, _) = listener.accept().await.unwrap();
            read_request(&mut socket).await;
            let reason = if status == 200 {
                "OK"
            } else {
                "Too Many Requests"
            };
            let content_type = if status == 200 {
                "text/event-stream"
            } else {
                "application/json"
            };
            let head = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\n{headers}Connection: close\r\n\r\n"
            );
            if socket.write_all(head.as_bytes()).await.is_err() {
                return;
            }
            for (index, chunk) in chunks.iter().enumerate() {
                if socket.write_all(chunk.as_bytes()).await.is_err() {
                    return;
                }
                let _ = socket.flush().await;
                if pause_after_first_chunk && index == 0 {
                    let _ = ready_tx.take().unwrap().send(());
                    let _ = release_rx.take().unwrap().await;
                }
            }
            let _ = socket.shutdown().await;
        });
        LocalResponse {
            base_url: format!("http://{address}/v1"),
            first_chunk_sent: pause_after_first_chunk.then_some(ready_rx),
            release: pause_after_first_chunk.then_some(release_tx),
            task,
        }
    }

    async fn read_request(socket: &mut TcpStream) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 4096];
        let mut header_end = None;
        let mut content_length = 0usize;
        loop {
            let Ok(read) = socket.read(&mut chunk).await else {
                return bytes;
            };
            if read == 0 {
                return bytes;
            }
            bytes.extend_from_slice(&chunk[..read]);
            if header_end.is_none() {
                if let Some(end) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&bytes[..end]);
                    content_length = headers
                        .lines()
                        .filter_map(|line| line.split_once(':'))
                        .find(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))
                        .and_then(|(_, value)| value.trim().parse().ok())
                        .unwrap_or(0);
                    header_end = Some(end + 4);
                }
            }
            if header_end.is_some_and(|end| bytes.len() >= end + content_length) {
                return bytes;
            }
        }
    }

    fn request(base_url: &str) -> crate::llm::LlmRequest {
        let mut request = test_support::request("fixture", base_url, "gpt-6.1-terra", false, &[]);
        request.model.api = ApiProtocol::OpenaiResponses;
        request
    }

    #[tokio::test]
    async fn uses_the_configured_responses_endpoint_and_provider_credential() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (captured_tx, captured_rx) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_request(&mut socket).await;
            let _ = captured_tx.send(String::from_utf8_lossy(&request).into_owned());
            socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":1,\"output_tokens\":1,\"total_tokens\":2}}}\n\n",
                )
                .await
                .unwrap();
        });

        let mut req = request(&format!("http://{address}/v1"));
        req.api_key = Some("provider-key".into());
        req.model.auth_header = Some(true);
        req.model
            .headers
            .insert("x-provider-route".into(), "configured".into());
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        OpenAiResponsesProvider::new(reqwest::Client::new())
            .stream(req, tx, CancellationToken::new())
            .await
            .unwrap();

        let raw = captured_rx.await.unwrap();
        assert!(raw.starts_with("POST /v1/responses HTTP/1.1"));
        assert!(raw.contains("authorization: Bearer provider-key"));
        assert!(raw.contains("x-provider-route: configured"));
        assert!(!raw.contains("foreign-key"));
        assert!(raw.contains("\"model\":\"gpt-6.1-terra\""));
        server.await.unwrap();
    }
    fn tool_item_events() -> Vec<String> {
        vec![
            "data: {\"type\":\"response.output_item.added\",\"item\":{\"id\":\"item-1\",\"type\":\"function_call\",\"call_id\":\"call-1\",\"name\":\"computer_type\"}}\n\n".into(),
            "data: {\"type\":\"response.function_call_arguments.delta\",\"item_id\":\"item-1\",\"sequence_number\":1,\"delta\":\"{\\\"text\\\":\\\"synthetic\\\"}\"}\n\n".into(),
            "data: {\"type\":\"response.output_item.done\",\"item\":{\"id\":\"item-1\",\"type\":\"function_call\",\"call_id\":\"call-1\",\"name\":\"computer_type\",\"arguments\":\"{\\\"text\\\":\\\"synthetic\\\"}\"}}\n\n".into(),
        ]
    }

    #[test]
    fn broken_snapshot_is_not_an_empty_call_or_a_replacement_for_valid_json() {
        for valid in [None, Some(r#"{"text":"complete"}"#)] {
            let mut call = super::ResponseCall::default();
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let mut next = 0;
            call.start(
                &serde_json::json!({"id":"item-1","name":"read"}),
                &mut next,
                &tx,
            );
            if let Some(args) = valid {
                call.snapshot(&serde_json::json!({"arguments":args}));
            }
            let broken = r#"{"text":"part"#;
            call.snapshot(&serde_json::json!({"arguments":broken}));
            call.finish(&tx);
            assert!(matches!(
                rx.try_recv(),
                Ok(LlmStreamEvent::ToolCallStart { .. })
            ));
            assert!(
                matches!(rx.try_recv(), Ok(LlmStreamEvent::ToolCallArgsSnapshot { json, .. }) if json == valid.unwrap_or(broken))
            );
            assert!(matches!(
                rx.try_recv(),
                Ok(LlmStreamEvent::ToolCallEnd { .. })
            ));
        }
    }

    #[tokio::test]
    async fn eof_after_tool_item_is_an_error_without_done() {
        let mut chunks = tool_item_events();
        chunks.push(
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\n".into(),
        );
        let server = local_response(200, "", chunks, false).await;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let result = OpenAiResponsesProvider::new(reqwest::Client::new())
            .stream(request(&server.base_url), tx, CancellationToken::new())
            .await;
        assert!(result.is_ok());
        let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
        assert!(events
            .iter()
            .any(|event| matches!(event, LlmStreamEvent::ToolCallEnd { .. })));
        assert!(events.iter().any(|event| matches!(
            event,
            LlmStreamEvent::Error {
                retryable: true,
                ..
            }
        )));
        assert!(!events
            .iter()
            .any(|event| matches!(event, LlmStreamEvent::Done { .. })));
        server.task.await.unwrap();
    }

    #[tokio::test]
    async fn repeated_item_done_and_terminal_event_cannot_complete_twice() {
        let mut chunks = tool_item_events();
        chunks.push(chunks.last().unwrap().clone());
        chunks.push("data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":1,\"output_tokens\":1,\"total_tokens\":2}}}\n\n".into());
        chunks.push("data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":1,\"output_tokens\":1,\"total_tokens\":2}}}\n\n".into());
        let server = local_response(200, "", chunks, false).await;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        OpenAiResponsesProvider::new(reqwest::Client::new())
            .stream(request(&server.base_url), tx, CancellationToken::new())
            .await
            .unwrap();
        let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(event, LlmStreamEvent::ToolCallEnd { .. }))
                .count(),
            1
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(event, LlmStreamEvent::Done { .. }))
                .count(),
            1
        );
        server.task.await.unwrap();
    }

    #[tokio::test]
    async fn rate_limit_preserves_retry_after_without_starting_sse() {
        let server = local_response(
            429,
            "Retry-After-Ms: 250\r\n",
            vec![
                r#"{"error":{"message":"synthetic rate limit","type":"rate_limit_error"}}"#.into(),
            ],
            false,
        )
        .await;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        OpenAiResponsesProvider::new(reqwest::Client::new())
            .stream(request(&server.base_url), tx, CancellationToken::new())
            .await
            .unwrap();
        let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
        assert!(!events
            .iter()
            .any(|event| matches!(event, LlmStreamEvent::Start | LlmStreamEvent::Done { .. })));
        assert!(events.iter().any(|event| matches!(
            event,
            LlmStreamEvent::HttpError {
                status: 429,
                retryable: true,
                retry_after_ms: Some(250),
                ..
            }
        )));
        server.task.await.unwrap();
    }

    #[tokio::test]
    async fn cancellation_during_open_sse_stops_without_completion() {
        let server = local_response(
            200,
            "",
            vec![
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"synthetic\"}\n\n"
                    .into(),
            ],
            true,
        )
        .await;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let cancel = CancellationToken::new();
        let provider = OpenAiResponsesProvider::new(reqwest::Client::new());
        let base_url = server.base_url.clone();
        let child = cancel.child_token();
        let run = tokio::spawn(async move { provider.stream(request(&base_url), tx, child).await });
        server.first_chunk_sent.unwrap().await.unwrap();
        cancel.cancel();
        let result = tokio::time::timeout(std::time::Duration::from_secs(2), run)
            .await
            .expect("cancelled SSE must finish without waiting for the server")
            .unwrap();
        assert!(matches!(result, Err(AppError::Aborted)));
        let _ = server.release.unwrap().send(());
        let events = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
        assert!(!events
            .iter()
            .any(|event| matches!(event, LlmStreamEvent::Done { .. })));
        server.task.await.unwrap();
    }
}
