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
    apply_inclusive_prompt_usage_partial, fail_unless_stream, is_retryable_status,
    sanitize_error_body, AgentMessage, AssistantContentPart, LlmProvider, LlmRequest,
    LlmStreamEvent, StopReason, TokenUsage, ToolResultContentPart, UserContentPart,
};

pub struct GeminiProvider {
    client: reqwest::Client,
}

struct PendingGeminiCall {
    content_index: usize,
    args_json: String,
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
            res = builder.json(&super::request_body::RequestBody(&body)).send() => res.map_err(|e| AppError::Http(e.without_url()))?,
        };

        let Some(response) = fail_unless_stream(&tx, "Gemini", response).await else {
            return Ok(());
        };
        let _ = tx.send(LlmStreamEvent::Start);

        let mut stream = super::strip_leading_utf8_bom(response.bytes_stream()).eventsource();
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
        // Key of the last id-less part that carried `willContinue: true`; taken by the
        // next id-less part so its `partialArgs` append to that call.
        let mut last_anon_key: Option<String> = None;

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
                let msg = sanitize_error_body(
                    err_val
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Gemini stream error"),
                );
                // Some proxies send `code` as a numeric string (e.g. "429").
                let code = err_val
                    .get("code")
                    .and_then(|v| {
                        v.as_u64()
                            .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
                    })
                    .unwrap_or(0);
                let status_retryable = matches!(
                    err_val.get("status").and_then(|v| v.as_str()),
                    Some("RESOURCE_EXHAUSTED" | "UNAVAILABLE" | "INTERNAL" | "DEADLINE_EXCEEDED")
                );
                let _ = tx.send(LlmStreamEvent::Error {
                    message: msg,
                    retryable: status_retryable
                        || u16::try_from(code).is_ok_and(is_retryable_status),
                    retry_after_ms: None,
                });
                return Ok(());
            }

            if let Some(u) = val.get("usageMetadata") {
                let raw_prompt = u.get("promptTokenCount").and_then(|v| v.as_u64());
                let candidates = u.get("candidatesTokenCount").and_then(|v| v.as_u64());
                let thoughts = u.get("thoughtsTokenCount").and_then(|v| v.as_u64());
                let output = match (candidates, thoughts) {
                    (Some(c), Some(t)) => Some(c.saturating_add(t)),
                    (Some(c), None) => Some(c),
                    (None, Some(t)) => Some(t),
                    (None, None) => None,
                };
                let cached = u.get("cachedContentTokenCount").and_then(|v| v.as_u64());
                let total = u.get("totalTokenCount").and_then(|v| v.as_u64());
                apply_inclusive_prompt_usage_partial(&mut usage, raw_prompt, output, cached, total);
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
                    if let Some(sig) = part
                        .get("thoughtSignature")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        // 仅暂存最新的非空签名，避免 runner 将多段不透明签名拼接成非法 token；
                        // 同时兼容 functionCall part 携带的新 thoughtSignature。
                        if is_thought
                            || part.get("functionCall").is_some()
                            || last_thought_sig.is_none()
                        {
                            last_thought_sig = Some(sig.to_string());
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
                        let will_continue = fc
                            .get("willContinue")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        // Official Gemini `functionCall`s carry no id, and parallel calls to the
                        // same tool are common: without an id every part is a *new* call unless
                        // the previous part explicitly said `willContinue: true`.
                        let key =
                            official_id
                                .clone()
                                .unwrap_or_else(|| match last_anon_key.take() {
                                    Some(k) => k,
                                    None => {
                                        anonymous_call_seq += 1;
                                        format!("anon:{anonymous_call_seq}")
                                    }
                                });
                        let pending = pending_calls.entry(key.clone()).or_insert_with(|| {
                            // 请求内序号在下一轮会从头开始，不能拿它绑定跨轮工具结果和文件收据。
                            let id = official_id.clone().unwrap_or_else(|| {
                                format!("gemini_call_{}", uuid::Uuid::new_v4().simple())
                            });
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
                            }
                        });

                        if let Some(args) = fc.get("args") {
                            // Gemini may send a full args object after partialArgs. Keep all
                            // argument data buffered until the call is final so a non-prefix
                            // full object can replace the partial stream without corrupting JSON.
                            pending.args_json =
                                serde_json::to_string(args).unwrap_or_else(|_| "{}".to_string());
                        } else if let Some(partials) =
                            fc.get("partialArgs").and_then(|v| v.as_array())
                        {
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

                        if will_continue {
                            if official_id.is_none() {
                                last_anon_key = Some(key);
                            }
                        } else {
                            if !pending.args_json.is_empty() {
                                let _ = tx.send(LlmStreamEvent::ToolCallArgsDelta {
                                    content_index: pending.content_index,
                                    partial_json: std::mem::take(&mut pending.args_json),
                                });
                            }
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

        if let Some(sig) = last_thought_sig {
            let idx = *thinking_idx.get_or_insert_with(|| {
                let i = next_idx;
                next_idx += 1;
                let _ = tx.send(LlmStreamEvent::ThinkingStart { content_index: i });
                i
            });
            let _ = tx.send(LlmStreamEvent::ThinkingSignature {
                content_index: idx,
                signature: sig,
            });
        }
        if usage.total_tokens > 0 || usage.input > 0 || usage.output > 0 || usage.cache_read > 0 {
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
                            let safe_args = if arguments.is_object() {
                                arguments.clone()
                            } else {
                                json!({})
                            };
                            let mut obj = json!({
                                "functionCall": {
                                    "id": id,
                                    "name": name,
                                    "args": safe_args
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
    if req.desktop_task {
        // 只有声明推理能力的模型才发送桌面低延迟思考参数。
        if req.model.reasoning {
            if let Some(thinking) = desktop_gemini_thinking(&req.model.id) {
                gen_config.insert("thinkingConfig".into(), thinking);
            }
        }
    } else if req.model.reasoning && req.thinking_level != ThinkingLevel::Off {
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
        "contents": contents,
        "generationConfig": Value::Object(gen_config)
    });
    if !req.system_prompt.trim().is_empty() {
        if let Some(obj) = body.as_object_mut() {
            obj.insert(
                "systemInstruction".to_string(),
                json!({ "parts": [{ "text": req.system_prompt }] }),
            );
        }
    }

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

/// 对齐 Freefall `default_thinking` 的已知模型族规则；未知族不发送推理参数。
fn desktop_gemini_thinking(model_id: &str) -> Option<Value> {
    let model = model_id.trim().to_ascii_lowercase();
    if ["live", "image", "tts", "embedding", "decision"]
        .iter()
        .any(|tag| model.contains(tag))
    {
        return None;
    }
    if model.contains("gemini-4") || model.contains("gemini-3.8-flash") {
        return Some(json!({ "thinkingLevel": "low" }));
    }
    if model.contains("gemini-3") && model.contains("flash") {
        return Some(json!({ "thinkingLevel": "minimal" }));
    }
    if (model.contains("gemini-2.") || model.contains("gemini-2-")) && model.contains("flash") {
        return Some(json!({ "thinkingBudget": 0 }));
    }
    None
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

#[cfg(test)]
mod gemini_tests {
    use super::*;
    use crate::config::models::ApiProtocol;
    use crate::config::settings::ThinkingLevel;

    fn test_request(base_url: String, system_prompt: &str) -> LlmRequest {
        let mut req =
            crate::llm::test_support::request("gemini", &base_url, "gemini-2.5-pro", false, &[]);
        req.model.api = ApiProtocol::GoogleGenerativeAi;
        req.api_key = Some("k".to_string());
        req.system_prompt = system_prompt.to_string();
        req
    }

    #[test]
    fn desktop_gemini_uses_model_specific_thinking() {
        let mut req = test_request(String::new(), "test");
        req.desktop_task = true;
        req.model.reasoning = true;
        for (id, expected) in [
            ("gemini-2.0-flash", json!({"thinkingBudget":0})),
            ("gemini-2.5-flash", json!({"thinkingBudget":0})),
            ("gemini-2-5-flash-lite", json!({"thinkingBudget":0})),
            ("gemini-3-flash-preview", json!({"thinkingLevel":"minimal"})),
            ("gemini-3.5-flash-lite", json!({"thinkingLevel":"minimal"})),
            ("gemini-3.8-flash", json!({"thinkingLevel":"low"})),
            ("gemini-4-carbon", json!({"thinkingLevel":"low"})),
            ("models/gemini-4-hydrogen", json!({"thinkingLevel":"low"})),
            ("gemini-4-live", Value::Null),
            ("gemini-2.5-flash-image", Value::Null),
            ("gemini-2.5-pro", Value::Null),
            ("gemini-3-pro-preview", Value::Null),
            ("custom-chat-model", Value::Null),
        ] {
            req.model.id = id.into();
            assert_eq!(
                build_gemini_body(&req)["generationConfig"]["thinkingConfig"],
                expected,
                "{id}"
            );
        }
        req.model.id = "gemini-3-flash-preview".into();
        req.model.reasoning = true;
        req.thinking_level = ThinkingLevel::High;
        assert_eq!(
            build_gemini_body(&req)["generationConfig"]["thinkingConfig"],
            json!({"thinkingLevel":"minimal"}),
            "desktop_task must ignore the chat thinking level"
        );
        req.model.reasoning = false;
        assert_eq!(
            build_gemini_body(&req)["generationConfig"]["thinkingConfig"],
            Value::Null,
            "desktop_task must not send thinking config without declared reasoning"
        );
    }

    #[test]
    fn normal_chat_gemini_thinking_mapping_is_unchanged() {
        let mut req = test_request(String::new(), "test");
        req.model.id = "gemini-3-flash-preview".into();
        req.model.reasoning = true;
        req.thinking_level = ThinkingLevel::Low;
        assert_eq!(
            build_gemini_body(&req)["generationConfig"]["thinkingConfig"],
            json!({"thinkingLevel":"low", "includeThoughts":true})
        );
        req.thinking_level = ThinkingLevel::Off;
        assert_eq!(
            build_gemini_body(&req)["generationConfig"]["thinkingConfig"],
            Value::Null
        );
    }

    /// Minimal SSE server: answers one request with `frames` then closes.
    async fn serve_sse(frames: String) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let mut req = Vec::new();
            // read until end of headers (body is small and irrelevant)
            while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = sock.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                req.extend_from_slice(&buf[..n]);
            }
            let body = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\n\r\n{}",
                frames.len(),
                frames
            );
            sock.write_all(body.as_bytes()).await.unwrap();
        });
        format!("http://{}", addr)
    }

    #[tokio::test]
    async fn parallel_same_name_function_calls_stay_independent() {
        let frames = concat!(
            r#"data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read","args":{"path":"a.rs"}}},{"functionCall":{"name":"read","args":{"path":"b.rs"}}}]},"finishReason":"STOP"}]}"#,
            "\n\n"
        );
        let base_url = serve_sse(frames.to_string()).await;
        let (tx, mut rx) = mpsc::unbounded_channel();
        let provider = GeminiProvider::new(reqwest::Client::new());
        provider
            .stream(test_request(base_url, ""), tx, CancellationToken::new())
            .await
            .unwrap();

        let mut starts = Vec::new();
        let mut args_by_idx = std::collections::BTreeMap::new();
        let mut ends = 0;
        while let Some(ev) = rx.recv().await {
            match ev {
                LlmStreamEvent::ToolCallStart {
                    content_index,
                    id,
                    name,
                } => starts.push((content_index, id, name)),
                LlmStreamEvent::ToolCallArgsDelta {
                    content_index,
                    partial_json,
                } => {
                    args_by_idx
                        .entry(content_index)
                        .or_insert_with(String::new)
                        .push_str(&partial_json);
                }
                LlmStreamEvent::ToolCallEnd { .. } => ends += 1,
                LlmStreamEvent::Error { message, .. } => panic!("unexpected error: {message}"),
                _ => {}
            }
        }
        assert_eq!(starts.len(), 2, "two same-name calls must open two blocks");
        assert_ne!(starts[0].0, starts[1].0);
        assert!(starts[0].1 != starts[1].1, "ids must be unique");
        assert_eq!(starts[0].2, "read");
        assert_eq!(ends, 2);
        let args: Vec<&str> = args_by_idx.values().map(String::as_str).collect();
        assert_eq!(args, vec![r#"{"path":"a.rs"}"#, r#"{"path":"b.rs"}"#]);
    }

    #[test]
    fn empty_system_prompt_omits_system_instruction() {
        let body = build_gemini_body(&test_request("http://x".to_string(), ""));
        assert!(body.get("systemInstruction").is_none());
        let body = build_gemini_body(&test_request("http://x".to_string(), "  "));
        assert!(body.get("systemInstruction").is_none());
        let body = build_gemini_body(&test_request("http://x".to_string(), "sys"));
        assert_eq!(body["systemInstruction"]["parts"][0]["text"], "sys");
    }

    #[tokio::test]
    async fn full_args_replace_non_prefix_partial_args() {
        let partial = json!({
            "candidates": [{
                "content": {"parts": [{"functionCall": {
                    "name": "read",
                    "partialArgs": [r#"{"path":"#],
                    "willContinue": true
                }}]}
            }]
        });
        let complete = json!({
            "candidates": [{
                "content": {"parts": [{"functionCall": {
                    "name": "read",
                    "args": {"path": "complete.rs"}
                }}]},
                "finishReason": "STOP"
            }]
        });
        let frames = format!("data: {partial}\n\ndata: {complete}\n\n");
        let base_url = serve_sse(frames.to_string()).await;
        let (tx, mut rx) = mpsc::unbounded_channel();
        let provider = GeminiProvider::new(reqwest::Client::new());
        provider
            .stream(test_request(base_url, ""), tx, CancellationToken::new())
            .await
            .unwrap();

        let mut args = String::new();
        while let Some(ev) = rx.recv().await {
            match ev {
                LlmStreamEvent::ToolCallArgsDelta { partial_json, .. } => {
                    args.push_str(&partial_json)
                }
                LlmStreamEvent::Error { message, .. } => panic!("unexpected error: {message}"),
                _ => {}
            }
        }
        assert_eq!(args, r#"{"path":"complete.rs"}"#);
        assert_eq!(
            serde_json::from_str::<Value>(&args).unwrap()["path"],
            "complete.rs"
        );
    }

    #[tokio::test]
    async fn will_continue_appends_to_previous_anonymous_call() {
        let frames = concat!(
            r#"data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read","partialArgs":["{\"path\":"],"willContinue":true}}]}}]}"#,
            "\n\n",
            r#"data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read","partialArgs":["\"a.rs\"}"]}}]},"finishReason":"STOP"}]}"#,
            "\n\n"
        );
        let base_url = serve_sse(frames.to_string()).await;
        let (tx, mut rx) = mpsc::unbounded_channel();
        let provider = GeminiProvider::new(reqwest::Client::new());
        provider
            .stream(test_request(base_url, ""), tx, CancellationToken::new())
            .await
            .unwrap();

        let mut starts = 0;
        let mut args = String::new();
        while let Some(ev) = rx.recv().await {
            match ev {
                LlmStreamEvent::ToolCallStart { .. } => starts += 1,
                LlmStreamEvent::ToolCallArgsDelta { partial_json, .. } => {
                    args.push_str(&partial_json)
                }
                LlmStreamEvent::Error { message, .. } => panic!("unexpected error: {message}"),
                _ => {}
            }
        }
        assert_eq!(starts, 1, "willContinue must join, not open a new call");
        assert_eq!(args, r#"{"path":"a.rs"}"#);
    }
}
