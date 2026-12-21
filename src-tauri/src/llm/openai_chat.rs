use std::collections::HashMap;

use async_trait::async_trait;
use eventsource_stream::Eventsource;
use futures::StreamExt;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::llm::{
    apply_inclusive_prompt_usage_partial, fail_unless_stream, is_retryable_status,
    is_retryable_stream_error, parse_retry_after_ms, sanitize_error_body, AgentMessage,
    AssistantContentPart, LlmProvider, LlmRequest, LlmStreamEvent, StopReason, TokenUsage,
    ToolResultContentPart, UserContentPart,
};

pub struct OpenAiChatProvider {
    client: reqwest::Client,
}

impl OpenAiChatProvider {
    pub fn new(client: reqwest::Client) -> Self {
        Self { client }
    }
}

#[async_trait]
impl LlmProvider for OpenAiChatProvider {
    async fn stream(
        &self,
        req: LlmRequest,
        tx: mpsc::UnboundedSender<LlmStreamEvent>,
        cancel: CancellationToken,
    ) -> AppResult<()> {
        // Local models like Ollama may not require an API key
        let api_key = req.api_key.clone().unwrap_or_default();
        if api_key.is_empty() && req.model.auth_header != Some(false) {
            // Allow custom local base_urls without api_key if localhost
            let is_local = req.model.base_url.contains("localhost")
                || req.model.base_url.contains("127.0.0.1");
            if !is_local {
                return Err(AppError::AuthMissing(req.model.provider.clone()));
            }
        }

        let endpoint = format!(
            "{}/chat/completions",
            req.model.base_url.trim_end_matches('/')
        );
        let mut body = build_openai_chat_body(&req);
        // OpenRouter 的强制推理模型会以 400 拒绝 reasoning.enabled=false；
        // 仅在尚未产生任何输出时按 Freefall 规则重试一次最低档位。
        let can_retry_mandatory_reasoning = req.desktop_task && is_openrouter_endpoint(&req);
        let mut mandatory_reasoning_retried = false;
        let response = loop {
            if cancel.is_cancelled() {
                return Err(AppError::Aborted);
            }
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
            if can_retry_mandatory_reasoning
                && !mandatory_reasoning_retried
                && response.status().as_u16() == 400
                && body.pointer("/reasoning/enabled") == Some(&Value::Bool(false))
            {
                let retry_after = parse_retry_after_ms(response.headers());
                let err_text = tokio::select! {
                    _ = cancel.cancelled() => return Err(AppError::Aborted),
                    text = response.text() => sanitize_error_body(&text.unwrap_or_default()),
                };
                if is_mandatory_reasoning_rejection(&req, 400, &err_text) {
                    mandatory_reasoning_retried = true;
                    apply_openrouter_mandatory_reasoning(&mut body, &req);
                    continue;
                }
                let _ = tx.send(LlmStreamEvent::HttpError {
                    message: format!("OpenAI-Compat HTTP 400: {err_text}"),
                    retryable: is_retryable_status(400),
                    retry_after_ms: retry_after,
                    status: 400,
                });
                return Ok(());
            }
            break response;
        };

        let Some(response) = fail_unless_stream(&tx, "OpenAI-Compat", response).await else {
            return Ok(());
        };
        let _ = tx.send(LlmStreamEvent::Start);

        let mut stream = super::strip_leading_utf8_bom(response.bytes_stream()).eventsource();
        let mut usage = TokenUsage::default();
        let mut stop_reason = StopReason::Stop;

        let mut thinking_idx: Option<usize> = None;
        let mut text_idx: Option<usize> = None;
        let mut next_block_idx: usize = 0;
        let mut think_splitter = ThinkTagStreamSplitter::new();
        let mut tool_idx_map: HashMap<usize, usize> = HashMap::new();
        let mut tool_key_map: HashMap<String, usize> = HashMap::new();
        let mut fallback_tool_pos: usize = 1000;
        let mut last_tool_pos: Option<usize> = None;
        let mut prev_frame_positions: Vec<usize> = Vec::new();
        let mut saw_tool_calls = false;
        let mut saw_non_empty_text = false;
        let mut saw_finish_reason = false;
        let mut saw_done_marker = false;

        loop {
            let next = tokio::select! {
                _ = cancel.cancelled() => return Err(AppError::Aborted),
                item = stream.next() => item,
            };

            let Some(item) = next else {
                break;
            };

            let event = match item {
                Ok(ev) => ev,
                Err(e) => {
                    let _ = tx.send(LlmStreamEvent::Error {
                        message: format!("SSE parse error: {e}"),
                        retryable: true,
                        retry_after_ms: None,
                    });
                    return Ok(());
                }
            };

            let data = event.data.trim();
            if data.is_empty() {
                continue;
            }
            if data == "[DONE]" {
                saw_done_marker = true;
                break;
            }

            let val: Value = match serde_json::from_str(data) {
                Ok(v) => v,
                Err(_) => continue,
            };

            if let Some(err_val) = val.get("error").filter(|v| !v.is_null()) {
                let msg = sanitize_error_body(
                    err_val
                        .get("message")
                        .and_then(|v| v.as_str())
                        .or_else(|| err_val.as_str())
                        .unwrap_or("OpenAI-Compat stream error"),
                );
                let code = err_val.get("code");
                let err_type = err_val.get("type").and_then(|v| v.as_str());
                let retryable = is_retryable_stream_error(code, err_type);
                let _ = tx.send(LlmStreamEvent::Error {
                    message: msg,
                    retryable,
                    retry_after_ms: None,
                });
                return Ok(());
            }

            if let Some(u) = val.get("usage").filter(|u| !u.is_null()) {
                let raw_prompt = u.get("prompt_tokens").and_then(|v| v.as_u64());
                let output = u.get("completion_tokens").and_then(|v| v.as_u64());
                let cached = u
                    .pointer("/prompt_tokens_details/cached_tokens")
                    .or_else(|| u.get("prompt_cache_hit_tokens"))
                    .and_then(|v| v.as_u64());
                let total = u.get("total_tokens").and_then(|v| v.as_u64());
                apply_inclusive_prompt_usage_partial(&mut usage, raw_prompt, output, cached, total);
            }

            let Some(choice) = val.pointer("/choices/0") else {
                continue;
            };

            if let Some(fr) = choice.get("finish_reason").and_then(|v| v.as_str()) {
                saw_finish_reason = true;
                stop_reason = match fr {
                    "tool_calls" => StopReason::ToolUse,
                    "length" => StopReason::Length,
                    "content_filter" | "refusal" => StopReason::Error,
                    _ => {
                        if saw_tool_calls {
                            StopReason::ToolUse
                        } else {
                            StopReason::Stop
                        }
                    }
                };
            }

            let Some(delta) = choice.get("delta") else {
                continue;
            };

            // Reasoning delta across OpenAI-compatible vendors & proxies:
            // `reasoning_content` (DeepSeek/GLM/Kimi), `reasoning` (OpenRouter/Groq),
            // `thinking`/`thought` (string or `{text/thinking}`), or `reasoning_details` array.
            if let Some(r) = extract_delta_reasoning(delta) {
                if !r.is_empty() {
                    emit_thinking_delta(&tx, &mut thinking_idx, &mut next_block_idx, r);
                }
            }

            if let Some(text) = delta.get("content").and_then(|v| v.as_str()) {
                if !text.is_empty() {
                    for chunk in think_splitter.push(text) {
                        match chunk {
                            ThinkChunk::Thinking(t) => {
                                emit_thinking_delta(&tx, &mut thinking_idx, &mut next_block_idx, t);
                            }
                            ThinkChunk::Text(t) => {
                                if !t.trim().is_empty() {
                                    saw_non_empty_text = true;
                                }
                                emit_text_delta(&tx, &mut text_idx, &mut next_block_idx, t);
                            }
                        }
                    }
                }
            }

            if let Some(tcs) = delta
                .get("tool_calls")
                .and_then(|v| v.as_array())
                .filter(|a| !a.is_empty())
            {
                saw_tool_calls = true;
                // Bare continuations (no index/id/name) pair with the k-th element of the
                // previous frame, so parallel calls keep their own argument stream.
                let mut frame_positions = Vec::with_capacity(tcs.len());
                let mut bare_k = 0usize;
                for tc in tcs {
                    let id = tc
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let name = tc
                        .pointer("/function/name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let index = tc.get("index").and_then(|v| v.as_u64());
                    let is_bare = index.is_none() && id.is_empty() && name.is_empty();
                    // Bare shard k pairs with element k of the previous frame, but only
                    // when that frame had the same shape; otherwise fall back to last_pos.
                    let bare_pos = if is_bare && prev_frame_positions.len() == tcs.len() {
                        prev_frame_positions.get(bare_k).copied()
                    } else {
                        None
                    };
                    let tc_pos = resolve_tool_pos(
                        index,
                        &id,
                        &name,
                        bare_pos,
                        &mut last_tool_pos,
                        &mut tool_key_map,
                        &mut fallback_tool_pos,
                    );
                    if is_bare {
                        bare_k += 1;
                    }
                    frame_positions.push(tc_pos);
                    let content_idx = match tool_idx_map.get(&tc_pos) {
                        Some(&idx) => idx,
                        None => {
                            let idx = next_block_idx;
                            next_block_idx += 1;
                            tool_idx_map.insert(tc_pos, idx);
                            let _ = tx.send(LlmStreamEvent::ToolCallStart {
                                content_index: idx,
                                id,
                                name,
                            });
                            idx
                        }
                    };
                    if let Some(args_chunk) =
                        tc.pointer("/function/arguments").and_then(|v| v.as_str())
                    {
                        if !args_chunk.is_empty() {
                            let _ = tx.send(LlmStreamEvent::ToolCallArgsDelta {
                                content_index: content_idx,
                                partial_json: args_chunk.to_string(),
                            });
                        }
                    }
                }
                prev_frame_positions = frame_positions;
            }
        }

        for chunk in think_splitter.finish() {
            match chunk {
                ThinkChunk::Thinking(t) => {
                    emit_thinking_delta(&tx, &mut thinking_idx, &mut next_block_idx, t);
                }
                ThinkChunk::Text(t) => {
                    if !t.trim().is_empty() {
                        saw_non_empty_text = true;
                    }
                    emit_text_delta(&tx, &mut text_idx, &mut next_block_idx, t);
                }
            }
        }

        if !is_openai_chat_stream_complete(
            saw_finish_reason,
            saw_done_marker,
            saw_non_empty_text,
            saw_tool_calls,
        ) {
            let _ = tx.send(LlmStreamEvent::Error {
                message: "OpenAI-Compat stream terminated unexpectedly before completion"
                    .to_string(),
                retryable: true,
                retry_after_ms: None,
            });
            return Ok(());
        }
        // Emit ends in content order (HashMap iteration order is arbitrary).
        let mut tool_ends: Vec<usize> = tool_idx_map.into_values().collect();
        tool_ends.sort_unstable();
        for content_idx in tool_ends {
            let _ = tx.send(LlmStreamEvent::ToolCallEnd {
                content_index: content_idx,
            });
        }
        if usage.total_tokens > 0 || usage.input > 0 || usage.output > 0 || usage.cache_read > 0 {
            let _ = tx.send(LlmStreamEvent::Usage(usage));
        }
        let _ = tx.send(LlmStreamEvent::Done { stop_reason });
        Ok(())
    }
}

/// Stable tool-call slot for a streamed `tool_calls` delta. Some OpenAI-compatible
/// gateways omit `index`; they usually also omit id/name on argument continuations,
/// which must append to the previous frame's call at the same array position
/// (`bare_pos`, None if that frame had a different shape) instead of opening a new one.
fn resolve_tool_pos(
    index: Option<u64>,
    id: &str,
    name: &str,
    bare_pos: Option<usize>,
    last_pos: &mut Option<usize>,
    key_map: &mut HashMap<String, usize>,
    next_fallback: &mut usize,
) -> usize {
    let pos = if let Some(i) = index {
        i as usize
    } else if id.is_empty() && name.is_empty() {
        bare_pos.or(*last_pos).unwrap_or_else(|| {
            let p = *next_fallback;
            *next_fallback += 1;
            p
        })
    } else {
        let key = if !id.is_empty() {
            id.to_string()
        } else if !name.is_empty() {
            format!("name:{name}")
        } else {
            format!("anon:{next_fallback}")
        };
        *key_map.entry(key).or_insert_with(|| {
            let p = *next_fallback;
            *next_fallback += 1;
            p
        })
    };
    *last_pos = Some(pos);
    pos
}

fn is_openai_chat_stream_complete(
    saw_finish_reason: bool,
    saw_done_marker: bool,
    has_non_empty_text: bool,
    has_tool_calls: bool,
) -> bool {
    saw_finish_reason || (saw_done_marker && (has_non_empty_text || has_tool_calls))
}

fn emit_thinking_delta(
    tx: &mpsc::UnboundedSender<LlmStreamEvent>,
    thinking_idx: &mut Option<usize>,
    next_block_idx: &mut usize,
    delta: String,
) {
    if delta.is_empty() {
        return;
    }
    let idx = *thinking_idx.get_or_insert_with(|| {
        let i = *next_block_idx;
        *next_block_idx += 1;
        let _ = tx.send(LlmStreamEvent::ThinkingStart { content_index: i });
        i
    });
    let _ = tx.send(LlmStreamEvent::ThinkingDelta {
        content_index: idx,
        delta,
    });
}

fn emit_text_delta(
    tx: &mpsc::UnboundedSender<LlmStreamEvent>,
    text_idx: &mut Option<usize>,
    next_block_idx: &mut usize,
    delta: String,
) {
    if delta.is_empty() {
        return;
    }
    let idx = *text_idx.get_or_insert_with(|| {
        let i = *next_block_idx;
        *next_block_idx += 1;
        i
    });
    let _ = tx.send(LlmStreamEvent::TextDelta {
        content_index: idx,
        delta,
    });
}

fn extract_delta_reasoning(delta: &Value) -> Option<String> {
    for key in ["reasoning_content", "reasoning", "thinking", "thought"] {
        if let Some(val) = delta.get(key) {
            if let Some(s) = val.as_str() {
                if !s.is_empty() {
                    return Some(s.to_string());
                }
            } else if let Some(obj) = val.as_object() {
                for nested in ["text", "thinking", "content", "summary"] {
                    if let Some(s) = obj.get(nested).and_then(|v| v.as_str()) {
                        if !s.is_empty() {
                            return Some(s.to_string());
                        }
                    }
                }
            }
        }
    }
    if let Some(details) = delta.get("reasoning_details").and_then(|v| v.as_array()) {
        let mut combined = String::new();
        for item in details {
            let kind = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if kind == "reasoning.encrypted" {
                continue;
            }
            if let Some(text) = item
                .get("text")
                .or_else(|| item.get("summary"))
                .and_then(|v| v.as_str())
            {
                combined.push_str(text);
            }
        }
        if !combined.is_empty() {
            return Some(combined);
        }
    }
    None
}

#[derive(Debug, PartialEq, Eq)]
enum ThinkChunk {
    Thinking(String),
    Text(String),
}

enum ThinkParseState {
    AtStart {
        buf: String,
    },
    InThink {
        close_tag: &'static str,
        buf: String,
    },
    TrimAfterClose,
    Plain,
}

/// Splits an initial `<think>...</think>` or `<thought>...</thought>` block out of
/// OpenAI-compatible `delta.content` streams across arbitrary SSE chunk boundaries.
struct ThinkTagStreamSplitter {
    state: ThinkParseState,
}

impl ThinkTagStreamSplitter {
    fn new() -> Self {
        Self {
            state: ThinkParseState::AtStart { buf: String::new() },
        }
    }

    fn push(&mut self, chunk: &str) -> Vec<ThinkChunk> {
        let mut out = Vec::new();
        if chunk.is_empty() {
            return out;
        }
        match &mut self.state {
            ThinkParseState::Plain => {
                out.push(ThinkChunk::Text(chunk.to_string()));
            }
            ThinkParseState::TrimAfterClose => {
                let trimmed = chunk.trim_start_matches(['\r', '\n']);
                if !trimmed.is_empty() {
                    self.state = ThinkParseState::Plain;
                    out.push(ThinkChunk::Text(trimmed.to_string()));
                }
            }
            ThinkParseState::AtStart { buf } => {
                buf.push_str(chunk);
                let leading_ws = buf.len() - buf.trim_start().len();
                let after_ws = &buf[leading_ws..];
                if after_ws.is_empty() {
                    return out;
                }
                let open_tags = [("<think>", "</think>"), ("<thought>", "</thought>")];
                if let Some(&(open, close)) = open_tags
                    .iter()
                    .find(|(open, _)| after_ws.starts_with(open))
                {
                    let remainder = after_ws[open.len()..].to_string();
                    self.state = ThinkParseState::InThink {
                        close_tag: close,
                        buf: String::new(),
                    };
                    if !remainder.is_empty() {
                        out.extend(self.push(&remainder));
                    }
                    return out;
                }
                if open_tags.iter().any(|(open, _)| open.starts_with(after_ws)) {
                    // Wait for more bytes to see if this forms `<think>` / `<thought>`.
                    return out;
                }
                let flushed = std::mem::take(buf);
                self.state = ThinkParseState::Plain;
                out.push(ThinkChunk::Text(flushed));
            }
            ThinkParseState::InThink { close_tag, buf } => {
                buf.push_str(chunk);
                if let Some(pos) = buf.find(*close_tag) {
                    let thinking_part = buf[..pos].to_string();
                    let after = buf[pos + close_tag.len()..].to_string();
                    if !thinking_part.is_empty() {
                        out.push(ThinkChunk::Thinking(thinking_part));
                    }
                    self.state = ThinkParseState::TrimAfterClose;
                    if !after.is_empty() {
                        out.extend(self.push(&after));
                    }
                    return out;
                }
                // Keep at most `close_tag.len() - 1` trailing bytes that could start `close_tag`.
                let keep_tail = longest_suffix_prefix_len(buf, close_tag);
                let emit_end = buf.len().saturating_sub(keep_tail);
                if emit_end > 0 {
                    let emit = buf[..emit_end].to_string();
                    buf.drain(..emit_end);
                    out.push(ThinkChunk::Thinking(emit));
                }
            }
        }
        out
    }

    fn finish(&mut self) -> Vec<ThinkChunk> {
        let mut out = Vec::new();
        match &mut self.state {
            ThinkParseState::AtStart { buf } => {
                if !buf.is_empty() {
                    out.push(ThinkChunk::Text(std::mem::take(buf)));
                }
            }
            ThinkParseState::InThink { buf, .. } => {
                if !buf.is_empty() {
                    out.push(ThinkChunk::Thinking(std::mem::take(buf)));
                }
            }
            ThinkParseState::TrimAfterClose | ThinkParseState::Plain => {}
        }
        self.state = ThinkParseState::Plain;
        out
    }
}

fn longest_suffix_prefix_len(haystack: &str, needle: &str) -> usize {
    let max_check = haystack.len().min(needle.len().saturating_sub(1));
    for len in (1..=max_check).rev() {
        let start = haystack.len() - len;
        if haystack.is_char_boundary(start) && needle.starts_with(&haystack[start..]) {
            return len;
        }
    }
    0
}

fn is_transient_system_reminder(msg: &AgentMessage) -> bool {
    matches!(
        msg,
        AgentMessage::User { content, timestamp: 0 }
            if content.len() == 1
                && matches!(&content[0], UserContentPart::Text { text } if text.starts_with("<system-reminder>"))
    )
}

pub fn build_openai_chat_body(req: &LlmRequest) -> Value {
    let compat = req.model.compat.as_ref();
    let system_role = if compat.and_then(|c| c.supports_developer_role) == Some(true) {
        "developer"
    } else {
        "system"
    };
    let mut messages: Vec<Value> = vec![json!({
        "role": system_role,
        "content": req.system_prompt
    })];

    let is_deepseek =
        req.model.provider == "deepseek" || req.model.base_url.contains("deepseek.com");
    let is_openai_endpoint = req.model.provider == "openai"
        || req.model.base_url.contains("api.openai.com")
        || req.model.base_url.contains("openai.com");
    // OpenAI's own API rejects unknown message fields, but every other OpenAI-compatible
    // reasoning vendor (DeepSeek, Zhipu GLM, Qwen, Kimi, …) expects the assistant messages of
    // the active turn to carry their `reasoning_content` back. Without it the model loses its
    // chain of thought across tool calls and falls back to writing its reasoning into `content`,
    // which then shows up in the transcript as if it were the reply.
    let passthrough_reasoning = req.model.reasoning && !is_openai_endpoint;
    // Find index of last real User message so reasoning_content stays intact inside the
    // active turn even when a trailing transient `<system-reminder>` is appended after tools.
    let last_user_idx = req
        .messages
        .iter()
        .rposition(|m| matches!(m, AgentMessage::User { .. }) && !is_transient_system_reminder(m))
        .unwrap_or(0);

    let mut pending_tool_images: Vec<Value> = Vec::new();
    let flush_tool_images = |messages: &mut Vec<Value>, pending: &mut Vec<Value>| {
        if !pending.is_empty() {
            messages.push(json!({
                "role": "user",
                "content": std::mem::take(pending)
            }));
        }
    };

    for (idx, msg) in req.messages.iter().enumerate() {
        match msg {
            AgentMessage::User { content, .. } => {
                let has_image = !pending_tool_images.is_empty()
                    || content
                        .iter()
                        .any(|p| matches!(p, UserContentPart::Image { .. }));
                if !has_image {
                    let combined: String = content
                        .iter()
                        .filter_map(|p| match p {
                            UserContentPart::Text { text } => Some(text.as_str()),
                            _ => None,
                        })
                        .collect::<Vec<_>>()
                        .join("\n");
                    messages.push(json!({ "role": "user", "content": combined }));
                } else {
                    let mut parts: Vec<Value> = std::mem::take(&mut pending_tool_images);
                    for p in content {
                        match p {
                            UserContentPart::Text { text } => {
                                parts.push(json!({ "type": "text", "text": text }));
                            }
                            UserContentPart::Image { data, mime_type } => {
                                parts.push(json!({
                                    "type": "image_url",
                                    "image_url": { "url": format!("data:{mime_type};base64,{data}") }
                                }));
                            }
                        }
                    }
                    messages.push(json!({ "role": "user", "content": parts }));
                }
            }
            AgentMessage::Assistant { content, .. } => {
                flush_tool_images(&mut messages, &mut pending_tool_images);
                let mut text_buf = String::new();
                let mut reasoning_buf = String::new();
                let mut tool_calls: Vec<Value> = Vec::new();
                for p in content {
                    match p {
                        AssistantContentPart::Text { text } => text_buf.push_str(text),
                        AssistantContentPart::Thinking { thinking, .. } => {
                            reasoning_buf.push_str(thinking);
                        }
                        AssistantContentPart::ToolCall {
                            id,
                            name,
                            arguments,
                        } => {
                            tool_calls.push(json!({
                                "id": id,
                                "type": "function",
                                "function": {
                                    "name": name,
                                    "arguments": serde_json::to_string(arguments).unwrap_or_else(|_| "{}".to_string())
                                }
                            }));
                        }
                    }
                }
                let mut obj = serde_json::Map::new();
                obj.insert("role".to_string(), json!("assistant"));
                obj.insert(
                    "content".to_string(),
                    if text_buf.is_empty() && !tool_calls.is_empty() {
                        Value::Null
                    } else {
                        json!(text_buf)
                    },
                );
                if !tool_calls.is_empty() {
                    obj.insert("tool_calls".to_string(), Value::Array(tool_calls));
                }
                if passthrough_reasoning && idx > last_user_idx && !reasoning_buf.is_empty() {
                    obj.insert("reasoning_content".to_string(), json!(reasoning_buf));
                }
                messages.push(Value::Object(obj));
            }
            AgentMessage::ToolResult {
                tool_call_id,
                tool_name,
                content,
                ..
            } => {
                let mut text_parts: Vec<String> = Vec::new();
                for p in content {
                    match p {
                        ToolResultContentPart::Text { text } => text_parts.push(text.clone()),
                        ToolResultContentPart::Image { data, mime_type } => {
                            pending_tool_images.push(json!({
                                "type": "image_url",
                                "image_url": { "url": format!("data:{mime_type};base64,{data}") }
                            }));
                            text_parts.push(format!("[Image attached: {mime_type}]"));
                        }
                    }
                }
                let mut tool_msg = json!({
                    "role": "tool",
                    "tool_call_id": tool_call_id,
                    "content": text_parts.join("\n")
                });
                if compat.and_then(|c| c.requires_tool_result_name) == Some(true) {
                    if let Some(obj) = tool_msg.as_object_mut() {
                        obj.insert("name".to_string(), json!(tool_name));
                    }
                }
                messages.push(tool_msg);
            }
        }
    }
    flush_tool_images(&mut messages, &mut pending_tool_images);

    let max_tokens = req.max_tokens_override.unwrap_or(req.model.max_tokens);
    let model_lower = req.model.id.to_ascii_lowercase();
    let inferred_completion_tokens = model_lower.starts_with("o1")
        || model_lower.starts_with("o3")
        || model_lower.starts_with("o4")
        || model_lower.starts_with("gpt-5");
    let max_tokens_key = match compat.and_then(|c| c.max_tokens_field.as_deref()) {
        Some("max_completion_tokens") => "max_completion_tokens",
        Some("max_tokens") => "max_tokens",
        _ if inferred_completion_tokens => "max_completion_tokens",
        _ => "max_tokens",
    };
    let mut body = json!({
        "model": req.model.id,
        "messages": messages,
        "stream": true,
    });
    if let Some(obj) = body.as_object_mut() {
        obj.insert(max_tokens_key.to_string(), json!(max_tokens));
        if compat.and_then(|c| c.supports_usage_in_streaming) != Some(false) {
            obj.insert(
                "stream_options".to_string(),
                json!({ "include_usage": true }),
            );
        }
        if compat.and_then(|c| c.supports_store) == Some(false) {
            obj.insert("store".to_string(), json!(false));
        }
    }

    if !req.tools.is_empty() {
        let tools_json: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                json!({
                    "type": "function",
                    "function": {
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.parameters
                    }
                })
            })
            .collect();
        if let Some(obj) = body.as_object_mut() {
            obj.insert("tools".to_string(), Value::Array(tools_json));
        }
    }

    let allow_reasoning_effort = compat
        .and_then(|c| c.supports_reasoning_effort)
        .unwrap_or(!is_deepseek);
    if req.desktop_task && is_deepseek {
        body["thinking"] = json!({ "type": "disabled" });
    } else if req.desktop_task && is_ollama_endpoint(req) {
        if allow_reasoning_effort {
            body["reasoning_effort"] = json!("none");
        }
    } else if req.desktop_task && is_openrouter_endpoint(req) {
        // 默认关闭推理；强制推理模型由 stream() 在收到 400 后按严格条件重试 low。
        body["reasoning"] = json!({ "enabled": false });
    } else if allow_reasoning_effort {
        if let Some(effort) = req.reasoning_effort() {
            body["reasoning_effort"] = json!(effort);
        }
    }

    if is_openai_endpoint {
        if let Some(ref sid) = req.session_id {
            if !sid.is_empty() {
                if let Some(obj) = body.as_object_mut() {
                    obj.insert("prompt_cache_key".to_string(), json!(sid));
                }
            }
        }
    }

    body
}

fn is_ollama_endpoint(req: &LlmRequest) -> bool {
    if req.model.provider.eq_ignore_ascii_case("ollama") {
        return true;
    }
    let Ok(url) = reqwest::Url::parse(req.model.base_url.trim()) else {
        return false;
    };
    let host = url.host_str().unwrap_or("");
    url.port() == Some(11434)
        && matches!(
            host.trim_matches(['[', ']']),
            "localhost" | "127.0.0.1" | "::1"
        )
}

fn is_openrouter_endpoint(req: &LlmRequest) -> bool {
    if req.model.provider.eq_ignore_ascii_case("openrouter") {
        return true;
    }
    match reqwest::Url::parse(req.model.base_url.trim()) {
        Ok(url) => url
            .host_str()
            .is_some_and(|host| host.eq_ignore_ascii_case("openrouter.ai")),
        Err(_) => false,
    }
}

fn is_mandatory_reasoning_rejection(req: &LlmRequest, status: u16, message: &str) -> bool {
    req.desktop_task
        && status == 400
        && message
            .to_ascii_lowercase()
            .contains("reasoning is mandatory")
}

fn apply_openrouter_mandatory_reasoning(body: &mut Value, req: &LlmRequest) {
    const REASONING_HEADROOM: u64 = 2048;
    body["reasoning"] = json!({ "effort": "low", "exclude": true });
    let key = if body.get("max_completion_tokens").is_some() {
        "max_completion_tokens"
    } else {
        "max_tokens"
    };
    if let Some(current) = body.get(key).and_then(Value::as_u64) {
        let cap = u64::from(req.model.max_tokens).max(current);
        body[key] = json!(current.saturating_add(REASONING_HEADROOM).min(cap));
    }
}

#[cfg(test)]
mod tool_pos_tests {
    use super::resolve_tool_pos;
    use std::collections::HashMap;

    #[test]
    fn continuation_without_index_or_id_appends_to_last_call() {
        let (mut last, mut keys, mut next) = (None, HashMap::new(), 1000);
        let first = resolve_tool_pos(
            None, "call_1", "read", None, &mut last, &mut keys, &mut next,
        );
        let cont = resolve_tool_pos(None, "", "", None, &mut last, &mut keys, &mut next);
        assert_eq!(first, cont, "bare continuation must join the previous call");
        let second = resolve_tool_pos(
            None, "call_2", "write", None, &mut last, &mut keys, &mut next,
        );
        assert_ne!(first, second);
        assert_eq!(
            resolve_tool_pos(None, "", "", None, &mut last, &mut keys, &mut next),
            second
        );
        assert_eq!(
            resolve_tool_pos(Some(3), "", "", None, &mut last, &mut keys, &mut next),
            3
        );
    }

    /// Frame 1: `[{index:0},{index:1}]`; frame 2: `[{args:"a"},{args:"b"}]` (both bare).
    /// `a` must land on 0 and `b` on 1, not both on 1.
    #[test]
    fn bare_continuations_pair_with_previous_frame_positions() {
        let (mut last, mut keys, mut next) = (None, HashMap::new(), 1000);
        let prev = vec![
            resolve_tool_pos(Some(0), "", "", None, &mut last, &mut keys, &mut next),
            resolve_tool_pos(Some(1), "", "", None, &mut last, &mut keys, &mut next),
        ];
        assert_eq!(prev, vec![0, 1]);
        let a = resolve_tool_pos(None, "", "", Some(prev[0]), &mut last, &mut keys, &mut next);
        let b = resolve_tool_pos(None, "", "", Some(prev[1]), &mut last, &mut keys, &mut next);
        assert_eq!(
            (a, b),
            (0, 1),
            "bare shards must map back to their own call"
        );
    }

    /// Previous frame had a different length: caller passes None, so fall back to last_pos.
    #[test]
    fn bare_continuation_without_matching_frame_falls_back_to_last_pos() {
        let (mut last, mut keys, mut next) = (None, HashMap::new(), 1000);
        resolve_tool_pos(Some(0), "", "", None, &mut last, &mut keys, &mut next);
        let one = resolve_tool_pos(Some(1), "", "", None, &mut last, &mut keys, &mut next);
        assert_eq!(
            resolve_tool_pos(None, "", "", None, &mut last, &mut keys, &mut next),
            one
        );
    }
}

#[cfg(test)]
mod desktop_request_tests {
    use super::{
        apply_openrouter_mandatory_reasoning, build_openai_chat_body,
        is_mandatory_reasoning_rejection,
    };
    use crate::config::models::OpenAiCompat;
    use crate::config::settings::ThinkingLevel;
    use crate::llm::test_support::request;
    use serde_json::json;

    #[test]
    fn desktop_routes_use_supported_lowest_latency_params() {
        let levels = [("low", "low"), ("medium", "medium"), ("high", "high")];

        // DeepSeek 关闭 thinking，且不发送 reasoning_effort；普通聊天保持原判断。
        let mut ds = request(
            "deepseek",
            "https://api.deepseek.com/v1",
            "deepseek-v4.1-flash",
            true,
            &levels,
        );
        ds.desktop_task = true;
        ds.thinking_level = ThinkingLevel::High;
        let body = build_openai_chat_body(&ds);
        assert_eq!(body["thinking"], json!({ "type": "disabled" }));
        assert!(body.get("reasoning_effort").is_none());
        ds.desktop_task = false;
        let body = build_openai_chat_body(&ds);
        assert!(body.get("thinking").is_none());
        assert!(body.get("reasoning_effort").is_none());

        // Ollama（provider 名或本机 11434 端口）只发受支持的 reasoning_effort=none。
        for (provider, url) in [
            ("ollama", "http://localhost:11434/v1"),
            ("local", "http://127.0.0.1:11434/v1"),
        ] {
            let mut req = request(provider, url, "qwen3:8b", true, &levels);
            req.desktop_task = true;
            let body = build_openai_chat_body(&req);
            assert_eq!(body["reasoning_effort"], json!("none"), "{url}");
            assert!(body.get("think").is_none(), "{url}");
            req.model.compat = Some(OpenAiCompat {
                supports_reasoning_effort: Some(false),
                ..Default::default()
            });
            assert!(
                build_openai_chat_body(&req)
                    .get("reasoning_effort")
                    .is_none(),
                "{url}"
            );
        }
        for (provider, url) in [
            ("local", "http://example.invalid:11434/v1"),
            ("local", "http://example.invalid/localhost:11434/v1"),
            ("local", "http://localhost:11435/v1"),
        ] {
            let mut remote = request(provider, url, "m", true, &levels);
            remote.desktop_task = true;
            assert_eq!(
                build_openai_chat_body(&remote)["reasoning_effort"],
                json!("low"),
                "{url}"
            );
        }
        let mut path_only = request(
            "custom",
            "https://example.invalid/openrouter.ai/v1",
            "openai/gpt-5",
            true,
            &levels,
        );
        path_only.desktop_task = true;
        let body = build_openai_chat_body(&path_only);
        assert!(body.get("reasoning").is_none());
        assert_eq!(body["reasoning_effort"], json!("low"));

        // OpenRouter 默认关闭推理，不因模型可推理就抬到 low。
        let mut or = request(
            "custom",
            "https://openrouter.ai/api/v1",
            "openai/gpt-5",
            true,
            &levels,
        );
        or.desktop_task = true;
        let body = build_openai_chat_body(&or);
        assert_eq!(body["reasoning"], json!({ "enabled": false }));
        assert!(body.get("reasoning_effort").is_none());
        or.desktop_task = false;
        or.thinking_level = ThinkingLevel::High;
        let body = build_openai_chat_body(&or);
        assert!(body.get("reasoning").is_none());
        assert_eq!(body["reasoning_effort"], json!("high"));

        // 通用 OpenAI 兼容：取最低档，兼容开关为 false 时不传，未知模型不传。
        let mut oai = request(
            "openai",
            "https://api.openai.com/v1",
            "gpt-5",
            true,
            &levels,
        );
        oai.desktop_task = true;
        assert_eq!(
            build_openai_chat_body(&oai)["reasoning_effort"],
            json!("low")
        );
        oai.model.compat = Some(OpenAiCompat {
            supports_reasoning_effort: Some(false),
            ..Default::default()
        });
        assert!(build_openai_chat_body(&oai)
            .get("reasoning_effort")
            .is_none());
        oai.model.compat = None;
        oai.desktop_task = false;
        oai.thinking_level = ThinkingLevel::High;
        assert_eq!(
            build_openai_chat_body(&oai)["reasoning_effort"],
            json!("high")
        );
        let mut unknown = request("custom", "https://example.invalid/v1", "m", true, &[]);
        unknown.desktop_task = true;
        assert!(build_openai_chat_body(&unknown)
            .get("reasoning_effort")
            .is_none());
    }

    #[test]
    fn openrouter_mandatory_retry_is_strictly_scoped() {
        let mut req = request(
            "openrouter",
            "https://openrouter.ai/api/v1",
            "google/gemini-4-carbon",
            true,
            &[("low", "low")],
        );
        req.desktop_task = true;
        req.max_tokens_override = Some(1000);
        assert!(is_mandatory_reasoning_rejection(
            &req,
            400,
            r#"{"error":{"message":"Reasoning is mandatory"}}"#
        ));
        assert!(!is_mandatory_reasoning_rejection(
            &req,
            400,
            "invalid tool schema"
        ));
        assert!(!is_mandatory_reasoning_rejection(
            &req,
            500,
            "reasoning is mandatory"
        ));
        req.desktop_task = false;
        assert!(!is_mandatory_reasoning_rejection(
            &req,
            400,
            "reasoning is mandatory"
        ));
        req.desktop_task = true;

        let mut body = build_openai_chat_body(&req);
        assert_eq!(body["reasoning"], json!({ "enabled": false }));
        assert_eq!(body["max_tokens"], json!(1000));
        apply_openrouter_mandatory_reasoning(&mut body, &req);
        assert_eq!(
            body["reasoning"],
            json!({ "effort": "low", "exclude": true })
        );
        assert_eq!(body["max_tokens"], json!(3048));
    }
}

#[cfg(test)]
mod reasoning_tests {
    use super::{extract_delta_reasoning, ThinkChunk, ThinkTagStreamSplitter};
    use serde_json::json;

    #[test]
    fn extracts_reasoning_across_vendor_fields() {
        assert_eq!(
            extract_delta_reasoning(&json!({ "reasoning_content": "step 1" })).as_deref(),
            Some("step 1")
        );
        assert_eq!(
            extract_delta_reasoning(&json!({ "reasoning": "step 2" })).as_deref(),
            Some("step 2")
        );
        assert_eq!(
            extract_delta_reasoning(&json!({ "thinking": "step 3" })).as_deref(),
            Some("step 3")
        );
        assert_eq!(
            extract_delta_reasoning(&json!({ "thought": { "text": "step 4" } })).as_deref(),
            Some("step 4")
        );
        // OpenRouter `reasoning_details` array when top-level `reasoning` is absent
        assert_eq!(
            extract_delta_reasoning(&json!({
                "reasoning_details": [
                    { "type": "reasoning.encrypted", "data": "opaque" },
                    { "type": "reasoning.summary", "summary": "part A " },
                    { "type": "reasoning.text", "text": "part B" }
                ]
            }))
            .as_deref(),
            Some("part A part B")
        );
        // Avoid double-counting when both `reasoning` and `reasoning_details` exist
        assert_eq!(
            extract_delta_reasoning(&json!({
                "reasoning": "once",
                "reasoning_details": [{ "type": "reasoning.text", "text": "once" }]
            }))
            .as_deref(),
            Some("once")
        );
    }

    #[test]
    fn splits_think_tags_across_chunk_boundaries() {
        let mut splitter = ThinkTagStreamSplitter::new();
        let mut thinking = String::new();
        let mut text = String::new();
        for piece in [
            "  <thi",
            "nk>first ",
            "reason</th",
            "ink>\n\nFinal <think>literal</think> answer",
        ] {
            for c in splitter.push(piece) {
                match c {
                    ThinkChunk::Thinking(t) => thinking.push_str(&t),
                    ThinkChunk::Text(t) => text.push_str(&t),
                }
            }
        }
        for c in splitter.finish() {
            match c {
                ThinkChunk::Thinking(t) => thinking.push_str(&t),
                ThinkChunk::Text(t) => text.push_str(&t),
            }
        }
        assert_eq!(thinking, "first reason");
        assert_eq!(text, "Final <think>literal</think> answer");
    }

    #[test]
    fn does_not_swallow_non_think_prefix() {
        let mut splitter = ThinkTagStreamSplitter::new();
        let mut chunks = splitter.push("<this is plain");
        chunks.extend(splitter.push(" text"));
        chunks.extend(splitter.finish());
        let text: String = chunks
            .into_iter()
            .map(|c| match c {
                ThinkChunk::Text(t) => t,
                ThinkChunk::Thinking(t) => panic!("unexpected thinking: {t}"),
            })
            .collect();
        assert_eq!(text, "<this is plain text");
    }

    #[test]
    fn tool_result_images_stay_after_all_consecutive_tool_messages() {
        use super::build_openai_chat_body;
        use crate::config::models::{ApiProtocol, ResolvedModel};
        use crate::config::settings::{ThinkingBudgets, ThinkingLevel};
        use crate::llm::{
            AgentMessage, AssistantContentPart, LlmRequest, ToolResultContentPart, UserContentPart,
        };
        use std::collections::HashMap;

        let req = LlmRequest {
            model: ResolvedModel {
                id: "minimax-m4".to_string(),
                name: "MiniMax M4".to_string(),
                provider: "test".to_string(),
                api: ApiProtocol::OpenaiCompletions,
                base_url: "https://example.invalid/v1".to_string(),
                reasoning: false,
                reasoning_levels: Vec::new(),
                supports_image: true,
                desktop_profile: Default::default(),
                context_window: 128_000,
                max_tokens: 4096,
                compaction_keep_recent_tokens: None,
                headers: HashMap::new(),
                cost: None,
                auth_header: None,
                compat: None,
            },
            api_key: None,
            system_prompt: "sys".to_string(),
            messages: vec![
                AgentMessage::Assistant {
                    content: vec![
                        AssistantContentPart::ToolCall {
                            id: "call_1".to_string(),
                            name: "read".to_string(),
                            arguments: json!({"path": "a.png"}),
                        },
                        AssistantContentPart::ToolCall {
                            id: "call_2".to_string(),
                            name: "read".to_string(),
                            arguments: json!({"path": "b.png"}),
                        },
                    ],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "test".to_string(),
                    model: "minimax-m4".to_string(),
                    usage: None,
                    stop_reason: None,
                    error_message: None,
                    timestamp: 1,
                },
                AgentMessage::ToolResult {
                    tool_call_id: "call_1".to_string(),
                    tool_name: "read".to_string(),
                    content: vec![
                        ToolResultContentPart::Text {
                            text: "a".to_string(),
                        },
                        ToolResultContentPart::Image {
                            data: "QUFB".to_string(),
                            mime_type: "image/png".to_string(),
                        },
                    ],
                    is_error: false,
                    details: None,
                    timestamp: 2,
                },
                AgentMessage::ToolResult {
                    tool_call_id: "call_2".to_string(),
                    tool_name: "read".to_string(),
                    content: vec![
                        ToolResultContentPart::Text {
                            text: "b".to_string(),
                        },
                        ToolResultContentPart::Image {
                            data: "QkJC".to_string(),
                            mime_type: "image/png".to_string(),
                        },
                    ],
                    is_error: false,
                    details: None,
                    timestamp: 3,
                },
                AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "继续".to_string(),
                    }],
                    timestamp: 4,
                },
            ],
            tools: Vec::new(),
            thinking_level: ThinkingLevel::Off,
            thinking_budgets: ThinkingBudgets::default(),
            desktop_task: false,
            max_tokens_override: None,
            extra_headers: HashMap::new(),
            session_id: None,
        };

        let body = build_openai_chat_body(&req);
        let roles: Vec<&str> = body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["role"].as_str().unwrap())
            .collect();
        assert_eq!(roles, ["system", "assistant", "tool", "tool", "user"]);
        assert_eq!(body["messages"][2]["tool_call_id"], "call_1");
        assert_eq!(body["messages"][3]["tool_call_id"], "call_2");
        let user_parts = body["messages"][4]["content"].as_array().unwrap();
        assert_eq!(user_parts.len(), 3);
        assert_eq!(user_parts[0]["type"], "image_url");
        assert_eq!(user_parts[1]["type"], "image_url");
        assert_eq!(user_parts[2], json!({ "type": "text", "text": "继续" }));
    }

    #[test]
    fn done_marker_without_finish_reason_requires_text_or_tool_calls() {
        use super::is_openai_chat_stream_complete;

        assert!(!is_openai_chat_stream_complete(false, true, false, false));
        assert!(is_openai_chat_stream_complete(false, true, true, false));
        assert!(is_openai_chat_stream_complete(false, true, false, true));
        assert!(is_openai_chat_stream_complete(true, false, false, false));
        assert!(!is_openai_chat_stream_complete(false, false, true, true));
    }
}
