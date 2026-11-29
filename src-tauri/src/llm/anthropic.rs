use async_trait::async_trait;
use eventsource_stream::Eventsource;
use futures::StreamExt;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::config::models::ApiProtocol;
use crate::config::settings::ThinkingLevel;
use crate::error::{AppError, AppResult};
use crate::llm::{
    is_retryable_status, parse_retry_after_ms, AgentMessage, AssistantContentPart, LlmProvider,
    LlmRequest, LlmStreamEvent, StopReason, TokenUsage, ToolResultContentPart, UserContentPart,
};

pub struct AnthropicProvider {
    client: reqwest::Client,
}

impl AnthropicProvider {
    pub fn new(client: reqwest::Client) -> Self {
        Self { client }
    }
}

#[async_trait]
impl LlmProvider for AnthropicProvider {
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

        let endpoint = format!("{}/v1/messages", req.model.base_url.trim_end_matches('/'));
        let body = build_anthropic_body(&req);

        let mut builder = self
            .client
            .post(&endpoint)
            .header("anthropic-version", "2023-06-01")
            .header("content-type", "application/json");
        match req.model.auth_header {
            Some(false) => {}
            Some(true) if !api_key.is_empty() => {
                builder = builder.header("authorization", format!("Bearer {api_key}"));
            }
            None if !api_key.is_empty() => {
                builder = builder.header("x-api-key", api_key);
            }
            _ => {}
        }

        for (k, v) in &req.model.headers {
            builder = builder.header(k, v);
        }
        for (k, v) in &req.extra_headers {
            builder = builder.header(k, v);
        }
        if resolve_anthropic_cache_ttl(&req) == Some("1h") {
            let has_beta = req
                .model
                .headers
                .keys()
                .chain(req.extra_headers.keys())
                .any(|k| k.eq_ignore_ascii_case("anthropic-beta"));
            if !has_beta {
                builder = builder.header("anthropic-beta", "extended-cache-ttl-2025-04-11");
            }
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
                message: format!("Anthropic HTTP {status}: {err_text}"),
                retryable: is_retryable_status(status),
                retry_after_ms: retry_after,
            });
            return Ok(());
        }

        if let Err(content_type) = crate::llm::ensure_sse_content_type(&response) {
            let _ = tx.send(LlmStreamEvent::Error {
                message: format!(
                    "Anthropic returned non-SSE response (HTTP {status}, {content_type})"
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
        let mut active_block_types: std::collections::HashMap<usize, String> =
            std::collections::HashMap::new();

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
                        message: format!("Anthropic SSE parse error: {e}"),
                        retryable: true,
                        retry_after_ms: None,
                    });
                    return Ok(());
                }
            };

            if event.data.trim().is_empty() {
                continue;
            }

            let val: Value = match serde_json::from_str(&event.data) {
                Ok(v) => v,
                Err(_) => continue,
            };

            let event_type = if event.event.is_empty() {
                val.get("type").and_then(|v| v.as_str()).unwrap_or("")
            } else {
                event.event.as_str()
            };
            match event_type {
                "message_start" => {
                    if let Some(u) = val.pointer("/message/usage") {
                        usage.input = u.get("input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                        usage.cache_read = u
                            .get("cache_read_input_tokens")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(0);
                        usage.cache_write = u
                            .get("cache_creation_input_tokens")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(0);
                    }
                }
                "content_block_start" => {
                    let idx = val.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                    if let Some(cb) = val.get("content_block") {
                        let btype = cb.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        active_block_types.insert(idx, btype.to_string());
                        match btype {
                            "thinking" => {
                                let _ =
                                    tx.send(LlmStreamEvent::ThinkingStart { content_index: idx });
                                if let Some(initial) = cb.get("thinking").and_then(|v| v.as_str()) {
                                    if !initial.is_empty() {
                                        let _ = tx.send(LlmStreamEvent::ThinkingDelta {
                                            content_index: idx,
                                            delta: initial.to_string(),
                                        });
                                    }
                                }
                            }
                            "tool_use" => {
                                let id = cb
                                    .get("id")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let name = cb
                                    .get("name")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let _ = tx.send(LlmStreamEvent::ToolCallStart {
                                    content_index: idx,
                                    id,
                                    name,
                                });
                            }
                            _ => {}
                        }
                    }
                }
                "content_block_delta" => {
                    let idx = val.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                    if let Some(delta) = val.get("delta") {
                        let is_thinking_block =
                            active_block_types.get(&idx).map(|s| s.as_str()) == Some("thinking");
                        match delta.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                            "text_delta" => {
                                if let Some(text) = delta.get("text").and_then(|v| v.as_str()) {
                                    if is_thinking_block {
                                        let _ = tx.send(LlmStreamEvent::ThinkingDelta {
                                            content_index: idx,
                                            delta: text.to_string(),
                                        });
                                    } else {
                                        let _ = tx.send(LlmStreamEvent::TextDelta {
                                            content_index: idx,
                                            delta: text.to_string(),
                                        });
                                    }
                                }
                            }
                            "thinking_delta" => {
                                if let Some(thinking) = delta
                                    .get("thinking")
                                    .or_else(|| delta.get("text"))
                                    .and_then(|v| v.as_str())
                                {
                                    let _ = tx.send(LlmStreamEvent::ThinkingDelta {
                                        content_index: idx,
                                        delta: thinking.to_string(),
                                    });
                                }
                            }
                            "signature_delta" => {
                                if let Some(sig) = delta.get("signature").and_then(|v| v.as_str()) {
                                    let _ = tx.send(LlmStreamEvent::ThinkingSignature {
                                        content_index: idx,
                                        signature: sig.to_string(),
                                    });
                                }
                            }
                            "input_json_delta" => {
                                if let Some(pj) = delta.get("partial_json").and_then(|v| v.as_str())
                                {
                                    let _ = tx.send(LlmStreamEvent::ToolCallArgsDelta {
                                        content_index: idx,
                                        partial_json: pj.to_string(),
                                    });
                                }
                            }
                            _ => {}
                        }
                    }
                }
                "content_block_stop" => {
                    let idx = val.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                    if active_block_types.get(&idx).map(|s| s.as_str()) == Some("tool_use") {
                        let _ = tx.send(LlmStreamEvent::ToolCallEnd { content_index: idx });
                    }
                }
                "message_delta" => {
                    if let Some(sr) = val.pointer("/delta/stop_reason").and_then(|v| v.as_str()) {
                        stop_reason = match sr {
                            "tool_use" => StopReason::ToolUse,
                            "max_tokens" => StopReason::Length,
                            "refusal" => StopReason::Error,
                            _ => StopReason::Stop,
                        };
                    }
                    if let Some(u) = val.get("usage") {
                        if let Some(v) = u
                            .get("input_tokens")
                            .and_then(|v| v.as_u64())
                            .filter(|&v| v > 0 || usage.input == 0)
                        {
                            usage.input = v;
                        }
                        if let Some(v) = u
                            .get("cache_read_input_tokens")
                            .and_then(|v| v.as_u64())
                            .filter(|&v| v > 0 || usage.cache_read == 0)
                        {
                            usage.cache_read = v;
                        }
                        if let Some(v) = u
                            .get("cache_creation_input_tokens")
                            .and_then(|v| v.as_u64())
                            .filter(|&v| v > 0 || usage.cache_write == 0)
                        {
                            usage.cache_write = v;
                        }
                        if let Some(out) = u.get("output_tokens").and_then(|v| v.as_u64()) {
                            usage.output = out;
                        }
                    }
                }
                "message_stop" => {
                    usage.total_tokens =
                        usage.input + usage.output + usage.cache_read + usage.cache_write;
                    let _ = tx.send(LlmStreamEvent::Usage(usage.clone()));
                    let _ = tx.send(LlmStreamEvent::Done {
                        stop_reason: stop_reason.clone(),
                    });
                    return Ok(());
                }
                "error" => {
                    let msg = crate::llm::sanitize_error_body(
                        val.pointer("/error/message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("Anthropic stream error"),
                    );
                    let err_type = val
                        .pointer("/error/type")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let retryable = matches!(
                        err_type,
                        "overloaded_error"
                            | "rate_limit_error"
                            | "api_error"
                            | "timeout_error"
                            | "server_error"
                    );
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
            message: "Anthropic stream terminated unexpectedly before message_stop".to_string(),
            retryable: true,
            retry_after_ms: None,
        });
        Ok(())
    }
}

pub fn build_anthropic_body(req: &LlmRequest) -> Value {
    let mut messages = convert_messages_to_anthropic(&req.messages);
    let cache_ctrl = anthropic_cache_control(resolve_anthropic_cache_ttl(req));

    // Place incremental prompt-caching checkpoints (at most 4 total across tools + system + 2 messages)
    let len = messages.len();
    if len >= 3 {
        attach_ephemeral_cache(&mut messages[len - 3], &cache_ctrl);
    }
    if let Some(last_msg) = messages.last_mut() {
        attach_ephemeral_cache(last_msg, &cache_ctrl);
    }

    let mut max_tokens = req.max_tokens_override.unwrap_or(req.model.max_tokens);
    let thinking_budget = if req.model.reasoning && req.thinking_level != ThinkingLevel::Off {
        req.thinking_budgets.budget_for(req.thinking_level)
    } else {
        None
    };

    if let Some(budget) = thinking_budget {
        if max_tokens <= budget {
            max_tokens = budget + 4096;
        }
    }

    let mut body = json!({
        "model": req.model.id,
        "max_tokens": max_tokens,
        "stream": true,
        "messages": messages,
    });
    if !req.system_prompt.trim().is_empty() {
        if let Some(obj) = body.as_object_mut() {
            obj.insert(
                "system".to_string(),
                json!([{
                    "type": "text",
                    "text": req.system_prompt,
                    "cache_control": cache_ctrl.clone()
                }]),
            );
        }
    }

    if !req.tools.is_empty() {
        let mut tools_json: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                json!({
                    "name": t.name,
                    "description": t.description,
                    "input_schema": t.parameters
                })
            })
            .collect();
        if let Some(last_tool) = tools_json.last_mut().and_then(|v| v.as_object_mut()) {
            last_tool.insert("cache_control".to_string(), cache_ctrl);
        }
        if let Some(obj) = body.as_object_mut() {
            obj.insert("tools".to_string(), Value::Array(tools_json));
        }
    }

    if let Some(budget) = thinking_budget {
        if let Some(obj) = body.as_object_mut() {
            obj.insert(
                "thinking".to_string(),
                json!({ "type": "enabled", "budget_tokens": budget }),
            );
        }
    }

    body
}

fn convert_messages_to_anthropic(messages: &[AgentMessage]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();

    for msg in messages {
        match msg {
            AgentMessage::User { content, .. } => {
                let mut parts: Vec<Value> = content
                    .iter()
                    .filter_map(|p| match p {
                        UserContentPart::Text { text } => {
                            if text.is_empty() {
                                None
                            } else {
                                Some(json!({ "type": "text", "text": text }))
                            }
                        }
                        UserContentPart::Image { data, mime_type } => Some(json!({
                            "type": "image",
                            "source": { "type": "base64", "media_type": mime_type, "data": data }
                        })),
                    })
                    .collect();
                if parts.is_empty() {
                    parts.push(json!({ "type": "text", "text": " " }));
                }
                push_merged_anthropic_msg(&mut out, "user", parts);
            }
            AgentMessage::Assistant { content, api, .. } => {
                let allow_thinking_signatures = *api == ApiProtocol::AnthropicMessages;
                let mut parts: Vec<Value> = Vec::new();
                for p in content {
                    match p {
                        AssistantContentPart::Thinking {
                            thinking,
                            thinking_signature: Some(sig),
                        } if allow_thinking_signatures
                            && !thinking.is_empty()
                            && !sig.is_empty() =>
                        {
                            parts.push(json!({
                                "type": "thinking",
                                "thinking": thinking,
                                "signature": sig
                            }));
                        }
                        AssistantContentPart::Thinking { .. } => {
                            // Skip unsigned thinking blocks from other providers/models
                        }
                        AssistantContentPart::Text { text } if !text.is_empty() => {
                            parts.push(json!({ "type": "text", "text": text }));
                        }
                        AssistantContentPart::ToolCall {
                            id,
                            name,
                            arguments,
                        } => {
                            parts.push(json!({
                                "type": "tool_use",
                                "id": id,
                                "name": name,
                                "input": arguments
                            }));
                        }
                        _ => {}
                    }
                }
                if !parts.is_empty() {
                    push_merged_anthropic_msg(&mut out, "assistant", parts);
                }
            }
            AgentMessage::ToolResult {
                tool_call_id,
                content,
                is_error,
                ..
            } => {
                let inner: Vec<Value> = content
                    .iter()
                    .map(|p| match p {
                        ToolResultContentPart::Text { text } => {
                            json!({ "type": "text", "text": text })
                        }
                        ToolResultContentPart::Image { data, mime_type } => json!({
                            "type": "image",
                            "source": { "type": "base64", "media_type": mime_type, "data": data }
                        }),
                    })
                    .collect();
                let block = json!({
                    "type": "tool_result",
                    "tool_use_id": tool_call_id,
                    "content": inner,
                    "is_error": is_error
                });
                push_merged_anthropic_msg(&mut out, "user", vec![block]);
            }
        }
    }

    out
}

fn resolve_anthropic_cache_ttl(req: &LlmRequest) -> Option<&'static str> {
    let raw = req
        .model
        .compat
        .as_ref()
        .and_then(|c| c.cache_ttl.as_deref())
        .map(str::trim)?;
    if raw.eq_ignore_ascii_case("1h") {
        Some("1h")
    } else {
        None
    }
}

fn anthropic_cache_control(ttl: Option<&str>) -> Value {
    match ttl {
        Some("1h") => json!({ "type": "ephemeral", "ttl": "1h" }),
        _ => json!({ "type": "ephemeral" }),
    }
}

fn attach_ephemeral_cache(msg: &mut Value, cache_ctrl: &Value) {
    if let Some(arr) = msg.get_mut("content").and_then(|c| c.as_array_mut()) {
        // Anthropic rejects `cache_control` on `thinking` blocks; attach to last non-thinking block
        for part in arr.iter_mut().rev() {
            if part.get("type").and_then(|t| t.as_str()) == Some("thinking") {
                continue;
            }
            if let Some(obj) = part.as_object_mut() {
                obj.insert("cache_control".to_string(), cache_ctrl.clone());
                break;
            }
        }
    }
}

fn push_merged_anthropic_msg(out: &mut Vec<Value>, role: &str, mut parts: Vec<Value>) {
    if let Some(last) = out.last_mut() {
        if last.get("role").and_then(|r| r.as_str()) == Some(role) {
            if let Some(arr) = last.get_mut("content").and_then(|c| c.as_array_mut()) {
                arr.append(&mut parts);
                return;
            }
        }
    }
    out.push(json!({ "role": role, "content": parts }));
}
