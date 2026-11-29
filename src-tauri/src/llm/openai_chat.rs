use std::collections::HashMap;

use async_trait::async_trait;
use eventsource_stream::Eventsource;
use futures::StreamExt;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::llm::{
    apply_inclusive_prompt_usage, is_retryable_status, parse_retry_after_ms, AgentMessage,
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
        let body = build_openai_chat_body(&req);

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
            res = builder.json(&body).send() => res.map_err(|e| AppError::Http(e.without_url()))?,
        };

        let status = response.status().as_u16();
        if !response.status().is_success() {
            let retry_after = parse_retry_after_ms(response.headers());
            let err_text =
                crate::llm::sanitize_error_body(&response.text().await.unwrap_or_default());
            let _ = tx.send(LlmStreamEvent::Error {
                message: format!("OpenAI-Compat HTTP {status}: {err_text}"),
                retryable: is_retryable_status(status),
                retry_after_ms: retry_after,
            });
            return Ok(());
        }

        if let Err(content_type) = crate::llm::ensure_sse_content_type(&response) {
            let _ = tx.send(LlmStreamEvent::Error {
                message: format!(
                    "OpenAI-Compat returned non-SSE response (HTTP {status}, {content_type})"
                ),
                retryable: false,
                retry_after_ms: None,
            });
            return Ok(());
        }
        let _ = tx.send(LlmStreamEvent::Start);

        let mut stream = response.bytes_stream().eventsource();
        let mut usage = TokenUsage::default();
        let mut stop_reason = StopReason::Stop;

        let mut thinking_idx: Option<usize> = None;
        let mut text_idx: Option<usize> = None;
        let mut next_block_idx: usize = 0;
        let mut tool_idx_map: HashMap<usize, usize> = HashMap::new();
        let mut tool_key_map: HashMap<String, usize> = HashMap::new();
        let mut fallback_tool_pos: usize = 1000;
        let mut last_tool_pos: Option<usize> = None;
        let mut prev_frame_positions: Vec<usize> = Vec::new();
        let mut saw_tool_calls = false;
        let mut saw_terminal_frame = false;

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
                saw_terminal_frame = true;
                break;
            }

            let val: Value = match serde_json::from_str(data) {
                Ok(v) => v,
                Err(_) => continue,
            };

            if let Some(err_val) = val.get("error").filter(|v| !v.is_null()) {
                let msg = err_val
                    .get("message")
                    .and_then(|v| v.as_str())
                    .or_else(|| err_val.as_str())
                    .unwrap_or("OpenAI-Compat stream error")
                    .to_string();
                let code = err_val.get("code").and_then(|v| v.as_str()).unwrap_or("");
                let err_type = err_val.get("type").and_then(|v| v.as_str()).unwrap_or("");
                let retryable = matches!(
                    code,
                    "rate_limit_exceeded" | "server_error" | "overloaded" | "timeout"
                ) || matches!(
                    err_type,
                    "rate_limit_error"
                        | "server_error"
                        | "overloaded_error"
                        | "timeout_error"
                        | "api_error"
                );
                let _ = tx.send(LlmStreamEvent::Error {
                    message: msg,
                    retryable,
                    retry_after_ms: None,
                });
                return Ok(());
            }

            if let Some(u) = val.get("usage").filter(|u| !u.is_null()) {
                let raw_prompt = u.get("prompt_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                let output = u
                    .get("completion_tokens")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let cached = u
                    .pointer("/prompt_tokens_details/cached_tokens")
                    .or_else(|| u.get("prompt_cache_hit_tokens"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let total = u.get("total_tokens").and_then(|v| v.as_u64());
                apply_inclusive_prompt_usage(&mut usage, raw_prompt, output, cached, total);
            }

            let Some(choice) = val.pointer("/choices/0") else {
                continue;
            };

            if let Some(fr) = choice.get("finish_reason").and_then(|v| v.as_str()) {
                saw_terminal_frame = true;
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

            // DeepSeek / OpenRouter reasoning delta
            let reasoning_str = delta
                .get("reasoning_content")
                .or_else(|| delta.get("reasoning"))
                .and_then(|v| v.as_str());
            if let Some(r) = reasoning_str {
                if !r.is_empty() {
                    let idx = *thinking_idx.get_or_insert_with(|| {
                        let i = next_block_idx;
                        next_block_idx += 1;
                        let _ = tx.send(LlmStreamEvent::ThinkingStart { content_index: i });
                        i
                    });
                    let _ = tx.send(LlmStreamEvent::ThinkingDelta {
                        content_index: idx,
                        delta: r.to_string(),
                    });
                }
            }

            if let Some(text) = delta.get("content").and_then(|v| v.as_str()) {
                if !text.is_empty() {
                    let idx = *text_idx.get_or_insert_with(|| {
                        let i = next_block_idx;
                        next_block_idx += 1;
                        i
                    });
                    let _ = tx.send(LlmStreamEvent::TextDelta {
                        content_index: idx,
                        delta: text.to_string(),
                    });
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

        if !saw_terminal_frame {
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
        if usage.total_tokens > 0 || usage.input > 0 {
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
    // Find index of last User message so reasoning_content is only kept inside the active turn
    let last_user_idx = req
        .messages
        .iter()
        .rposition(|m| matches!(m, AgentMessage::User { .. }))
        .unwrap_or(0);

    for (idx, msg) in req.messages.iter().enumerate() {
        match msg {
            AgentMessage::User { content, .. } => {
                let has_image = content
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
                    let parts: Vec<Value> = content
                        .iter()
                        .map(|p| match p {
                            UserContentPart::Text { text } => {
                                json!({ "type": "text", "text": text })
                            }
                            UserContentPart::Image { data, mime_type } => json!({
                                "type": "image_url",
                                "image_url": { "url": format!("data:{mime_type};base64,{data}") }
                            }),
                        })
                        .collect();
                    messages.push(json!({ "role": "user", "content": parts }));
                }
            }
            AgentMessage::Assistant { content, .. } => {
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
                let mut images: Vec<(String, String)> = Vec::new();
                for p in content {
                    match p {
                        ToolResultContentPart::Text { text } => text_parts.push(text.clone()),
                        ToolResultContentPart::Image { data, mime_type } => {
                            images.push((data.clone(), mime_type.clone()));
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
                if !images.is_empty() {
                    let img_parts: Vec<Value> = images
                        .into_iter()
                        .map(|(data, mime)| {
                            json!({
                                "type": "image_url",
                                "image_url": { "url": format!("data:{mime};base64,{data}") }
                            })
                        })
                        .collect();
                    messages.push(json!({ "role": "user", "content": img_parts }));
                }
            }
        }
    }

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
    if allow_reasoning_effort {
        if let Some(effort) = req.model.resolve_reasoning_effort(req.thinking_level) {
            if let Some(obj) = body.as_object_mut() {
                obj.insert("reasoning_effort".to_string(), json!(effort));
            }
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
