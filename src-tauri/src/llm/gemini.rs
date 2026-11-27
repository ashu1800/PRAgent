use std::collections::HashMap;

use async_trait::async_trait;
use eventsource_stream::Eventsource;
use futures::StreamExt;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::config::settings::ThinkingLevel;
use crate::error::{AppError, AppResult};
use crate::llm::{
    apply_inclusive_prompt_usage, is_retryable_status, parse_retry_after_ms, AgentMessage,
    AssistantContentPart, LlmProvider, LlmRequest, LlmStreamEvent, StopReason, TokenUsage,
    ToolResultContentPart, UserContentPart,
};

pub struct GeminiProvider {
    client: reqwest::Client,
}

struct PendingGeminiCall {
    content_index: usize,
    args_json: String,
    sent_len: usize,
}

impl GeminiProvider {
    pub fn new(client: reqwest::Client) -> Self {
        Self { client }
    }
}

#[async_trait]
impl LlmProvider for GeminiProvider {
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

        let model_id = req
            .model
            .id
            .strip_prefix("models/")
            .unwrap_or(&req.model.id);
        let endpoint = format!(
            "{}/models/{}:streamGenerateContent?alt=sse",
            req.model.base_url.trim_end_matches('/'),
            model_id
        );
        let body = build_gemini_body(&req);

        let mut builder = self
            .client
            .post(&endpoint)
            .header("content-type", "application/json");
        match req.model.auth_header {
            Some(false) => {}
            Some(true) if !api_key.is_empty() => {
                builder = builder.header("authorization", format!("Bearer {api_key}"));
            }
            None if !api_key.is_empty() => {
                builder = builder.header("x-goog-api-key", api_key);
            }
            _ => {}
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
                message: format!("Gemini HTTP {status}: {err_text}"),
                retryable: is_retryable_status(status),
                retry_after_ms: retry_after,
            });
            return Ok(());
        }

        if let Err(content_type) = crate::llm::ensure_sse_content_type(&response) {
            let _ = tx.send(LlmStreamEvent::Error {
                message: format!(
                    "Gemini returned non-SSE response (HTTP {status}, {content_type})"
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
        let mut next_idx: usize = 0;
        let mut thinking_idx: Option<usize> = None;
        let mut text_idx: Option<usize> = None;
        let mut saw_tool_call = false;
        let mut saw_finish_reason = false;
        let mut last_thought_sig: Option<String> = None;
        let mut pending_calls: HashMap<String, PendingGeminiCall> = HashMap::new();
        let mut anonymous_call_seq: usize = 0;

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
                        message: format!("Gemini SSE parse error: {e}"),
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

            if let Some(err_val) = val.get("error").filter(|v| !v.is_null()) {
                let msg = err_val
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Gemini stream error")
                    .to_string();
                let code = err_val.get("code").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
                let _ = tx.send(LlmStreamEvent::Error {
                    message: msg,
                    retryable: code == 429 || code >= 500,
                    retry_after_ms: None,
                });
                return Ok(());
            }

            if let Some(u) = val.get("usageMetadata") {
                let raw_prompt = u
                    .get("promptTokenCount")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let output = u
                    .get("candidatesTokenCount")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let cached = u
                    .get("cachedContentTokenCount")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let total = u.get("totalTokenCount").and_then(|v| v.as_u64());
                apply_inclusive_prompt_usage(&mut usage, raw_prompt, output, cached, total);
            }

            if let Some(parts) = val
                .pointer("/candidates/0/content/parts")
                .and_then(|v| v.as_array())
            {
                for part in parts {
                    let is_thought = part
                        .get("thought")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    if let Some(sig) = part.get("thoughtSignature").and_then(|v| v.as_str()) {
                        // Record thoughtSignature without concatenating duplicate opaque signatures
                        if (last_thought_sig.is_none() || is_thought)
                            && last_thought_sig.as_deref() != Some(sig)
                        {
                            last_thought_sig = Some(sig.to_string());
                            let idx = *thinking_idx.get_or_insert_with(|| {
                                let i = next_idx;
                                next_idx += 1;
                                let _ = tx.send(LlmStreamEvent::ThinkingStart { content_index: i });
                                i
                            });
                            let _ = tx.send(LlmStreamEvent::ThinkingSignature {
                                content_index: idx,
                                signature: sig.to_string(),
                            });
                        }
                    }
                    if let Some(text) = part.get("text").and_then(|v| v.as_str()) {
                        if !text.is_empty() {
                            if is_thought {
                                let idx = *thinking_idx.get_or_insert_with(|| {
                                    let i = next_idx;
                                    next_idx += 1;
                                    let _ =
                                        tx.send(LlmStreamEvent::ThinkingStart { content_index: i });
                                    i
                                });
                                let _ = tx.send(LlmStreamEvent::ThinkingDelta {
                                    content_index: idx,
                                    delta: text.to_string(),
                                });
                            } else {
                                let idx = *text_idx.get_or_insert_with(|| {
                                    let i = next_idx;
                                    next_idx += 1;
                                    i
                                });
                                let _ = tx.send(LlmStreamEvent::TextDelta {
                                    content_index: idx,
                                    delta: text.to_string(),
                                });
                            }
                        }
                    }

                    if let Some(fc) = part.get("functionCall") {
                        saw_tool_call = true;
                        let name = fc
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let official_id = fc
                            .get("id")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                        let key = official_id
                            .clone()
                            .unwrap_or_else(|| format!("name:{name}"));
                        let pending = pending_calls.entry(key.clone()).or_insert_with(|| {
                            anonymous_call_seq += 1;
                            let id = official_id
                                .clone()
                                .unwrap_or_else(|| format!("gemini_call_{anonymous_call_seq}"));
                            let idx = next_idx;
                            next_idx += 1;
                            let _ = tx.send(LlmStreamEvent::ToolCallStart {
                                content_index: idx,
                                id: id.clone(),
                                name: name.clone(),
                            });
                            PendingGeminiCall {
                                content_index: idx,
                                args_json: String::new(),
                                sent_len: 0,
                            }
                        });

                        if let Some(args) = fc.get("args") {
                            pending.args_json =
                                serde_json::to_string(args).unwrap_or_else(|_| "{}".to_string());
                        }
                        if let Some(partials) = fc.get("partialArgs").and_then(|v| v.as_array()) {
                            for partial in partials {
                                if let Some(s) = partial.as_str() {
                                    pending.args_json.push_str(s);
                                } else {
                                    pending.args_json.push_str(
                                        &serde_json::to_string(partial).unwrap_or_default(),
                                    );
                                }
                            }
                        }

                        if pending.sent_len < pending.args_json.len() {
                            let delta = pending.args_json[pending.sent_len..].to_string();
                            pending.sent_len = pending.args_json.len();
                            let _ = tx.send(LlmStreamEvent::ToolCallArgsDelta {
                                content_index: pending.content_index,
                                partial_json: delta,
                            });
                        }

                        let will_continue = fc
                            .get("willContinue")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        if !will_continue {
                            let _ = tx.send(LlmStreamEvent::ToolCallEnd {
                                content_index: pending.content_index,
                            });
                            pending_calls.remove(&key);
                        }
                    }
                }
            }

            if let Some(fr) = val
                .pointer("/candidates/0/finishReason")
                .and_then(|v| v.as_str())
            {
                saw_finish_reason = true;
                stop_reason = match fr {
                    "MAX_TOKENS" => StopReason::Length,
                    "SAFETY" | "RECITATION" | "BLOCKLIST" | "PROHIBITED_CONTENT" => {
                        let _ = tx.send(LlmStreamEvent::Error {
                            message: format!("Gemini blocked the response: {fr}"),
                            retryable: false,
                            retry_after_ms: None,
                        });
                        StopReason::Error
                    }
                    _ if saw_tool_call => StopReason::ToolUse,
                    _ => StopReason::Stop,
                };
            }
        }

        if !saw_finish_reason {
            let _ = tx.send(LlmStreamEvent::Error {
                message: "Gemini stream ended unexpectedly without finishReason".to_string(),
                retryable: true,
                retry_after_ms: None,
            });
            return Ok(());
        }

        if usage.total_tokens > 0 || usage.input > 0 {
            let _ = tx.send(LlmStreamEvent::Usage(usage));
        }
        let _ = tx.send(LlmStreamEvent::Done { stop_reason });
        Ok(())
    }
}

fn build_gemini_body(req: &LlmRequest) -> Value {
    let mut contents: Vec<Value> = Vec::new();
    let mut call_id_to_name: std::collections::HashMap<String, String> =
        std::collections::HashMap::new();

    for msg in &req.messages {
        match msg {
            AgentMessage::User { content, .. } => {
                let parts: Vec<Value> = content
                    .iter()
                    .map(|p| match p {
                        UserContentPart::Text { text } => json!({ "text": text }),
                        UserContentPart::Image { data, mime_type } => json!({
                            "inlineData": { "mimeType": mime_type, "data": data }
                        }),
                    })
                    .collect();
                push_merged_gemini(&mut contents, "user", parts);
            }
            AgentMessage::Assistant { content, api, .. } => {
                let allow_thinking_signatures =
                    *api == crate::config::models::ApiProtocol::GoogleGenerativeAi;
                let mut parts: Vec<Value> = Vec::new();
                let mut pending_sig: Option<String> = None;
                for p in content {
                    match p {
                        AssistantContentPart::Thinking {
                            thinking,
                            thinking_signature,
                        } => {
                            if !allow_thinking_signatures {
                                continue;
                            }
                            if let Some(sig) = thinking_signature {
                                pending_sig = Some(sig.clone());
                            }
                            if !thinking.is_empty() {
                                let mut obj = json!({ "thought": true, "text": thinking });
                                if let Some(sig) = thinking_signature {
                                    if let Some(map) = obj.as_object_mut() {
                                        map.insert("thoughtSignature".to_string(), json!(sig));
                                    }
                                }
                                parts.push(obj);
                            }
                        }
                        AssistantContentPart::Text { text } if !text.is_empty() => {
                            parts.push(json!({ "text": text }));
                        }
                        AssistantContentPart::ToolCall {
                            id,
                            name,
                            arguments,
                        } => {
                            call_id_to_name.insert(id.clone(), name.clone());
                            let mut obj = json!({
                                "functionCall": {
                                    "id": id,
                                    "name": name,
                                    "args": arguments
                                }
                            });
                            if let Some(sig) = pending_sig.take() {
                                if let Some(map) = obj.as_object_mut() {
                                    map.insert("thoughtSignature".to_string(), json!(sig));
                                }
                            }
                            parts.push(obj);
                        }
                        _ => {}
                    }
                }
                if !parts.is_empty() {
                    push_merged_gemini(&mut contents, "model", parts);
                }
            }
            AgentMessage::ToolResult {
                tool_call_id,
                tool_name,
                content,
                is_error,
                ..
            } => {
                let resolved_name = call_id_to_name
                    .get(tool_call_id)
                    .cloned()
                    .unwrap_or_else(|| tool_name.clone());
                let text_out: String = content
                    .iter()
                    .filter_map(|p| match p {
                        ToolResultContentPart::Text { text } => Some(text.clone()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                let response_val = if *is_error {
                    json!({ "error": text_out })
                } else {
                    json!({ "result": text_out })
                };
                let mut parts = vec![json!({
                    "functionResponse": {
                        "id": tool_call_id,
                        "name": resolved_name,
                        "response": response_val
                    }
                })];
                for p in content {
                    if let ToolResultContentPart::Image { data, mime_type } = p {
                        parts.push(json!({
                            "inlineData": { "mimeType": mime_type, "data": data }
                        }));
                    }
                }
                push_merged_gemini(&mut contents, "user", parts);
            }
        }
    }

    let mut gen_config = serde_json::Map::new();
    gen_config.insert(
        "maxOutputTokens".to_string(),
        json!(req.max_tokens_override.unwrap_or(req.model.max_tokens)),
    );
    if req.model.reasoning && req.thinking_level != ThinkingLevel::Off {
        let is_gemini_3 = req.model.id.to_ascii_lowercase().contains("gemini-3");
        if is_gemini_3 {
            let level = match req.thinking_level {
                ThinkingLevel::Minimal | ThinkingLevel::Low => "low",
                _ => "high",
            };
            gen_config.insert(
                "thinkingConfig".to_string(),
                json!({ "thinkingLevel": level, "includeThoughts": true }),
            );
        } else if let Some(budget) = req.thinking_budgets.budget_for(req.thinking_level) {
            gen_config.insert(
                "thinkingConfig".to_string(),
                json!({ "thinkingBudget": budget, "includeThoughts": true }),
            );
        }
    }

    let mut body = json!({
        "systemInstruction": { "parts": [{ "text": req.system_prompt }] },
        "contents": contents,
        "generationConfig": Value::Object(gen_config)
    });

    if !req.tools.is_empty() {
        let decls: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                json!({
                    "name": t.name,
                    "description": t.description,
                    "parameters": t.parameters
                })
            })
            .collect();
        if let Some(obj) = body.as_object_mut() {
            obj.insert(
                "tools".to_string(),
                json!([{ "functionDeclarations": decls }]),
            );
        }
    }

    body
}

fn push_merged_gemini(out: &mut Vec<Value>, role: &str, mut parts: Vec<Value>) {
    if let Some(last) = out.last_mut() {
        if last.get("role").and_then(|r| r.as_str()) == Some(role) {
            if let Some(arr) = last.get_mut("parts").and_then(|c| c.as_array_mut()) {
                arr.append(&mut parts);
                return;
            }
        }
    }
    out.push(json!({ "role": role, "parts": parts }));
}
