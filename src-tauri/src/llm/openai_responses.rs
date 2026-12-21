use std::collections::{HashMap, HashSet};

use async_trait::async_trait;
use eventsource_stream::Eventsource;
use futures::StreamExt;
use serde_json::{json, Value};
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
        let body = build_responses_body(&req);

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
        // Arguments for `function_call_arguments.delta` whose item was never announced by
        // `output_item.added`; flushed when `output_item.done` supplies the name.
        let mut unnamed_call_args: HashMap<String, String> = HashMap::new();
        let mut emitted_call_args: HashSet<usize> = HashSet::new();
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
                        let idx = next_idx;
                        next_idx += 1;
                        if !item_id.is_empty() {
                            item_to_idx.insert(item_id, idx);
                        } else if kind == "reasoning" {
                            unnamed_thinking_idx = Some(idx);
                        } else if kind == "message" {
                            unnamed_text_idx = Some(idx);
                        }
                        match kind {
                            "reasoning" => {
                                let _ =
                                    tx.send(LlmStreamEvent::ThinkingStart { content_index: idx });
                            }
                            "function_call" => {
                                saw_tool_call = true;
                                let call_id = item_obj
                                    .get("call_id")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let name = item_obj
                                    .get("name")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let _ = tx.send(LlmStreamEvent::ToolCallStart {
                                    content_index: idx,
                                    id: call_id,
                                    name,
                                });
                            }
                            _ => {}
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
                "response.function_call_arguments.delta" => {
                    let item_id = val.get("item_id").and_then(|v| v.as_str()).unwrap_or("");
                    if !item_id.is_empty() {
                        if let Some(&idx) = item_to_idx.get(item_id) {
                            if let Some(delta) = val.get("delta").and_then(|v| v.as_str()) {
                                if !delta.is_empty() {
                                    emitted_call_args.insert(idx);
                                }
                                let _ = tx.send(LlmStreamEvent::ToolCallArgsDelta {
                                    content_index: idx,
                                    partial_json: delta.to_string(),
                                });
                            }
                        } else {
                            // Non-standard proxies may skip `output_item.added`; buffer the
                            // shards instead of dropping them. `ToolCallStart` is deferred
                            // until `output_item.done` so the block gets a real `name`.
                            unnamed_call_args
                                .entry(item_id.to_string())
                                .or_default()
                                .push_str(val.get("delta").and_then(|v| v.as_str()).unwrap_or(""));
                        }
                    }
                }
                "response.function_call_arguments.done" => {
                    let item_id = val.get("item_id").and_then(|v| v.as_str()).unwrap_or("");
                    let args_str = val.get("arguments").and_then(|v| v.as_str()).unwrap_or("");
                    if !item_id.is_empty() && !args_str.is_empty() {
                        if let Some(&idx) = item_to_idx.get(item_id) {
                            if emitted_call_args.insert(idx) {
                                let _ = tx.send(LlmStreamEvent::ToolCallArgsDelta {
                                    content_index: idx,
                                    partial_json: args_str.to_string(),
                                });
                            }
                        } else {
                            let buf = unnamed_call_args.entry(item_id.to_string()).or_default();
                            if buf.is_empty() {
                                buf.push_str(args_str);
                            }
                        }
                    }
                }
                "response.output_item.done" => {
                    if let Some(item_obj) = val.get("item") {
                        let item_type = item_obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        let raw_item_id = item_obj.get("id").and_then(|v| v.as_str()).unwrap_or("");
                        let call_id = item_obj
                            .get("call_id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let item_id = if !raw_item_id.is_empty() {
                            raw_item_id
                        } else {
                            call_id
                        };
                        let item_args = item_obj
                            .get("arguments")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        if item_type == "function_call" {
                            if let Some(idx) = item_to_idx.get(item_id).copied() {
                                if !item_args.is_empty() && emitted_call_args.insert(idx) {
                                    let _ = tx.send(LlmStreamEvent::ToolCallArgsDelta {
                                        content_index: idx,
                                        partial_json: item_args.to_string(),
                                    });
                                }
                                let _ = tx.send(LlmStreamEvent::ToolCallEnd { content_index: idx });
                            } else if !item_id.is_empty() {
                                saw_tool_call = true;
                                let idx = next_idx;
                                next_idx += 1;
                                item_to_idx.insert(item_id.to_string(), idx);
                                let _ = tx.send(LlmStreamEvent::ToolCallStart {
                                    content_index: idx,
                                    id: if !call_id.is_empty() {
                                        call_id
                                    } else {
                                        item_id
                                    }
                                    .to_string(),
                                    name: item_obj
                                        .get("name")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string(),
                                });
                                if let Some(buf) = unnamed_call_args.remove(item_id) {
                                    if !buf.is_empty() {
                                        emitted_call_args.insert(idx);
                                        let _ = tx.send(LlmStreamEvent::ToolCallArgsDelta {
                                            content_index: idx,
                                            partial_json: buf,
                                        });
                                    }
                                } else if !item_args.is_empty() {
                                    emitted_call_args.insert(idx);
                                    let _ = tx.send(LlmStreamEvent::ToolCallArgsDelta {
                                        content_index: idx,
                                        partial_json: item_args.to_string(),
                                    });
                                }
                                let _ = tx.send(LlmStreamEvent::ToolCallEnd { content_index: idx });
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

pub fn build_responses_body(req: &LlmRequest) -> Value {
    let mut input: Vec<Value> = Vec::new();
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
                        AssistantContentPart::Thinking {
                            thinking_signature: Some(sig),
                            ..
                        } if !sig.is_empty() && *api == ApiProtocol::OpenaiResponses => {
                            if let Ok(item) = serde_json::from_str::<Value>(sig) {
                                if item.get("type").and_then(|v| v.as_str()) == Some("reasoning") {
                                    if !text_parts.is_empty() {
                                        input.push(json!({
                                            "role": "assistant",
                                            "content": std::mem::take(&mut text_parts)
                                        }));
                                    }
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

    let mut body = json!({
        "model": req.model.id,
        "instructions": req.system_prompt,
        "input": input,
        "max_output_tokens": req.max_tokens_override.unwrap_or(req.model.max_tokens),
        "stream": true
    });

    if !req.tools.is_empty() {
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
        if let Some(obj) = body.as_object_mut() {
            obj.insert("tools".to_string(), Value::Array(tools_json));
        }
    }

    if let Some(effort) = req.reasoning_effort() {
        if let Some(obj) = body.as_object_mut() {
            obj.insert(
                "reasoning".to_string(),
                json!({ "effort": effort, "summary": "auto" }),
            );
        }
    }

    let store = req
        .model
        .compat
        .as_ref()
        .and_then(|c| c.supports_store)
        .unwrap_or(false);
    if let Some(obj) = body.as_object_mut() {
        obj.insert("store".to_string(), json!(store));
        if req.model.reasoning {
            obj.insert(
                "include".to_string(),
                json!(["reasoning.encrypted_content"]),
            );
        }
    }

    if let Some(ref sid) = req.session_id {
        if !sid.is_empty() {
            if let Some(obj) = body.as_object_mut() {
                obj.insert("prompt_cache_key".to_string(), json!(sid));
            }
        }
    }

    if let Some(retention) = resolve_prompt_cache_retention(req) {
        if let Some(obj) = body.as_object_mut() {
            obj.insert("prompt_cache_retention".to_string(), json!(retention));
        }
    }

    body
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
}
