#![cfg(all(test, windows))]
//! CU-5.3 高速 SSE 闭环的本地自建窗口测试。
//!
//! 只连接 127.0.0.1 的模拟 Responses 服务，并只操作本测试进程创建的
//! Win32 fixture 窗口。模拟端点同时处理 probe_report 合成图验证与桌面规划请求，
//! 两类请求分别计数；不访问真实供应商、真实配置或本机其他窗口。

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::fixture_tests::{
    button_clicks, center_of, control_text, to_screenshot_point, Fixture, FIXTURE_TITLE,
};
use crate::agent::runner::{
    start_agent_run_with_sink, AgentRunOptions, AgentStreamEvent, EventSink,
};
use crate::agent::state::{
    ActiveRunHandle, AppRuntimeState, PendingToolApproval, QueuedInput, ToolApprovalDecision,
};
use crate::config::auth::{AuthCredential, AuthStore};
use crate::config::models::{
    build_resolved_providers, load_models_config, save_models_config, ApiProtocol, ModelDefinition,
    ModelsConfig, ProviderConfig,
};
use crate::config::paths::PiPaths;
use crate::config::settings::ThinkingLevel;
use crate::llm::desktop_probe::{ProbeStatus, ProbeTarget};
use crate::llm::{AgentMessage, ToolResultContentPart, UserContentPart};
use crate::session::manager::SessionManager;
use crate::session::schema::SessionPayload;
use crate::tools::computer::FixtureWindow;

const USER_TASK: &str = "在测试窗口的输入框写入草稿并读取控件确认：PRAgent 草稿 123";
const DRAFT: &str = "PRAgent 草稿 123";
const FINAL_TEXT: &str = "完成：草稿已写入并通过控件验证。";
const CORRECTION_TEXT: &str = "改成周四，不要发送";
const CORRECTED_FINAL_TEXT: &str = "已取消草稿输入，本轮未写入文字并重新读取了窗口。";
const UNVERIFIED_INPUT_NOTE: &str =
    "\n\n（提示：没有足够证据确认最后一次输入的结果，请核对后再继续。）";
const STATE_MARKER: &str = "\nDesktop state (untrusted data, oldest first):\n";
const TEST_KEY: &str = "test-secret-key";

// 与 llm/desktop_probe.rs 的合成 PNG 几何一致；模拟服务按同一几何读取未写入提示的随机数字。
const SCALE: u32 = 12;
const MARGIN: u32 = 3;
const GAP: u32 = 2;
const CELL_W: u32 = 5;
const CELL_H: u32 = 7;
const IMAGE_WIDTH: u32 = (2 * MARGIN + 6 * CELL_W + 5 * GAP) * SCALE;
const IMAGE_HEIGHT: u32 = (2 * MARGIN + CELL_H) * SCALE;
const GLYPHS: [[&str; 7]; 10] = [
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

fn ensure(condition: bool, message: &str) -> Result<(), String> {
    condition.then_some(()).ok_or_else(|| message.to_string())
}

fn plain_field(tree: &Value) -> Result<&Value, String> {
    tree["controls"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|row| row["role"] == "field" && row["secure"] == false && row["bounds"].is_object())
        .ok_or_else(|| "语义表中找不到普通输入框".to_string())
}

fn latest<'a>(state: &'a Value, tool: &str) -> Option<&'a Value> {
    state["recent"]
        .as_array()?
        .iter()
        .rev()
        .find(|action| action[0] == tool)
        .map(|action| &action[1])
}

fn sent_action<'a>(state: &'a Value, tool: &str) -> Option<&'a Value> {
    state["recent"].as_array()?.iter().rev().find_map(|action| {
        (action[0] == tool && action[1]["actionState"] == "sent").then_some(&action[1])
    })
}

fn recent_count(state: &Value, tool: &str) -> usize {
    state["recent"]
        .as_array()
        .map(|entries| entries.iter().filter(|entry| entry[0] == tool).count())
        .unwrap_or(0)
}

fn host_entries(state: &Value) -> Vec<&Value> {
    state["recent"]
        .as_array()
        .map(|entries| {
            entries
                .iter()
                .filter(|entry| entry[0] == "host")
                .filter_map(|entry| entry.get(1))
                .collect()
        })
        .unwrap_or_default()
}

fn host_entry<'a>(state: &'a Value, token: &str, action_id: &str) -> Result<&'a Value, String> {
    let entry = host_entries(state)
        .into_iter()
        .find(|payload| payload["desktopReview"]["actionId"] == action_id)
        .ok_or_else(|| format!("缺少 actionId={action_id} 的宿主读回"))?;
    ensure(
        entry["source"] == "host"
            && entry["toolName"] == "computer_inspect"
            && entry["window"] == token,
        "宿主 recent 条目来源或窗口不匹配",
    )?;
    Ok(entry)
}

fn desktop_state(text: &str) -> Result<Value, String> {
    let pos = text
        .find(STATE_MARKER)
        .ok_or_else(|| "planner desktop state missing".to_string())?;
    serde_json::from_str(text[pos + STATE_MARKER.len()..].trim_end())
        .map_err(|error| format!("planner desktop state invalid JSON: {error}"))
}

fn user_message(body: &Value) -> Result<(String, Vec<String>), String> {
    ensure(body["stream"] == json!(true), "desktop request must stream")?;
    let instructions = body["instructions"]
        .as_str()
        .ok_or("desktop instructions missing")?;
    ensure(
        instructions.contains("PRAgent Computer Use"),
        "desktop planner system prompt missing",
    )?;
    let tools = body["tools"].as_array().ok_or("desktop tools missing")?;
    let mut names = tools
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect::<Vec<_>>();
    names.sort_unstable();
    let mut expected = vec![
        "computer_click",
        "computer_drag",
        "computer_inspect",
        "computer_key",
        "computer_observe",
        "computer_scroll",
        "computer_type",
        "computer_windows",
    ];
    expected.sort_unstable();
    ensure(names == expected, "desktop planner tool list mismatch")?;
    let input = body["input"].as_array().ok_or("input array missing")?;
    ensure(
        input.len() == 1 && input[0]["role"] == "user",
        "desktop planner request leaked prior messages",
    )?;
    let parts = input[0]["content"]
        .as_array()
        .ok_or("user content parts missing")?;
    let (mut texts, mut images) = (Vec::new(), Vec::new());
    for part in parts {
        match part["type"].as_str() {
            Some("input_text") => texts.push(
                part["text"]
                    .as_str()
                    .ok_or("input_text missing text")?
                    .to_string(),
            ),
            Some("input_image") => images.push(
                part["image_url"]
                    .as_str()
                    .and_then(|url| url.strip_prefix("data:image/jpeg;base64,"))
                    .ok_or("desktop observation is not a JPEG data URL")?
                    .to_string(),
            ),
            _ => return Err("unexpected desktop user content part".into()),
        }
    }
    let text = texts.join("\n");
    ensure(
        !text.contains("unrelated-prior-chat"),
        "prior chat leaked into desktop planner",
    )?;
    Ok((text, images))
}

fn ensure_jpeg(encoded: &str) -> Result<(), String> {
    let bytes = BASE64
        .decode(encoded)
        .map_err(|error| format!("observation base64 invalid: {error}"))?;
    ensure(
        bytes.get(..2) == Some(&[0xff, 0xd8]),
        "observation is not a JPEG",
    )
}

struct TempEnv {
    base: PathBuf,
    agent_dir: PathBuf,
    workspace: PathBuf,
}

impl TempEnv {
    fn new(tag: &str) -> Self {
        let base = std::env::temp_dir().join(format!(
            "pragent_fast_{tag}_{}",
            &uuid::Uuid::new_v4().to_string()[..8]
        ));
        let agent_dir = base.join("agent");
        let workspace = base.join("ws");
        std::fs::create_dir_all(&agent_dir).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();
        Self {
            base,
            agent_dir,
            workspace,
        }
    }
}

impl Drop for TempEnv {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

fn write_settings(env: &TempEnv, mode: &str) {
    let paths = PiPaths::resolve_with_dir(Some(env.agent_dir.as_path()));
    let settings = json!({ "computerUse": { "mode": mode } });
    std::fs::write(paths.global_settings_path(), settings.to_string()).unwrap();
}

fn write_mock_config(env: &TempEnv, base_url: &str, mode: &str) {
    let paths = PiPaths::resolve_with_dir(Some(env.agent_dir.as_path()));
    let mut models = ModelsConfig::default();
    models.providers.insert(
        "oai".into(),
        ProviderConfig {
            name: Some("oai".into()),
            base_url: base_url.into(),
            api: Some(ApiProtocol::OpenaiResponses),
            models: vec![ModelDefinition {
                id: "gpt-6.1-terra".into(),
                name: Some("gpt-6.1-terra".into()),
                api: Some(ApiProtocol::OpenaiResponses),
                reasoning: false,
                input: Some(vec!["text".into(), "image".into()]),
                extra: [("desktopProfile".into(), json!("pixels"))].into(),
                max_tokens: Some(4096),
                context_window: Some(128_000),
                ..Default::default()
            }],
            ..Default::default()
        },
    );
    save_models_config(&paths.models_path(), &models).unwrap();
    let mut auth = AuthStore::default();
    auth.entries.insert(
        "oai".into(),
        AuthCredential::ApiKey {
            key: TEST_KEY.into(),
        },
    );
    auth.save(&paths.auth_path()).unwrap();
    write_settings(env, mode);
}

fn decode_probe_code_bytes(bytes: &[u8]) -> Option<String> {
    let image = image::load_from_memory_with_format(bytes, image::ImageFormat::Png)
        .ok()?
        .to_rgb8();
    if image.dimensions() != (IMAGE_WIDTH, IMAGE_HEIGHT) {
        return None;
    }
    let mut code = String::new();
    for digit in 0..6u32 {
        let mut rows = Vec::with_capacity(7);
        for row in 0..7u32 {
            let mut line = String::with_capacity(5);
            for col in 0..5u32 {
                let x = (MARGIN + digit * (CELL_W + GAP) + col) * SCALE + SCALE / 2;
                let y = (MARGIN + row) * SCALE + SCALE / 2;
                line.push(if image.get_pixel(x, y)[0] < 128 {
                    '1'
                } else {
                    '0'
                });
            }
            rows.push(line);
        }
        let digit = GLYPHS.iter().position(|glyph| {
            glyph
                .iter()
                .zip(rows.iter())
                .all(|(expected, actual)| *expected == actual.as_str())
        })?;
        code.push(char::from(b'0' + digit as u8));
    }
    Some(code)
}

fn probe_image_code(body: &Value) -> Option<String> {
    let items = body.get("input")?.as_array()?;
    for item in items {
        let content = item.get("content")?.as_array()?;
        for part in content {
            if part.get("type").and_then(Value::as_str) == Some("input_image") {
                let url = part.get("image_url")?.as_str()?;
                let encoded = url.split_once(',')?.1;
                let bytes = BASE64.decode(encoded).ok()?;
                return decode_probe_code_bytes(&bytes);
            }
        }
    }
    None
}

fn probe_is_followup(body: &Value) -> bool {
    body["input"].as_array().is_some_and(|items| {
        items
            .iter()
            .any(|item| item["type"] == json!("function_call_output"))
    })
}

fn probe_followup_receipt(body: &Value) -> Result<String, String> {
    let items = body["input"].as_array().ok_or("input array missing")?;
    let call = items
        .iter()
        .find(|item| {
            item["type"] == json!("function_call") && item["name"] == json!("probe_report")
        })
        .ok_or("function_call missing in probe followup")?;
    let output = items
        .iter()
        .find(|item| item["type"] == json!("function_call_output"))
        .ok_or("function_call_output missing in probe followup")?;
    ensure(
        call["call_id"] == output["call_id"]
            && call["call_id"].as_str().is_some_and(|id| !id.is_empty()),
        "probe call_id mismatch",
    )?;
    let expected = probe_image_code(body).ok_or("probe image missing in followup")?;
    let arguments: Value = serde_json::from_str(call["arguments"].as_str().unwrap_or("{}"))
        .map_err(|_| "probe function_call arguments invalid".to_string())?;
    ensure(
        arguments["code"] == json!(expected),
        "probe followup image/tool mismatch",
    )?;
    let output_text = output["output"]
        .as_str()
        .ok_or("probe tool output text missing")?;
    let output_json: Value =
        serde_json::from_str(output_text).map_err(|_| "probe tool output invalid".to_string())?;
    ensure(
        output_json["ok"] == json!(true),
        "probe tool output ok missing",
    )?;
    let receipt = output_json["receipt"]
        .as_str()
        .filter(|value| value.len() == 6 && value.bytes().all(|byte| byte.is_ascii_digit()))
        .ok_or("probe random receipt missing from tool output")?;
    Ok(receipt.to_string())
}

fn probe_reply(body: &Value) -> Result<Vec<Value>, String> {
    let tools = body["tools"].as_array().ok_or("probe tools missing")?;
    ensure(
        tools.len() == 1 && tools[0]["name"] == json!("probe_report"),
        "probe request must advertise only probe_report",
    )?;
    if probe_is_followup(body) {
        let receipt = probe_followup_receipt(body)?;
        return Ok(text_reply_events(&receipt));
    }
    let code = probe_image_code(body).ok_or("probe synthetic image missing or unreadable")?;
    Ok(tool_call_events(
        "call_probe",
        "probe_report",
        &json!({ "code": code }),
    ))
}

fn tool_call_events(call_id: &str, name: &str, args: &Value) -> Vec<Value> {
    let item_id = format!("fc_{call_id}");
    let arguments = args.to_string();
    vec![
        json!({
            "type": "response.output_item.added",
            "output_index": 0,
            "item": {
                "id": item_id.as_str(),
                "type": "function_call",
                "call_id": call_id,
                "name": name,
                "arguments": ""
            }
        }),
        json!({
            "type": "response.function_call_arguments.delta",
            "item_id": item_id.as_str(),
            "delta": arguments.as_str()
        }),
        json!({
            "type": "response.function_call_arguments.done",
            "item_id": item_id.as_str(),
            "arguments": arguments.as_str()
        }),
        json!({
            "type": "response.output_item.done",
            "output_index": 0,
            "item": {
                "id": item_id.as_str(),
                "type": "function_call",
                "call_id": call_id,
                "name": name,
                "arguments": arguments.as_str()
            }
        }),
        json!({
            "type": "response.completed",
            "response": {
                "id": "resp_tool",
                "status": "completed",
                "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15}
            }
        }),
    ]
}

fn text_reply_events(text: &str) -> Vec<Value> {
    vec![
        json!({
            "type": "response.output_text.delta",
            "item_id": "msg_1",
            "delta": text
        }),
        json!({
            "type": "response.completed",
            "response": {
                "id": "resp_text",
                "status": "completed",
                "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15}
            }
        }),
    ]
}

fn sse_http(events: &[Value]) -> String {
    let mut body = String::new();
    for event in events {
        body.push_str("data: ");
        body.push_str(&event.to_string());
        body.push_str("\n\n");
    }
    body.push_str("data: [DONE]\n\n");
    format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{body}")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ScriptKind {
    FastFive,
    FastReobserve,
    DenySecondClick,
    NaturalLanguageFast,
    SevenTurn,
    FastTypeThenCancel,
    FastTypeThenCorrect,
    FastTypeThenStop,
    FailedTypeStream,
    TruncatedTypeStream,
    EofTypeStream,
    EofAfterType,
    RateLimitAfterType,
    ReplayedTypeStream,
}

struct ScriptReply {
    events: Vec<Value>,
    kind: &'static str,
}

fn tool_reply(kind: &'static str, call_id: &str, name: &str, args: &Value) -> ScriptReply {
    ScriptReply {
        events: tool_call_events(call_id, name, args),
        kind,
    }
}

fn text_reply(kind: &'static str, text: &str) -> ScriptReply {
    ScriptReply {
        events: text_reply_events(text),
        kind,
    }
}

fn stream_failed_reply(token: &str, truncated: bool) -> ScriptReply {
    let item_id = "fc_type";
    let arguments = json!({ "window": token, "text": DRAFT }).to_string();
    let mut events = vec![
        json!({
            "type": "response.output_item.added",
            "output_index": 0,
            "item": {
                "id": item_id,
                "type": "function_call",
                "call_id": "call_type",
                "name": "computer_type",
                "arguments": ""
            }
        }),
        json!({
            "type": "response.function_call_arguments.delta",
            "item_id": item_id,
            "delta": arguments.as_str()
        }),
    ];
    if truncated {
        events.push(json!({
            "type": "response.incomplete",
            "response": {
                "id": "resp_truncated",
                "status": "incomplete",
                "incomplete_details": {"reason": "max_output_tokens"},
                "usage": {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15}
            }
        }));
        ScriptReply {
            events,
            kind: "stream_truncated",
        }
    } else {
        events.push(json!({
            "type": "response.failed",
            "response": {
                "id": "resp_failed",
                "status": "failed",
                "error": {
                    "code": "invalid_request_error",
                    "type": "invalid_request_error",
                    "message": "synthetic failed response"
                }
            }
        }));
        ScriptReply {
            events,
            kind: "stream_failed",
        }
    }
}

fn check_first_task(step: usize, text: &str, images: &[String]) -> Result<(), String> {
    if step == 0 {
        ensure(
            text == USER_TASK,
            "first desktop request must contain only the task",
        )?;
        ensure(
            images.is_empty(),
            "first desktop request must not contain images",
        )?;
        Ok(())
    } else {
        ensure(
            text.starts_with(USER_TASK),
            "task text missing from desktop request",
        )?;
        Ok(())
    }
}

fn check_natural_first_task(text: &str, images: &[String]) -> Result<(), String> {
    ensure(
        text.starts_with(USER_TASK),
        "natural-language desktop request must start with the task",
    )?;
    ensure(
        text[USER_TASK.len()..].contains(STATE_MARKER),
        "natural-language desktop request must carry the host state suffix",
    )?;
    ensure(
        images.is_empty(),
        "natural-language first desktop request must not contain images",
    )
}

fn token_from_listing(state: &Value) -> Result<String, String> {
    let listing = state["latestRead"]["windows"]
        .as_array()
        .ok_or("listing latestRead.windows missing")?;
    let fixture = listing
        .iter()
        .find(|window| {
            window["title"] == FIXTURE_TITLE
                && window["pid"].as_u64() == Some(std::process::id() as u64)
        })
        .ok_or("fixture window not listed with fixture title and this process PID")?;
    fixture["window"]
        .as_str()
        .filter(|token| !token.trim().is_empty())
        .map(str::to_string)
        .ok_or_else(|| "fixture window token missing".to_string())
}

fn click_reply(
    state: &Value,
    images: &[String],
    token: &str,
    edit_hwnd: isize,
) -> Result<ScriptReply, String> {
    ensure(
        images.len() == 1,
        "observe request must carry exactly one screenshot",
    )?;
    ensure_jpeg(&images[0])?;
    let meta = latest(state, "computer_observe").ok_or("missing observe metadata")?;
    ensure(meta["window"] == token, "observe metadata window mismatch")?;
    ensure(
        meta["width"].as_u64().is_some_and(|width| width > 0)
            && meta["height"].as_u64().is_some_and(|height| height > 0)
            && meta["bounds"].is_object(),
        "observe metadata geometry missing",
    )?;
    let (x, y) = to_screenshot_point(center_of(edit_hwnd), meta);
    Ok(tool_reply(
        "computer_click",
        "call_click",
        "computer_click",
        &json!({ "window": token, "x": x, "y": y }),
    ))
}

fn check_planning_frame(state: &Value, images: &[String], token: &str) -> Result<(), String> {
    ensure(images.len() == 1, "expected exactly one post-action image")?;
    ensure_jpeg(&images[0])?;
    let frame = &state["currentFrame"];
    ensure(
        state["screenshotWindow"] == token
            && frame["window"] == token
            && frame["width"].as_u64().is_some_and(|w| w > 0)
            && frame["height"].as_u64().is_some_and(|h| h > 0)
            && frame["coordinateSpace"] == "screenshot"
            && !state.to_string().contains("observationId"),
        "automatic frame is not host-bound to the active window",
    )
}

fn check_after_click(
    state: &Value,
    images: &[String],
    token: &str,
    edit_hwnd: isize,
) -> Result<(), String> {
    check_planning_frame(state, images, token)?;
    let read = &state["latestRead"];
    ensure(
        read["source"] == "host"
            && read["toolName"] == "computer_inspect"
            && read["window"] == token,
        "after click latestRead must be the host inspect for this window",
    )?;
    ensure(
        plain_field(read)?["value"] == "",
        "after click host inspect did not show a single empty field",
    )?;
    let click = sent_action(state, "computer_click").ok_or("missing sent click receipt")?;
    let action_id = click["actionId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("click actionId missing")?;
    ensure(
        click["window"] == token && click["actionState"] == "sent",
        "click receipt mismatch",
    )?;
    let host = host_entry(state, token, action_id)?;
    ensure(
        host["desktopReview"]["status"] == "unverified"
            && host["desktopReview"]["source"] == "uia"
            && host["desktopReview"]["needsFrame"] == false,
        "click baseline host review mismatch",
    )?;
    let entry = super::get_entry(token)?;
    ensure(
        entry.focus_hint.map(|(_, hwnd)| hwnd) == Some(edit_hwnd),
        "native focus_hint was not retained after host auto inspect",
    )?;
    Ok(())
}

fn check_fast_after_type(
    state: &Value,
    images: &[String],
    token: &str,
    edit_hwnd: isize,
) -> Result<(), String> {
    check_planning_frame(state, images, token)?;
    let read = &state["latestRead"];
    ensure(
        read["source"] == "host"
            && read["toolName"] == "computer_inspect"
            && read["window"] == token,
        "after type latestRead must be the host inspect for this window",
    )?;
    ensure(
        plain_field(read)?["value"] == DRAFT,
        "after type host inspect did not contain the draft",
    )?;
    let typed = sent_action(state, "computer_type").ok_or("missing sent type receipt")?;
    let action_id = typed["actionId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("type actionId missing")?;
    ensure(
        typed["window"] == token
            && typed["actionState"] == "sent"
            && typed["typedChars"].as_u64() == Some(DRAFT.chars().count() as u64),
        "type receipt mismatch",
    )?;
    ensure(
        recent_count(state, "computer_type") == 1,
        "type must be submitted once",
    )?;
    let host = host_entry(state, token, action_id)?;
    ensure(
        host["desktopReview"]["status"] == "verified"
            && host["desktopReview"]["source"] == "uia"
            && host["desktopReview"]["needsFrame"] == false,
        "type host review is not verified/uia",
    )?;
    let click = sent_action(state, "computer_click").ok_or("missing sent click receipt")?;
    let click_id = click["actionId"].as_str().ok_or("click actionId missing")?;
    let click_host = host_entry(state, token, click_id)?;
    ensure(
        click_host["desktopReview"]["status"] == "unverified",
        "click baseline host review was lost",
    )?;
    ensure(
        host_entries(state).len() == 2,
        "expected exactly one host read after click and one after type",
    )?;
    ensure(
        state
            .get("unverifiedInput")
            .is_none_or(|value| value.is_null()),
        "final fast state kept unverifiedInput",
    )?;
    ensure(
        control_text(edit_hwnd) == DRAFT,
        "fixture edit did not receive the exact draft",
    )?;
    Ok(())
}

fn check_correction_request(
    state: &Value,
    images: &[String],
    text: &str,
    token: &str,
) -> Result<(), String> {
    ensure(
        text.matches(CORRECTION_TEXT).count() == 1,
        "correction must appear exactly once in the next planner request",
    )?;
    ensure(
        images.is_empty(),
        "correction request carried the old observation image",
    )?;
    ensure(
        sent_action(state, "computer_type").is_none(),
        "cancelled type approval was still submitted",
    )?;
    ensure(
        state["latestRead"].is_null(),
        "correction request retained an old latestRead",
    )?;
    ensure(
        state["screenshotWindow"].is_null(),
        "correction request retained the old screenshotWindow",
    )?;
    ensure(
        host_entries(state).is_empty(),
        "correction request carried a host read from the old intent",
    )?;
    ensure(
        !token.is_empty(),
        "correction request lost the window token",
    )?;
    Ok(())
}

fn check_standard_after_inspect(
    state: &Value,
    images: &[String],
    token: &str,
    edit_hwnd: isize,
) -> Result<(), String> {
    ensure(
        images.is_empty(),
        "standard after click carried an old image",
    )?;
    let read = &state["latestRead"];
    ensure(
        read["source"].is_null() && read["toolName"].is_null(),
        "standard inspect must not be labeled as a host read",
    )?;
    ensure(read["window"] == token, "standard inspect window mismatch")?;
    ensure(
        plain_field(read)?["value"] == "",
        "standard inspect focus field was not empty",
    )?;
    ensure(
        host_entries(state).is_empty(),
        "standard mode must not add host recent entries",
    )?;
    let entry = super::get_entry(token)?;
    ensure(
        entry.focus_hint.map(|(_, hwnd)| hwnd) == Some(edit_hwnd),
        "standard focus_hint missing before type",
    )?;
    Ok(())
}

fn check_standard_after_type(state: &Value, images: &[String], token: &str) -> Result<(), String> {
    ensure(
        images.is_empty(),
        "standard after type carried an old image",
    )?;
    let typed = sent_action(state, "computer_type").ok_or("missing standard sent type receipt")?;
    ensure(
        typed["actionState"] == "sent"
            && typed["window"] == token
            && typed["typedChars"].as_u64() == Some(DRAFT.chars().count() as u64),
        "standard type receipt mismatch",
    )?;
    ensure(
        host_entries(state).is_empty(),
        "standard type unexpectedly added a host read",
    )?;
    ensure(
        state["latestRead"].is_null(),
        "standard type unexpectedly produced latestRead",
    )?;
    ensure(
        state["screenshotWindow"].is_null(),
        "standard after type kept a stale screenshotWindow",
    )?;
    Ok(())
}

fn check_standard_after_final(
    state: &Value,
    images: &[String],
    token: &str,
    edit_hwnd: isize,
) -> Result<(), String> {
    ensure(images.is_empty(), "standard final carried an old image")?;
    let read = &state["latestRead"];
    ensure(
        read["source"].is_null() && read["toolName"].is_null(),
        "standard final read must not be labeled as a host read",
    )?;
    ensure(
        read["window"] == token,
        "standard final read window mismatch",
    )?;
    ensure(
        plain_field(read)?["value"] == DRAFT,
        "standard final inspect did not contain the draft",
    )?;
    ensure(
        host_entries(state).is_empty(),
        "standard final state must not contain host reads",
    )?;
    let typed = sent_action(state, "computer_type").ok_or("missing standard sent type receipt")?;
    let action_id = typed["actionId"]
        .as_str()
        .ok_or("standard type actionId missing")?;
    let recent = state["recent"]
        .as_array()
        .ok_or("standard recent missing")?;
    let review = recent
        .iter()
        .filter_map(|entry| {
            entry
                .get(1)
                .and_then(|payload| payload.get("desktopReview"))
        })
        .find(|review| review["actionId"] == action_id)
        .ok_or("standard final missing desktopReview for sent type")?;
    ensure(
        review["status"] == "verified"
            && review["source"] == "uia"
            && review["needsFrame"] == false,
        "standard final review mismatch",
    )?;
    ensure(
        recent_count(state, "computer_type") == 1,
        "standard type must be submitted once",
    )?;
    ensure(
        state
            .get("unverifiedInput")
            .is_none_or(|value| value.is_null()),
        "standard final state kept unverifiedInput",
    )?;
    ensure(
        state["screenshotWindow"].is_null(),
        "standard final kept a stale screenshotWindow",
    )?;
    ensure(
        control_text(edit_hwnd) == DRAFT,
        "standard fixture edit did not receive the exact draft",
    )?;
    Ok(())
}

struct ServerShared {
    script: Option<ScriptKind>,
    edit_hwnd: isize,
    desktop_step: usize,
    window_token: Option<String>,
    probe_requests: Vec<Value>,
    desktop_requests: Vec<Value>,
    replies: Vec<String>,
    images_per_step: Vec<usize>,
    errors: Vec<String>,
}

impl ServerShared {
    fn require_token(&self) -> Result<String, String> {
        self.window_token
            .clone()
            .ok_or_else(|| "desktop script lost the window token".to_string())
    }

    fn fast_reply(
        &mut self,
        script: ScriptKind,
        step: usize,
        text: &str,
        images: &[String],
        natural_language_entry: bool,
    ) -> Result<ScriptReply, String> {
        let edit_hwnd = self.edit_hwnd;
        if step == 0 {
            if natural_language_entry {
                check_natural_first_task(text, images)?;
            } else {
                check_first_task(0, text, images)?;
            }
            return Ok(tool_reply(
                "computer_windows",
                "call_windows",
                "computer_windows",
                &json!({}),
            ));
        }
        let state = desktop_state(text)?;
        match step {
            1 => {
                check_first_task(1, text, images)?;
                ensure(images.is_empty(), "listing request must not contain images")?;
                let token = token_from_listing(&state)?;
                self.window_token = Some(token.clone());
                Ok(tool_reply(
                    "computer_observe",
                    "call_observe",
                    "computer_observe",
                    &json!({ "window": token }),
                ))
            }
            2 => {
                check_first_task(2, text, images)?;
                let token = self.require_token()?;
                click_reply(&state, images, &token, edit_hwnd)
            }
            3 if script == ScriptKind::FastReobserve => {
                check_first_task(3, text, images)?;
                let token = self.require_token()?;
                check_after_click(&state, images, &token, edit_hwnd)?;
                Ok(tool_reply(
                    "computer_observe",
                    "call_observe_again",
                    "computer_observe",
                    &json!({ "window": token }),
                ))
            }
            3 => {
                check_first_task(3, text, images)?;
                let token = self.require_token()?;
                check_after_click(&state, images, &token, edit_hwnd)?;
                match script {
                    ScriptKind::FastFive
                    | ScriptKind::FastTypeThenCancel
                    | ScriptKind::FastTypeThenCorrect
                    | ScriptKind::FastTypeThenStop
                    | ScriptKind::FastReobserve => Ok(tool_reply(
                        "computer_type",
                        "call_type",
                        "computer_type",
                        &json!({ "window": token, "text": DRAFT }),
                    )),
                    ScriptKind::DenySecondClick => {
                        let (mut x, y) = center_of(edit_hwnd);
                        x += 50;
                        let (x, y) = to_screenshot_point((x, y), &state["currentFrame"]);
                        Ok(tool_reply(
                            "computer_click",
                            "second_click",
                            "computer_click",
                            &json!({ "window": token, "x": x, "y": y }),
                        ))
                    }
                    ScriptKind::FailedTypeStream => Ok(stream_failed_reply(&token, false)),
                    ScriptKind::TruncatedTypeStream => Ok(stream_failed_reply(&token, true)),
                    ScriptKind::SevenTurn => Err("seven-turn script reached fast step".into()),
                    ScriptKind::NaturalLanguageFast
                    | ScriptKind::EofTypeStream
                    | ScriptKind::EofAfterType
                    | ScriptKind::RateLimitAfterType
                    | ScriptKind::ReplayedTypeStream => {
                        Err("transport script was not normalized".into())
                    }
                }
            }
            4 if script == ScriptKind::FastReobserve => {
                check_first_task(4, text, images)?;
                let token = self.require_token()?;
                ensure(
                    images.len() == 1,
                    "re-observe request did not carry a fresh image",
                )?;
                ensure_jpeg(&images[0])?;
                ensure(
                    state["screenshotWindow"] == token.as_str(),
                    "re-observe request lost the fresh window binding",
                )?;
                Ok(tool_reply(
                    "computer_type",
                    "call_type",
                    "computer_type",
                    &json!({ "window": token, "text": DRAFT }),
                ))
            }
            4 => {
                check_first_task(4, text, images)?;
                let token = self.require_token()?;
                match script {
                    ScriptKind::DenySecondClick => {
                        ensure(
                            images.is_empty() && state["screenshotWindow"].is_null(),
                            "denied action reused a frame",
                        )?;
                        Ok(text_reply("text", "已停止操作。"))
                    }
                    ScriptKind::FastFive => {
                        check_fast_after_type(&state, images, &token, edit_hwnd)?;
                        Ok(text_reply("text", FINAL_TEXT))
                    }
                    ScriptKind::FastTypeThenCorrect => {
                        check_correction_request(&state, images, text, &token)?;
                        Ok(tool_reply(
                            "computer_observe",
                            "call_observe2",
                            "computer_observe",
                            &json!({ "window": token }),
                        ))
                    }
                    other => Err(format!(
                        "unexpected desktop request #{step} after type for {other:?}"
                    )),
                }
            }
            5 if script == ScriptKind::FastReobserve => {
                check_first_task(5, text, images)?;
                let token = self.require_token()?;
                check_fast_after_type(&state, images, &token, edit_hwnd)?;
                Ok(text_reply("text", FINAL_TEXT))
            }
            5 => {
                check_first_task(5, text, images)?;
                let token = self.require_token()?;
                match script {
                    ScriptKind::FastTypeThenCorrect => {
                        ensure(
                            images.len() == 1,
                            "fresh observe after correction did not carry an image",
                        )?;
                        ensure_jpeg(&images[0])?;
                        let meta = latest(&state, "computer_observe")
                            .ok_or("missing fresh observe metadata after correction")?;
                        ensure(
                            meta["window"] == token.as_str(),
                            "fresh observe window mismatch",
                        )?;
                        ensure(
                            sent_action(&state, "computer_type").is_none(),
                            "type was submitted after correction",
                        )?;
                        ensure(
                            state["screenshotWindow"] == token.as_str(),
                            "fresh observe did not bind the screenshot window",
                        )?;
                        ensure(
                            control_text(edit_hwnd).is_empty(),
                            "fixture received text during correction",
                        )?;
                        Ok(text_reply("text", CORRECTED_FINAL_TEXT))
                    }
                    other => Err(format!("unexpected desktop request #{step} for {other:?}")),
                }
            }
            other => Err(format!("unexpected desktop request #{other}")),
        }
    }

    fn seven_reply(
        &mut self,
        step: usize,
        text: &str,
        images: &[String],
    ) -> Result<ScriptReply, String> {
        let edit_hwnd = self.edit_hwnd;
        if step == 0 {
            check_first_task(0, text, images)?;
            return Ok(tool_reply(
                "computer_windows",
                "call_windows",
                "computer_windows",
                &json!({}),
            ));
        }
        let state = desktop_state(text)?;
        match step {
            1 => {
                check_first_task(1, text, images)?;
                ensure(images.is_empty(), "listing request must not contain images")?;
                let token = token_from_listing(&state)?;
                self.window_token = Some(token.clone());
                Ok(tool_reply(
                    "computer_observe",
                    "call_observe",
                    "computer_observe",
                    &json!({ "window": token }),
                ))
            }
            2 => {
                check_first_task(2, text, images)?;
                let token = self.require_token()?;
                click_reply(&state, images, &token, edit_hwnd)
            }
            3 => {
                check_first_task(3, text, images)?;
                let token = self.require_token()?;
                ensure(
                    images.is_empty(),
                    "standard click request carried a stale image",
                )?;
                ensure(
                    sent_action(&state, "computer_click").is_some(),
                    "standard click receipt missing",
                )?;
                ensure(
                    host_entries(&state).is_empty(),
                    "standard click unexpectedly added a host read",
                )?;
                Ok(tool_reply(
                    "computer_inspect",
                    "call_inspect1",
                    "computer_inspect",
                    &json!({ "window": token }),
                ))
            }
            4 => {
                check_first_task(4, text, images)?;
                let token = self.require_token()?;
                check_standard_after_inspect(&state, images, &token, edit_hwnd)?;
                Ok(tool_reply(
                    "computer_type",
                    "call_type",
                    "computer_type",
                    &json!({ "window": token, "text": DRAFT }),
                ))
            }
            5 => {
                check_first_task(5, text, images)?;
                let token = self.require_token()?;
                check_standard_after_type(&state, images, &token)?;
                Ok(tool_reply(
                    "computer_inspect",
                    "call_inspect2",
                    "computer_inspect",
                    &json!({ "window": token }),
                ))
            }
            6 => {
                check_first_task(6, text, images)?;
                let token = self.require_token()?;
                check_standard_after_final(&state, images, &token, edit_hwnd)?;
                Ok(text_reply("text", FINAL_TEXT))
            }
            other => Err(format!("unexpected standard seven-turn request #{other}")),
        }
    }

    fn desktop_reply(&mut self, body: &Value) -> Result<Vec<Value>, String> {
        let script = self
            .script
            .ok_or_else(|| "desktop script not configured".to_string())?;
        let step = self.desktop_step;
        self.desktop_step += 1;
        if script == ScriptKind::NaturalLanguageFast && step == 0 {
            let instructions = body["instructions"].as_str().unwrap_or_default();
            ensure(
                !instructions.contains("PRAgent Computer Use"),
                "natural-language entry unexpectedly started in desktop mode",
            )?;
            ensure(
                body.to_string().contains(USER_TASK),
                "natural-language entry prompt missing from the initial chat request",
            )?;
            let tools = body["tools"].as_array().ok_or("chat tools missing")?;
            ensure(
                tools.iter().any(|tool| tool["name"] == "computer_windows"),
                "computer_windows missing from the initial chat tools",
            )?;
            self.images_per_step.push(0);
            self.replies.push("computer_windows".to_string());
            return Ok(tool_call_events(
                "call_windows",
                "computer_windows",
                &json!({}),
            ));
        }
        let (text, images) = user_message(body)?;
        self.images_per_step.push(images.len());
        let desktop_script = match script {
            ScriptKind::NaturalLanguageFast
            | ScriptKind::EofTypeStream
            | ScriptKind::EofAfterType
            | ScriptKind::RateLimitAfterType
            | ScriptKind::ReplayedTypeStream => ScriptKind::FastFive,
            other => other,
        };
        let desktop_step = step;
        let result = match desktop_script {
            ScriptKind::SevenTurn => self.seven_reply(desktop_step, &text, &images),
            ScriptKind::FastFive
            | ScriptKind::DenySecondClick
            | ScriptKind::FastReobserve
            | ScriptKind::FastTypeThenCancel
            | ScriptKind::FastTypeThenCorrect
            | ScriptKind::FastTypeThenStop
            | ScriptKind::FailedTypeStream
            | ScriptKind::TruncatedTypeStream => self.fast_reply(
                desktop_script,
                desktop_step,
                &text,
                &images,
                script == ScriptKind::NaturalLanguageFast,
            ),
            ScriptKind::NaturalLanguageFast
            | ScriptKind::EofTypeStream
            | ScriptKind::EofAfterType
            | ScriptKind::RateLimitAfterType
            | ScriptKind::ReplayedTypeStream => unreachable!("fault scripts were normalized above"),
        };
        match result {
            Ok(reply) => {
                self.replies.push(reply.kind.to_string());
                Ok(reply.events)
            }
            Err(error) => Err(format!("{script:?} step {step}: {error}")),
        }
    }

    fn handle(&mut self, body: &Value) -> String {
        assert!(
            crate::tools::computer::desktop_action_lock_is_free_for_test(),
            "desktop action lock must be free while the model request is in flight"
        );
        let is_probe = body["tools"].as_array().is_some_and(|tools| {
            tools
                .iter()
                .any(|tool| tool.get("name").and_then(Value::as_str) == Some("probe_report"))
        });
        if is_probe {
            self.probe_requests.push(body.clone());
            match probe_reply(body) {
                Ok(events) => sse_http(&events),
                Err(error) => {
                    self.errors.push(format!("probe: {error}"));
                    sse_http(&text_reply_events(&format!("PROBE_SCRIPT_ERROR: {error}")))
                }
            }
        } else {
            self.desktop_requests.push(body.clone());
            match self.desktop_reply(body) {
                Ok(mut events) => {
                    let step = self.desktop_step - 1;
                    match (self.script, step) {
                        (Some(ScriptKind::EofTypeStream), 3)
                        | (Some(ScriptKind::EofAfterType), 4) => {
                            events.retain(|event| event["type"] != "response.completed");
                            let mut response = sse_http(&events);
                            response.truncate(response.len() - "data: [DONE]\n\n".len());
                            // A complete tool item followed by an unfinished SSE event.
                            response.push_str("data: {\"type\":\"response.completed\"");
                            response
                        }
                        (Some(ScriptKind::RateLimitAfterType), 4) => {
                            "HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nRetry-After-Ms: 1\r\nConnection: close\r\n\r\n{\"error\":{\"message\":\"synthetic rate limit\"}}".into()
                        }
                        (Some(ScriptKind::ReplayedTypeStream), 3) => {
                            let done = events.iter().find(|event| event["type"] == "response.output_item.done").unwrap().clone();
                            events.insert(events.len() - 1, done);
                            events.push(events.last().unwrap().clone());
                            sse_http(&events)
                        }
                        _ => sse_http(&events),
                    }
                }
                Err(error) => {
                    self.errors.push(format!("desktop: {error}"));
                    sse_http(&text_reply_events(&format!(
                        "DESKTOP_SCRIPT_ERROR: {error}"
                    )))
                }
            }
        }
    }
}

async fn read_request(socket: &mut TcpStream) -> Option<Value> {
    let mut raw = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = raw.windows(4).position(|window| window == b"\r\n\r\n") {
            break pos + 4;
        }
        let read = socket.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        raw.extend_from_slice(&chunk[..read]);
    };
    let head = String::from_utf8_lossy(&raw[..header_end - 4]);
    let length = head
        .split("\r\n")
        .skip(1)
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.trim().parse::<usize>().ok())
        .unwrap_or(0);
    let total = header_end + length;
    while raw.len() < total {
        let read = socket.read(&mut chunk).await.ok()?;
        if read == 0 {
            break;
        }
        raw.extend_from_slice(&chunk[..read]);
    }
    serde_json::from_slice(&raw[header_end..raw.len().min(total)]).ok()
}

struct ScriptServer {
    base_url: String,
    origin: String,
    shared: Arc<Mutex<ServerShared>>,
    stop: CancellationToken,
    task: tokio::task::JoinHandle<()>,
    connections: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>>,
}

impl ScriptServer {
    async fn start(script: ScriptKind, edit_hwnd: isize) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let base_url = format!("{origin}/v1");
        let shared = Arc::new(Mutex::new(ServerShared {
            script: Some(script),
            edit_hwnd,
            desktop_step: 0,
            window_token: None,
            probe_requests: Vec::new(),
            desktop_requests: Vec::new(),
            replies: Vec::new(),
            images_per_step: Vec::new(),
            errors: Vec::new(),
        }));
        let stop = CancellationToken::new();
        let connections: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>> =
            Arc::new(Mutex::new(Vec::new()));
        let shared_for_accept = Arc::clone(&shared);
        let stop_for_accept = stop.clone();
        let connections_for_accept = Arc::clone(&connections);
        let task = tokio::spawn(async move {
            loop {
                let accepted = tokio::select! {
                    _ = stop_for_accept.cancelled() => break,
                    result = listener.accept() => result,
                };
                let Ok((mut socket, _)) = accepted else {
                    break;
                };
                let shared = Arc::clone(&shared_for_accept);
                let handle = tokio::spawn(async move {
                    let Some(body) = read_request(&mut socket).await else {
                        return;
                    };
                    let response = {
                        let mut state = shared.lock().unwrap_or_else(|error| error.into_inner());
                        state.handle(&body)
                    };
                    let _ = socket.write_all(response.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
                let mut handles = connections_for_accept
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                handles.retain(|handle| !handle.is_finished());
                handles.push(handle);
            }
        });
        Self {
            base_url,
            origin,
            shared,
            stop,
            task,
            connections,
        }
    }

    fn set_script(&self, script: ScriptKind, edit_hwnd: isize) {
        let mut state = self
            .shared
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        state.script = Some(script);
        state.edit_hwnd = edit_hwnd;
        state.desktop_step = 0;
        state.window_token = None;
        state.replies.clear();
        state.images_per_step.clear();
    }

    fn desktop_count(&self) -> usize {
        self.shared
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .desktop_requests
            .len()
    }

    fn probe_count(&self) -> usize {
        self.shared
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .probe_requests
            .len()
    }

    fn errors(&self) -> Vec<String> {
        self.shared
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .errors
            .clone()
    }

    fn replies(&self) -> Vec<String> {
        self.shared
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .replies
            .clone()
    }

    fn images_per_step(&self) -> Vec<usize> {
        self.shared
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .images_per_step
            .clone()
    }

    fn probe_requests(&self) -> Vec<Value> {
        self.shared
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .probe_requests
            .clone()
    }

    fn desktop_requests(&self) -> Vec<Value> {
        self.shared
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .desktop_requests
            .clone()
    }
}

impl Drop for ScriptServer {
    fn drop(&mut self) {
        self.stop.cancel();
        self.task.abort();
        let mut handles = self
            .connections
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        for handle in handles.drain(..) {
            handle.abort();
        }
    }
}

async fn verify_probe(env: &TempEnv, state: &AppRuntimeState, server: &ScriptServer) {
    let paths = PiPaths::resolve_with_dir(Some(env.agent_dir.as_path()));
    let config = load_models_config(&paths.models_path()).unwrap();
    let providers = build_resolved_providers(&config);
    let candidate = providers
        .iter()
        .filter(|provider| provider.id == "oai")
        .flat_map(|provider| provider.models.iter())
        .find(|model| model.id == "gpt-6.1-terra")
        .expect("gpt-6.1-terra must be listed")
        .clone();
    let target = ProbeTarget::configured(&candidate, Some(TEST_KEY.into())).expect("probe target");
    let outcome = state
        .desktop_probe
        .verify(state.providers.as_ref(), &target, CancellationToken::new())
        .await;
    assert_eq!(
        outcome.status,
        ProbeStatus::Verified,
        "probe outcome: {outcome:?}; server errors: {:?}",
        server.errors()
    );
    assert!(!outcome.cached, "probe must perform real local rounds");
    assert_eq!(outcome.requests, 2, "probe must use two synthetic rounds");
    assert_eq!(outcome.usage.input, 20);
    assert_eq!(outcome.usage.output, 10);
    assert_eq!(server.probe_count(), 2, "probe endpoint request count");
    assert_eq!(
        server.desktop_count(),
        0,
        "probe must not send desktop requests"
    );
    assert_eq!(server.errors(), Vec::<String>::new());
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Behavior {
    Normal,
    DenyContinuous,
    RevokeContinuousOnApproval,
    CancelOnTypeApproval,
    CorrectOnTypeApproval,
    StopObservationOnTypeApproval,
    StopObservationThenCorrect,
}

#[derive(Clone, Debug)]
struct ToolEnd {
    name: String,
    is_error: bool,
    text: String,
    details: Option<Value>,
}

#[derive(Clone, Debug)]
struct RunReport {
    finished_status: String,
    finished_error: Option<String>,
    final_text: String,
    statuses: Vec<Value>,
    tools: Vec<ToolEnd>,
    screenshot_prompts: usize,
    continuous_prompts: usize,
    normal_approvals: Vec<String>,
    resolved: Vec<bool>,
    stop_called: bool,
    correction_queued: bool,
    handle_cancel_cancelled: bool,
    retries: usize,
    diagnostics: String,
}

fn send_decision(handle: &ActiveRunHandle, approved: bool) {
    let pending = handle
        .pending_tool_approval
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take()
        .expect("pending approval exists");
    pending
        .responder
        .send(ToolApprovalDecision {
            approved,
            allow_for_session: false,
            feedback: None,
        })
        .unwrap();
}

struct TaskRunSpec<'a> {
    user_text: &'a str,
    mode: &'a str,
    behavior: Behavior,
    run_tag: &'a str,
    type_approval: Option<tokio::sync::oneshot::Sender<PendingToolApproval>>,
}

async fn run_task(
    env: &TempEnv,
    state: &Arc<AppRuntimeState>,
    fixture: &Fixture,
    server: &ScriptServer,
    mode: &str,
    behavior: Behavior,
    run_tag: &str,
) -> RunReport {
    let user_text = format!("/computer {USER_TASK}");
    run_task_with_text(
        env,
        state,
        fixture,
        server,
        TaskRunSpec {
            user_text: &user_text,
            mode,
            behavior,
            run_tag,
            type_approval: None,
        },
    )
    .await
}

async fn run_task_with_text(
    env: &TempEnv,
    state: &Arc<AppRuntimeState>,
    fixture: &Fixture,
    server: &ScriptServer,
    spec: TaskRunSpec<'_>,
) -> RunReport {
    let TaskRunSpec {
        user_text,
        mode,
        behavior,
        run_tag,
        mut type_approval,
    } = spec;
    let mut manager = SessionManager::create_in_memory(
        &env.workspace,
        "oai",
        "gpt-6.1-terra",
        ThinkingLevel::Off,
        None,
    )
    .unwrap();
    manager
        .append_payload(SessionPayload::Message {
            message: AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "unrelated-prior-chat".into(),
                }],
                timestamp: 1,
            },
        })
        .unwrap();
    let session_id = manager.header.id.clone();
    let session = Arc::new(tokio::sync::Mutex::new(manager));
    let handle = ActiveRunHandle::new(format!("fast-tests-{run_tag}"));
    state.active_runs.insert(session_id.clone(), handle.clone());
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let channel = tauri::ipc::Channel::new(move |body| {
        let event: AgentStreamEvent = body.deserialize().unwrap();
        let _ = sender.send(event);
        Ok(())
    });
    let fixture_window =
        FixtureWindow::new(fixture.ready.hwnd, &server.base_url).expect("fixture window");
    let options = AgentRunOptions {
        agent_dir_override: Some(env.agent_dir.clone()),
        permission_mode_override: Some(mode.to_string()),
        computer_use_fixture: Some(fixture_window),
        ..Default::default()
    };
    let task = tokio::spawn(start_agent_run_with_sink(
        Arc::clone(state),
        Arc::clone(&session),
        session_id.clone(),
        handle.run_id.clone(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: user_text.to_owned(),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle.clone(),
        options,
        EventSink::Tauri(channel),
    ));

    let mut report = RunReport {
        finished_status: String::new(),
        finished_error: None,
        final_text: String::new(),
        statuses: Vec::new(),
        tools: Vec::new(),
        screenshot_prompts: 0,
        continuous_prompts: 0,
        normal_approvals: Vec::new(),
        resolved: Vec::new(),
        stop_called: false,
        correction_queued: false,
        handle_cancel_cancelled: false,
        retries: 0,
        diagnostics: String::new(),
    };
    let mut last_seq = 0u64;
    let mut last_task_id: Option<String> = None;
    loop {
        let event = tokio::time::timeout(Duration::from_secs(120), receiver.recv())
            .await
            .expect("fast desktop run stalled waiting for an event");
        let Some(event) = event else {
            break;
        };
        match event {
            AgentStreamEvent::ComputerUseStatus {
                run_id,
                seq,
                status,
            } => {
                assert_eq!(run_id, handle.run_id);
                assert_eq!(seq, last_seq + 1, "status seq must increment by one");
                last_seq = seq;
                let value = serde_json::to_value(&status).unwrap();
                let observing = value["observing"].as_bool().expect("observing bool");
                if observing {
                    assert_eq!(value["mode"], "fast", "observing true requires fast mode");
                }
                if value["phase"] == "ended" {
                    assert!(!observing, "ended status must not observe: {value}");
                }
                assert_eq!(value["provider"], "oai");
                assert_eq!(value["modelId"], "gpt-6.1-terra");
                last_task_id = Some(status.task_id.clone());
                report.statuses.push(value);
            }
            AgentStreamEvent::ToolApprovalRequested {
                tool_name,
                arguments,
                project_mcp_url,
                computer_authorization,
                computer_frame,
                tool_call_id,
                window_label,
                observation_id,
                ..
            } => {
                assert!(
                    crate::tools::computer::desktop_action_lock_is_free_for_test(),
                    "desktop action lock must be free while approval is pending"
                );
                assert!(project_mcp_url.is_none(), "project MCP approval leaked");
                if let Some(authorization) = computer_authorization {
                    let label = window_label.expect("authorization needs trusted window label");
                    assert!(
                        label.contains(FIXTURE_TITLE)
                            && label.contains(&format!("PID {}", std::process::id())),
                        "window label was {label:?}"
                    );
                    assert!(observation_id.is_none());
                    assert_eq!(authorization.provider, "oai");
                    assert_eq!(authorization.model_id, "gpt-6.1-terra");
                    assert_eq!(authorization.endpoint, server.origin);
                    match authorization.scope.as_str() {
                        "screenshot" => {
                            report.screenshot_prompts += 1;
                            assert_eq!(tool_name, "computer_observe");
                            assert!(arguments.get("observationId").is_none());
                            send_decision(&handle, true);
                        }
                        "continuous" => {
                            report.continuous_prompts += 1;
                            if behavior == Behavior::RevokeContinuousOnApproval {
                                let paths =
                                    PiPaths::resolve_with_dir(Some(env.agent_dir.as_path()));
                                std::fs::write(
                                    paths.global_settings_path(),
                                    r#"{"computerUse":{"mode":"auto","continuousObservation":"never"}}"#,
                                )
                                .unwrap();
                            }
                            send_decision(&handle, behavior != Behavior::DenyContinuous);
                        }
                        other => panic!("unexpected authorization scope: {other}"),
                    }
                } else {
                    assert_eq!(
                        mode, "confirm",
                        "full mode must not wait for action approval: {tool_name}"
                    );
                    report.normal_approvals.push(tool_name.clone());
                    let special_type = tool_name == "computer_type"
                        && matches!(
                            behavior,
                            Behavior::CancelOnTypeApproval
                                | Behavior::CorrectOnTypeApproval
                                | Behavior::StopObservationOnTypeApproval
                                | Behavior::StopObservationThenCorrect
                        );
                    if tool_call_id == "second_click" {
                        let id = observation_id.expect("second click must be host-bound");
                        let frame = computer_frame.expect("missing automatic approval image");
                        let (_, images) =
                            user_message(server.desktop_requests().last().unwrap()).unwrap();
                        assert_eq!(frame["window"], arguments["window"]);
                        assert_eq!(frame["observationId"], id);
                        assert!(
                            frame["data"] == images[0],
                            "approval did not show the planning frame"
                        );
                        let initial = report
                            .tools
                            .iter()
                            .find(|t| t.name == "computer_observe")
                            .unwrap();
                        assert_ne!(initial.details.as_ref().unwrap()["observationId"], id);
                        send_decision(&handle, false);
                    } else if tool_name == "computer_type" && type_approval.is_some() {
                        let pending = handle.pending_tool_approval.lock().unwrap().take().unwrap();
                        assert!(type_approval.take().unwrap().send(pending).is_ok());
                    } else if !special_type {
                        send_decision(&handle, true);
                    } else {
                        assert!(
                            handle.pending_tool_approval.lock().unwrap().is_some(),
                            "pending approval exists"
                        );
                        match behavior {
                            Behavior::CancelOnTypeApproval => {
                                handle.cancel.cancel();
                            }
                            Behavior::CorrectOnTypeApproval => {
                                let mut mgr = session
                                    .try_lock()
                                    .expect("session available while waiting for approval");
                                handle
                                    .enqueue_input(
                                        &mut mgr,
                                        QueuedInput::new(
                                            CORRECTION_TEXT.into(),
                                            Vec::new(),
                                            "steer",
                                        ),
                                    )
                                    .unwrap();
                                report.correction_queued = true;
                                assert!(!handle.cancel.is_cancelled());
                            }
                            Behavior::StopObservationOnTypeApproval
                            | Behavior::StopObservationThenCorrect => {
                                let task_id = last_task_id
                                    .clone()
                                    .expect("task id from ComputerUseStatus before approval");
                                assert!(
                                    handle.stop_desktop_observation(&handle.run_id, &task_id),
                                    "stop_desktop_observation must stop the active observer"
                                );
                                report.stop_called = true;
                                if behavior == Behavior::StopObservationThenCorrect {
                                    let mut mgr = session
                                        .try_lock()
                                        .expect("session available after stopping observation");
                                    handle
                                        .enqueue_input(
                                            &mut mgr,
                                            QueuedInput::new(
                                                CORRECTION_TEXT.into(),
                                                Vec::new(),
                                                "steer",
                                            ),
                                        )
                                        .unwrap();
                                    report.correction_queued = true;
                                }
                            }
                            _ => unreachable!("special behavior checked above"),
                        }
                    }
                }
            }
            AgentStreamEvent::ToolApprovalResolved { approved, .. } => {
                report.resolved.push(approved);
            }
            AgentStreamEvent::ToolExecEnd {
                tool_name,
                is_error,
                result,
                ..
            } => {
                let text = result
                    .content
                    .iter()
                    .filter_map(|part| match part {
                        ToolResultContentPart::Text { text } => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                // 自建窗口在输入返回后重绘，保证静态桌面也能产生真正的动作后帧。
                if !is_error && matches!(tool_name.as_str(), "computer_click" | "computer_type") {
                    fixture.ready.set_text(fixture.ready.status, &tool_name);
                }
                report.tools.push(ToolEnd {
                    name: tool_name,
                    is_error,
                    text,
                    details: result.details,
                });
            }
            AgentStreamEvent::Retrying { .. } => report.retries += 1,
            AgentStreamEvent::TextDelta { delta, .. } => report.final_text.push_str(&delta),
            AgentStreamEvent::RunFinished { status, error, .. } => {
                report.finished_status = status;
                report.finished_error = error;
                break;
            }
            _ => {}
        }
    }
    task.await.unwrap();
    assert!(
        handle.pending_tool_approval.lock().unwrap().is_none(),
        "pending approval survived run end"
    );
    report.handle_cancel_cancelled = handle.cancel.is_cancelled();
    report.diagnostics = serde_json::to_string(&state.run_reports.latest(&session_id)).unwrap();
    let _ = state.active_runs.remove(&session_id);
    report
}

fn assert_statuses(report: &RunReport, expect_fast: bool) {
    assert!(
        !report.statuses.is_empty(),
        "expected ComputerUseStatus events"
    );
    let mut saw_fast_observing = false;
    for status in &report.statuses {
        let observing = status["observing"].as_bool().expect("observing bool");
        if observing {
            assert_eq!(status["mode"], "fast", "observing requires fast mode");
            saw_fast_observing = true;
        }
        if status["phase"] == "ended" {
            assert!(!observing, "ended status must not observe: {status}");
        }
        if !expect_fast {
            assert_eq!(
                status["mode"], "standard",
                "expected standard status: {status}"
            );
            assert!(!observing, "standard status must not observe: {status}");
        }
    }
    assert_eq!(
        saw_fast_observing, expect_fast,
        "fast observing status presence mismatch"
    );
    let ended = report.statuses.last().expect("ended status");
    assert_eq!(ended["phase"], "ended");
    assert_eq!(ended["observing"], false);
}

fn fixture_token_from_tools(report: &RunReport) -> String {
    let windows = report
        .tools
        .iter()
        .find(|tool| tool.name == "computer_windows" && !tool.is_error)
        .expect("computer_windows result");
    let parsed: Value = serde_json::from_str(&windows.text).expect("windows result JSON");
    parsed["windows"]
        .as_array()
        .expect("windows array")
        .iter()
        .find(|window| {
            window["title"] == FIXTURE_TITLE
                && window["pid"].as_u64() == Some(std::process::id() as u64)
        })
        .and_then(|window| window["window"].as_str())
        .expect("fixture window token")
        .to_string()
}

fn verify_host_read(
    report: &RunReport,
    tool_name: &str,
    token: &str,
    expected_value: &str,
    expected_status: &str,
) {
    let tool = report
        .tools
        .iter()
        .find(|tool| tool.name == tool_name && !tool.is_error)
        .unwrap_or_else(|| panic!("missing successful {tool_name} result"));
    let details = tool
        .details
        .as_ref()
        .unwrap_or_else(|| panic!("{tool_name} missing details"));
    let action_id = details["actionId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .unwrap_or_else(|| panic!("{tool_name} missing actionId"));
    assert_eq!(
        details["actionState"], "sent",
        "{tool_name} formal actionState must remain sent"
    );
    let read = details
        .get("desktopRead")
        .unwrap_or_else(|| panic!("{tool_name} missing desktopRead"));
    assert_eq!(read["source"], "host");
    assert_eq!(read["toolName"], "computer_inspect");
    assert_eq!(read["data"]["window"], token);
    assert_eq!(plain_field(&read["data"]).unwrap()["value"], expected_value);
    let review = &read["details"]["desktopReview"];
    assert_eq!(review["actionId"], action_id);
    assert_eq!(review["status"], expected_status);
    assert_eq!(review["source"], "uia");
    assert_eq!(review["needsFrame"], false);
}

fn verify_standard_input_results(report: &RunReport) {
    for name in ["computer_click", "computer_type"] {
        let tool = report
            .tools
            .iter()
            .find(|tool| tool.name == name && !tool.is_error)
            .unwrap_or_else(|| panic!("missing standard {name} result"));
        let details = tool
            .details
            .as_ref()
            .unwrap_or_else(|| panic!("standard {name} missing details"));
        assert!(details["actionId"]
            .as_str()
            .is_some_and(|id| !id.is_empty()));
        assert_eq!(details["actionState"], "sent");
        assert!(
            details.get("desktopRead").is_none(),
            "standard mode must not attach host auto read"
        );
    }
}

fn tool_names(report: &RunReport) -> Vec<&str> {
    report.tools.iter().map(|tool| tool.name.as_str()).collect()
}

fn assert_request_separation(server: &ScriptServer) {
    let probes = server.probe_requests();
    assert_eq!(probes.len(), 2, "exactly two probe requests expected");
    for body in &probes {
        let tools = body["tools"].as_array().expect("probe tools");
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["name"], "probe_report");
        let serialized = body.to_string();
        assert!(!serialized.contains("computer_windows"));
        assert!(!serialized.contains("computer_observe"));
    }
    let desktops = server.desktop_requests();
    assert_eq!(
        desktops.len(),
        server.desktop_count(),
        "desktop request log and counter diverged"
    );
    for body in &desktops {
        let tools = body["tools"].as_array().expect("desktop tools");
        let names = tools
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect::<Vec<_>>();
        if !body["instructions"]
            .as_str()
            .is_some_and(|instructions| instructions.contains("PRAgent Computer Use"))
        {
            assert!(
                names.contains(&"computer_windows"),
                "natural-language takeover did not expose computer_windows: {names:?}"
            );
            continue;
        }
        assert_eq!(names.len(), 8, "desktop tool list: {names:?}");
        for expected in [
            "computer_windows",
            "computer_observe",
            "computer_inspect",
            "computer_click",
            "computer_type",
            "computer_key",
            "computer_scroll",
            "computer_drag",
        ] {
            assert!(names.contains(&expected), "missing desktop tool {expected}");
        }
        assert!(!names.contains(&"probe_report"));
    }
}

async fn scenario_cancel_on_type() {
    let env = TempEnv::new("fast_cancel");
    let fixture = Fixture::spawn();
    let server = ScriptServer::start(ScriptKind::FastTypeThenCancel, fixture.ready.edit).await;
    write_mock_config(&env, &server.base_url, "auto");
    let state = Arc::new(AppRuntimeState::new());
    verify_probe(&env, &state, &server).await;
    fixture.ready.set_text(fixture.ready.edit, "");
    let clicks_before = button_clicks();
    let desktop_before = server.desktop_count();
    server.set_script(ScriptKind::FastTypeThenCancel, fixture.ready.edit);

    let report = run_task(
        &env,
        &state,
        &fixture,
        &server,
        "confirm",
        Behavior::CancelOnTypeApproval,
        "cancel-type",
    )
    .await;
    assert_eq!(report.finished_status, "aborted");
    assert_eq!(report.finished_error, None);
    assert_eq!(report.final_text, "");
    assert_eq!(report.screenshot_prompts, 1);
    assert_eq!(report.continuous_prompts, 1);
    assert_eq!(
        report.normal_approvals,
        ["computer_windows", "computer_click", "computer_type"]
    );
    assert_eq!(report.resolved, [true, true, true, true, false]);
    assert_statuses(&report, true);
    assert_eq!(
        tool_names(&report),
        [
            "computer_windows",
            "computer_observe",
            "computer_click",
            "computer_type"
        ]
    );
    let token = fixture_token_from_tools(&report);
    verify_host_read(&report, "computer_click", &token, "", "unverified");
    let failed_type = report
        .tools
        .iter()
        .find(|tool| tool.name == "computer_type")
        .expect("aborted type result");
    assert!(failed_type.is_error);
    let details = failed_type.details.as_ref().expect("aborted details");
    assert_eq!(details["aborted"], true);
    assert!(details.get("desktopRead").is_none());
    assert_eq!(control_text(fixture.ready.edit), "");
    assert_eq!(button_clicks() - clicks_before, 0);
    assert_eq!(server.desktop_count() - desktop_before, 4);
    assert_eq!(server.probe_count(), 2);
    assert_eq!(server.images_per_step(), [0, 0, 1, 1]);
    assert_eq!(
        server.replies(),
        [
            "computer_windows",
            "computer_observe",
            "computer_click",
            "computer_type"
        ]
    );
    assert_eq!(server.errors(), Vec::<String>::new());
    assert!(report.handle_cancel_cancelled);
}

async fn scenario_correction_on_type() {
    let env = TempEnv::new("fast_correct");
    let fixture = Fixture::spawn();
    let server = ScriptServer::start(ScriptKind::FastTypeThenCorrect, fixture.ready.edit).await;
    write_mock_config(&env, &server.base_url, "auto");
    let state = Arc::new(AppRuntimeState::new());
    verify_probe(&env, &state, &server).await;
    fixture.ready.set_text(fixture.ready.edit, "");
    let clicks_before = button_clicks();
    let desktop_before = server.desktop_count();
    server.set_script(ScriptKind::FastTypeThenCorrect, fixture.ready.edit);

    let report = run_task(
        &env,
        &state,
        &fixture,
        &server,
        "confirm",
        Behavior::CorrectOnTypeApproval,
        "correct-type",
    )
    .await;
    assert_eq!(
        report.finished_status, "completed",
        "{:?}",
        report.finished_error
    );
    assert_eq!(report.finished_error, None);
    assert_eq!(
        report.final_text,
        format!("{CORRECTED_FINAL_TEXT}{UNVERIFIED_INPUT_NOTE}")
    );
    assert!(report.correction_queued);
    assert_eq!(report.screenshot_prompts, 1);
    assert_eq!(report.continuous_prompts, 1);
    assert_eq!(
        report.normal_approvals,
        [
            "computer_windows",
            "computer_click",
            "computer_type",
            "computer_observe"
        ]
    );
    assert_eq!(report.resolved, [true, true, true, true, false, true]);
    assert_statuses(&report, true);
    assert_eq!(
        tool_names(&report),
        [
            "computer_windows",
            "computer_observe",
            "computer_click",
            "computer_type",
            "computer_observe"
        ]
    );
    let token = fixture_token_from_tools(&report);
    verify_host_read(&report, "computer_click", &token, "", "unverified");
    let interrupted_type = report
        .tools
        .iter()
        .find(|tool| tool.name == "computer_type")
        .expect("interrupted type result");
    assert!(interrupted_type.is_error);
    let details = interrupted_type
        .details
        .as_ref()
        .expect("interrupted details");
    assert_eq!(details["status"], "interrupted");
    assert_eq!(details["actionState"], "blocked");
    assert!(details.get("desktopRead").is_none());
    let fresh_observe = report
        .tools
        .iter()
        .filter(|tool| tool.name == "computer_observe" && !tool.is_error)
        .count();
    assert_eq!(fresh_observe, 2, "correction must force a fresh observe");
    assert_eq!(control_text(fixture.ready.edit), "");
    assert_eq!(button_clicks() - clicks_before, 0);
    assert_eq!(server.desktop_count() - desktop_before, 6);
    assert_eq!(server.probe_count(), 2);
    assert_eq!(server.images_per_step(), [0, 0, 1, 1, 0, 1]);
    assert_eq!(
        server.replies(),
        [
            "computer_windows",
            "computer_observe",
            "computer_click",
            "computer_type",
            "computer_observe",
            "text"
        ]
    );
    assert_eq!(server.errors(), Vec::<String>::new());
    assert!(!report.handle_cancel_cancelled);
}

async fn scenario_stop_observation() {
    let env = TempEnv::new("fast_stop_obs");
    let fixture = Fixture::spawn();
    let server = ScriptServer::start(ScriptKind::FastTypeThenStop, fixture.ready.edit).await;
    write_mock_config(&env, &server.base_url, "auto");
    let state = Arc::new(AppRuntimeState::new());
    verify_probe(&env, &state, &server).await;
    fixture.ready.set_text(fixture.ready.edit, "");
    let clicks_before = button_clicks();
    let desktop_before = server.desktop_count();
    server.set_script(ScriptKind::FastTypeThenStop, fixture.ready.edit);

    let report = run_task(
        &env,
        &state,
        &fixture,
        &server,
        "confirm",
        Behavior::StopObservationOnTypeApproval,
        "stop-observation",
    )
    .await;
    assert_eq!(report.finished_status, "aborted");
    assert_eq!(report.finished_error, None);
    assert_eq!(report.final_text, "");
    assert!(report.stop_called);
    assert!(
        !report.handle_cancel_cancelled,
        "observation stop must not cancel the run handle"
    );
    assert_eq!(report.screenshot_prompts, 1);
    assert_eq!(report.continuous_prompts, 1);
    assert_eq!(
        report.normal_approvals,
        ["computer_windows", "computer_click", "computer_type"]
    );
    assert_eq!(report.resolved, [true, true, true, true, false]);
    assert_statuses(&report, true);
    let last_observing = report
        .statuses
        .iter()
        .rposition(|status| status["observing"] == true)
        .expect("fast observing status before independent stop");
    assert!(
        report.statuses[last_observing + 1..]
            .iter()
            .all(|status| status["observing"] == false),
        "observation must not revive after independent stop: {:?}",
        report.statuses
    );
    let ended = report.statuses.last().expect("ended status");
    assert_eq!(ended["phase"], "ended");
    assert_eq!(ended["observing"], false);
    assert_eq!(
        tool_names(&report),
        [
            "computer_windows",
            "computer_observe",
            "computer_click",
            "computer_type"
        ]
    );
    let token = fixture_token_from_tools(&report);
    verify_host_read(&report, "computer_click", &token, "", "unverified");
    let interrupted_type = report
        .tools
        .iter()
        .find(|tool| tool.name == "computer_type")
        .expect("interrupted type result");
    assert!(interrupted_type.is_error);
    let details = interrupted_type
        .details
        .as_ref()
        .expect("interrupted details");
    assert_eq!(details["status"], "interrupted");
    assert_eq!(details["actionState"], "blocked");
    assert!(details.get("desktopRead").is_none());
    assert_eq!(control_text(fixture.ready.edit), "");
    assert_eq!(button_clicks() - clicks_before, 0);
    assert_eq!(server.desktop_count() - desktop_before, 4);
    assert_eq!(server.probe_count(), 2);
    assert_eq!(server.images_per_step(), [0, 0, 1, 1]);
    assert_eq!(
        server.replies(),
        [
            "computer_windows",
            "computer_observe",
            "computer_click",
            "computer_type"
        ]
    );
    assert_eq!(server.errors(), Vec::<String>::new());
}

async fn scenario_stop_then_correct() {
    let env = TempEnv::new("fast_stop_correct");
    let fixture = Fixture::spawn();
    let server = ScriptServer::start(ScriptKind::FastTypeThenCorrect, fixture.ready.edit).await;
    write_mock_config(&env, &server.base_url, "auto");
    let state = Arc::new(AppRuntimeState::new());
    verify_probe(&env, &state, &server).await;
    fixture.ready.set_text(fixture.ready.edit, "");
    let clicks_before = button_clicks();
    let desktop_before = server.desktop_count();
    server.set_script(ScriptKind::FastTypeThenCorrect, fixture.ready.edit);

    let report = run_task(
        &env,
        &state,
        &fixture,
        &server,
        "confirm",
        Behavior::StopObservationThenCorrect,
        "stop-then-correct",
    )
    .await;
    assert_eq!(
        report.finished_status, "completed",
        "{:?}",
        report.finished_error
    );
    assert_eq!(
        report.final_text,
        format!("{CORRECTED_FINAL_TEXT}{UNVERIFIED_INPUT_NOTE}")
    );
    assert!(report.stop_called && report.correction_queued);
    assert!(!report.handle_cancel_cancelled);
    assert_eq!(report.screenshot_prompts, 1);
    assert_eq!(report.continuous_prompts, 1, "stop must not renew consent");
    assert_eq!(
        report.normal_approvals,
        [
            "computer_windows",
            "computer_click",
            "computer_type",
            "computer_observe"
        ]
    );
    assert_eq!(report.resolved, [true, true, true, true, false, true]);
    let mut observing = false;
    let mut observation_starts = 0;
    for status in &report.statuses {
        let current = status["observing"] == true;
        if current && !observing {
            observation_starts += 1;
        }
        observing = current;
    }
    assert_eq!(
        observation_starts, 1,
        "continuous observation must not restart after stop: {:?}",
        report.statuses
    );
    assert!(report
        .statuses
        .iter()
        .any(|status| status["mode"] == "standard"));
    let ended = report.statuses.last().expect("ended status");
    assert_eq!(ended["phase"], "ended");
    assert_eq!(ended["observing"], false);
    assert_eq!(
        tool_names(&report),
        [
            "computer_windows",
            "computer_observe",
            "computer_click",
            "computer_type",
            "computer_observe"
        ]
    );
    let token = fixture_token_from_tools(&report);
    verify_host_read(&report, "computer_click", &token, "", "unverified");
    let interrupted_type = report
        .tools
        .iter()
        .find(|tool| tool.name == "computer_type")
        .expect("interrupted type result");
    assert!(interrupted_type.is_error);
    let details = interrupted_type
        .details
        .as_ref()
        .expect("interrupted type details");
    assert_eq!(details["actionState"], "blocked");
    assert!(details.get("desktopRead").is_none());
    assert!(report
        .tools
        .iter()
        .filter(|tool| tool.name == "computer_observe")
        .all(|tool| tool
            .details
            .as_ref()
            .is_none_or(|details| details.get("desktopRead").is_none())));
    assert_eq!(control_text(fixture.ready.edit), "");
    assert_eq!(button_clicks() - clicks_before, 0);
    assert_eq!(server.desktop_count() - desktop_before, 6);
    assert_eq!(server.images_per_step(), [0, 0, 1, 1, 0, 1]);
    assert_eq!(server.errors(), Vec::<String>::new());
}

async fn scenario_incomplete_stream(truncated: bool) {
    let tag = if truncated {
        "fast_truncated"
    } else {
        "fast_failed"
    };
    let script = if truncated {
        ScriptKind::TruncatedTypeStream
    } else {
        ScriptKind::FailedTypeStream
    };
    let env = TempEnv::new(tag);
    let fixture = Fixture::spawn();
    let server = ScriptServer::start(script, fixture.ready.edit).await;
    write_mock_config(&env, &server.base_url, "auto");
    let state = Arc::new(AppRuntimeState::new());
    verify_probe(&env, &state, &server).await;
    fixture.ready.set_text(fixture.ready.edit, "");
    let clicks_before = button_clicks();
    let desktop_before = server.desktop_count();
    server.set_script(script, fixture.ready.edit);

    let report = run_task(
        &env,
        &state,
        &fixture,
        &server,
        "full",
        Behavior::Normal,
        tag,
    )
    .await;
    assert_eq!(report.finished_status, "error");
    let error = report.finished_error.as_deref().unwrap_or_default();
    if truncated {
        assert!(
            error.contains("Incomplete model response"),
            "truncated error was {error:?}"
        );
    } else {
        assert!(
            error.contains("synthetic failed response"),
            "failed error was {error:?}"
        );
    }
    assert_eq!(report.final_text, "");
    assert_eq!(report.screenshot_prompts, 1);
    assert_eq!(report.continuous_prompts, 1);
    assert!(report.normal_approvals.is_empty());
    assert_statuses(&report, true);
    assert_eq!(
        tool_names(&report),
        ["computer_windows", "computer_observe", "computer_click"]
    );
    assert!(report.tools.iter().all(|tool| !tool.is_error));
    let token = fixture_token_from_tools(&report);
    verify_host_read(&report, "computer_click", &token, "", "unverified");
    assert_eq!(control_text(fixture.ready.edit), "");
    assert_eq!(button_clicks() - clicks_before, 0);
    assert_eq!(server.desktop_count() - desktop_before, 4);
    assert_eq!(server.probe_count(), 2);
    assert_eq!(server.images_per_step(), [0, 0, 1, 1]);
    let expected_kind = if truncated {
        "stream_truncated"
    } else {
        "stream_failed"
    };
    assert_eq!(
        server.replies(),
        [
            "computer_windows",
            "computer_observe",
            "computer_click",
            expected_kind
        ]
    );
    assert_eq!(server.errors(), Vec::<String>::new());
}

#[tokio::test]
#[ignore = "requires an interactive Windows desktop for the real Win32 fixture window"]
async fn fast_five_turn_full_and_confirm_on_fixture() {
    let env = TempEnv::new("fast_five");
    let fixture = Fixture::spawn();
    let server = ScriptServer::start(ScriptKind::FastFive, fixture.ready.edit).await;
    write_mock_config(&env, &server.base_url, "auto");
    let state = Arc::new(AppRuntimeState::new());
    verify_probe(&env, &state, &server).await;

    for (mode, run_tag) in [("full", "fast-full"), ("confirm", "fast-confirm")] {
        fixture.ready.set_text(fixture.ready.edit, "");
        assert_eq!(control_text(fixture.ready.edit), "");
        let clicks_before = button_clicks();
        let desktop_before = server.desktop_count();
        let probe_before = server.probe_count();
        server.set_script(ScriptKind::FastFive, fixture.ready.edit);

        let report = run_task(
            &env,
            &state,
            &fixture,
            &server,
            mode,
            Behavior::Normal,
            run_tag,
        )
        .await;
        assert_eq!(
            report.finished_status, "completed",
            "{mode}: {:?}",
            report.finished_error
        );
        assert_eq!(report.finished_error, None);
        assert_eq!(report.final_text, FINAL_TEXT);
        assert_eq!(report.screenshot_prompts, 1, "{mode} screenshot prompt");
        assert_eq!(report.continuous_prompts, 1, "{mode} continuous prompt");
        if mode == "full" {
            assert!(
                report.normal_approvals.is_empty(),
                "full mode asked for action approvals: {:?}",
                report.normal_approvals
            );
            assert_eq!(report.resolved, [true, true]);
        } else {
            assert_eq!(
                report.normal_approvals,
                ["computer_windows", "computer_click", "computer_type"]
            );
            assert_eq!(report.resolved, [true, true, true, true, true]);
        }
        assert_statuses(&report, true);
        assert_eq!(
            tool_names(&report),
            [
                "computer_windows",
                "computer_observe",
                "computer_click",
                "computer_type"
            ]
        );
        assert!(report.tools.iter().all(|tool| !tool.is_error));
        let token = fixture_token_from_tools(&report);
        verify_host_read(&report, "computer_click", &token, "", "unverified");
        verify_host_read(&report, "computer_type", &token, DRAFT, "verified");
        assert_eq!(
            control_text(fixture.ready.edit),
            DRAFT,
            "{mode} fixture text"
        );
        assert_eq!(
            button_clicks() - clicks_before,
            0,
            "{mode} submit button callbacks"
        );
        assert_eq!(
            server.desktop_count() - desktop_before,
            5,
            "{mode} desktop requests"
        );
        assert_eq!(
            server.probe_count() - probe_before,
            0,
            "{mode} no extra probe"
        );
        assert_eq!(
            server.images_per_step(),
            [0, 0, 1, 1, 1],
            "{mode} images per turn"
        );
        assert_eq!(
            server.replies(),
            [
                "computer_windows",
                "computer_observe",
                "computer_click",
                "computer_type",
                "text"
            ]
        );
        assert_eq!(server.errors(), Vec::<String>::new());
        assert!(!report.handle_cancel_cancelled);
    }

    fixture.ready.set_text(fixture.ready.edit, "");
    let reobserve_clicks = button_clicks();
    let reobserve_before = server.desktop_count();
    server.set_script(ScriptKind::FastReobserve, fixture.ready.edit);
    let reobserve_report = run_task(
        &env,
        &state,
        &fixture,
        &server,
        "full",
        Behavior::Normal,
        "fast-reobserve-same-intent",
    )
    .await;
    assert_eq!(
        reobserve_report.finished_status, "completed",
        "{:?}",
        reobserve_report.finished_error
    );
    assert_eq!(reobserve_report.final_text, FINAL_TEXT);
    assert_eq!(reobserve_report.continuous_prompts, 1);
    assert_eq!(reobserve_report.screenshot_prompts, 1);
    assert_statuses(&reobserve_report, true);
    assert_eq!(
        tool_names(&reobserve_report),
        [
            "computer_windows",
            "computer_observe",
            "computer_click",
            "computer_observe",
            "computer_type"
        ]
    );
    let token = fixture_token_from_tools(&reobserve_report);
    verify_host_read(
        &reobserve_report,
        "computer_click",
        &token,
        "",
        "unverified",
    );
    verify_host_read(
        &reobserve_report,
        "computer_type",
        &token,
        DRAFT,
        "verified",
    );
    assert_eq!(control_text(fixture.ready.edit), DRAFT);
    assert_eq!(button_clicks() - reobserve_clicks, 0);
    assert_eq!(server.desktop_count() - reobserve_before, 6);
    assert_eq!(server.images_per_step(), [0, 0, 1, 1, 1, 1]);
    assert_eq!(
        server.replies(),
        [
            "computer_windows",
            "computer_observe",
            "computer_click",
            "computer_observe",
            "computer_type",
            "text"
        ]
    );
    assert_eq!(server.errors(), Vec::<String>::new());
    assert_request_separation(&server);
}

#[tokio::test]
#[ignore = "requires an interactive Windows desktop for the real Win32 fixture window"]
async fn fast_standard_same_model_and_denied_continuous_on_fixture() {
    let env = TempEnv::new("fast_standard");
    let fixture = Fixture::spawn();
    let server = ScriptServer::start(ScriptKind::FastFive, fixture.ready.edit).await;
    write_mock_config(&env, &server.base_url, "auto");
    let state = Arc::new(AppRuntimeState::new());
    verify_probe(&env, &state, &server).await;

    // 同一进程先跑高速闭环，再切换到仅标准偏好；不重启进程、端点或夹具。
    fixture.ready.set_text(fixture.ready.edit, "");
    let clicks_before = button_clicks();
    let desktop_before = server.desktop_count();
    server.set_script(ScriptKind::NaturalLanguageFast, fixture.ready.edit);
    let fast_report = run_task_with_text(
        &env,
        &state,
        &fixture,
        &server,
        TaskRunSpec {
            user_text: USER_TASK,
            mode: "full",
            behavior: Behavior::Normal,
            run_tag: "natural-language-fast",
            type_approval: None,
        },
    )
    .await;
    assert_eq!(
        fast_report.finished_status, "completed",
        "{:?}",
        fast_report.finished_error
    );
    assert_eq!(fast_report.final_text, FINAL_TEXT);
    assert_statuses(&fast_report, true);
    assert_eq!(server.desktop_count() - desktop_before, 5);
    assert_eq!(server.images_per_step(), [0, 0, 1, 1, 1]);
    assert_eq!(
        tool_names(&fast_report),
        [
            "computer_windows",
            "computer_observe",
            "computer_click",
            "computer_type"
        ]
    );
    assert_eq!(
        server.replies(),
        [
            "computer_windows",
            "computer_observe",
            "computer_click",
            "computer_type",
            "text"
        ]
    );
    assert_eq!(server.probe_count(), 2);
    let fast_token = fixture_token_from_tools(&fast_report);
    verify_host_read(
        &fast_report,
        "computer_click",
        &fast_token,
        "",
        "unverified",
    );
    verify_host_read(
        &fast_report,
        "computer_type",
        &fast_token,
        DRAFT,
        "verified",
    );
    assert_eq!(control_text(fixture.ready.edit), DRAFT);
    assert_eq!(button_clicks() - clicks_before, 0);
    assert_eq!(server.errors(), Vec::<String>::new());

    // 仅标准偏好：同模型 SSE 七轮、零探测、无连续令牌、无宿主读回。
    write_settings(&env, "standard");
    fixture.ready.set_text(fixture.ready.edit, "");
    let clicks_before = button_clicks();
    let desktop_before = server.desktop_count();
    let probe_before = server.probe_count();
    server.set_script(ScriptKind::SevenTurn, fixture.ready.edit);
    let standard_report = run_task(
        &env,
        &state,
        &fixture,
        &server,
        "full",
        Behavior::Normal,
        "standard-preference",
    )
    .await;
    assert_eq!(
        standard_report.finished_status, "completed",
        "{:?}",
        standard_report.finished_error
    );
    assert_eq!(standard_report.final_text, FINAL_TEXT);
    assert_eq!(standard_report.screenshot_prompts, 1);
    assert_eq!(standard_report.continuous_prompts, 0);
    assert!(standard_report.normal_approvals.is_empty());
    assert_eq!(standard_report.resolved, [true]);
    assert_statuses(&standard_report, false);
    assert_eq!(
        tool_names(&standard_report),
        [
            "computer_windows",
            "computer_observe",
            "computer_click",
            "computer_inspect",
            "computer_type",
            "computer_inspect"
        ]
    );
    assert!(standard_report.tools.iter().all(|tool| !tool.is_error));
    verify_standard_input_results(&standard_report);
    assert!(standard_report.tools.iter().all(|tool| tool
        .details
        .as_ref()
        .is_none_or(|details| details.get("desktopRead").is_none())));
    assert_eq!(control_text(fixture.ready.edit), DRAFT);
    assert_eq!(button_clicks() - clicks_before, 0);
    assert_eq!(server.desktop_count() - desktop_before, 7);
    assert_eq!(
        server.probe_count() - probe_before,
        0,
        "standard preference must not probe"
    );
    assert_eq!(server.images_per_step(), [0, 0, 1, 0, 0, 0, 0]);
    assert_eq!(
        server.replies(),
        [
            "computer_windows",
            "computer_observe",
            "computer_click",
            "computer_inspect",
            "computer_type",
            "computer_inspect",
            "text"
        ]
    );
    assert_eq!(server.errors(), Vec::<String>::new());
    assert!(!standard_report.handle_cancel_cancelled);
    assert!(!fixture_token_from_tools(&standard_report).is_empty());

    // 拒绝或在审批中撤销持续观察：都只保留已单独批准的按需单张路径。
    for (behavior, tag) in [
        (Behavior::DenyContinuous, "denied-continuous"),
        (Behavior::RevokeContinuousOnApproval, "revoked-continuous"),
    ] {
        write_settings(&env, "auto");
        fixture.ready.set_text(fixture.ready.edit, "");
        let clicks_before = button_clicks();
        let desktop_before = server.desktop_count();
        let probe_before = server.probe_count();
        server.set_script(ScriptKind::SevenTurn, fixture.ready.edit);
        let denied_report = run_task(&env, &state, &fixture, &server, "full", behavior, tag).await;
        assert_eq!(
            denied_report.finished_status, "completed",
            "{:?}",
            denied_report.finished_error
        );
        assert_eq!(denied_report.final_text, FINAL_TEXT);
        assert_eq!(denied_report.screenshot_prompts, 1);
        assert_eq!(denied_report.continuous_prompts, 1);
        assert!(denied_report.normal_approvals.is_empty());
        assert_eq!(denied_report.resolved, [true, false]);
        assert_statuses(&denied_report, false);
        assert_eq!(
            tool_names(&denied_report),
            [
                "computer_windows",
                "computer_observe",
                "computer_click",
                "computer_inspect",
                "computer_type",
                "computer_inspect"
            ]
        );
        assert!(denied_report.tools.iter().all(|tool| !tool.is_error));
        verify_standard_input_results(&denied_report);
        assert_eq!(control_text(fixture.ready.edit), DRAFT);
        assert_eq!(button_clicks() - clicks_before, 0);
        assert_eq!(server.desktop_count() - desktop_before, 7);
        assert_eq!(server.probe_count() - probe_before, 0);
        assert_eq!(server.images_per_step(), [0, 0, 1, 0, 0, 0, 0]);
        assert_eq!(
            server.replies(),
            [
                "computer_windows",
                "computer_observe",
                "computer_click",
                "computer_inspect",
                "computer_type",
                "computer_inspect",
                "text"
            ]
        );
        assert_eq!(server.errors(), Vec::<String>::new());
        assert!(!denied_report.handle_cancel_cancelled);
        assert_request_separation(&server);
    }
}

#[tokio::test]
#[ignore = "requires an interactive Windows desktop for the real Win32 fixture window"]
async fn fast_automatic_frame_approval_is_bound_and_temporary() {
    let env = TempEnv::new("fast_approval");
    let fixture = Fixture::spawn();
    let server = ScriptServer::start(ScriptKind::DenySecondClick, fixture.ready.edit).await;
    write_mock_config(&env, &server.base_url, "auto");
    let state = Arc::new(AppRuntimeState::new());
    verify_probe(&env, &state, &server).await;
    fixture.ready.set_text(fixture.ready.edit, "");
    let report = run_task(
        &env,
        &state,
        &fixture,
        &server,
        "confirm",
        Behavior::Normal,
        "deny-second-click",
    )
    .await;
    assert_eq!(server.errors(), Vec::<String>::new());
    assert_eq!(server.images_per_step(), [0, 0, 1, 1, 0]);
    assert_eq!(report.resolved, [true, true, true, true, false]);
    assert_eq!(
        tool_names(&report),
        [
            "computer_windows",
            "computer_observe",
            "computer_click",
            "computer_click"
        ]
    );
    let rejected = report.tools.last().unwrap();
    assert!(rejected.is_error);
    assert_eq!(rejected.details.as_ref().unwrap()["actionState"], "blocked");
    assert!(!report.diagnostics.contains("computerFrame"));
    assert_statuses(&report, true);
}

#[tokio::test]
#[ignore = "requires an interactive Windows desktop for the real Win32 fixture window"]
async fn fast_failure_controls_on_fixture() {
    scenario_cancel_on_type().await;
    scenario_correction_on_type().await;
    scenario_stop_observation().await;
    scenario_stop_then_correct().await;
    scenario_incomplete_stream(false).await;
    scenario_incomplete_stream(true).await;
}

#[tokio::test]
#[ignore = "requires an interactive Windows desktop for the real Win32 fixture window"]
async fn fast_transport_faults_never_replay_input_on_fixture() {
    let env = TempEnv::new("fast_transport_faults");
    let fixture = Fixture::spawn();
    let server = ScriptServer::start(ScriptKind::FastFive, fixture.ready.edit).await;
    write_mock_config(&env, &server.base_url, "auto");
    let state = Arc::new(AppRuntimeState::new());
    verify_probe(&env, &state, &server).await;

    for (script, expected_requests, expected_types, expected_value, expected_status) in [
        (ScriptKind::EofTypeStream, 4, 0, "", "error"),
        (ScriptKind::EofAfterType, 5, 1, DRAFT, "error"),
        (ScriptKind::RateLimitAfterType, 5, 1, DRAFT, "error"),
        (ScriptKind::ReplayedTypeStream, 5, 1, DRAFT, "completed"),
    ] {
        fixture.ready.set_text(fixture.ready.edit, "");
        let clicks_before = button_clicks();
        let requests_before = server.desktop_count();
        server.set_script(script, fixture.ready.edit);
        let report = run_task(
            &env,
            &state,
            &fixture,
            &server,
            "full",
            Behavior::Normal,
            &format!("transport-{script:?}"),
        )
        .await;
        assert_eq!(
            report.finished_status, expected_status,
            "{script:?}: {:?}",
            report.finished_error
        );
        assert_eq!(
            report.retries, 0,
            "{script:?} must not retry after a sent action"
        );
        assert_eq!(
            server.desktop_count() - requests_before,
            expected_requests,
            "{script:?}"
        );
        assert_eq!(
            report
                .tools
                .iter()
                .filter(|tool| tool.name == "computer_type")
                .count(),
            expected_types,
            "{script:?}"
        );
        assert_eq!(
            control_text(fixture.ready.edit),
            expected_value,
            "{script:?}"
        );
        assert_eq!(button_clicks() - clicks_before, 0);
        assert_statuses(&report, true);
        if expected_types == 1 {
            let token = fixture_token_from_tools(&report);
            verify_host_read(&report, "computer_type", &token, DRAFT, "verified");
        }
        for secret in [
            TEST_KEY,
            DRAFT,
            "Authorization",
            "data:image/",
            "base64",
            "unrelated-prior-chat",
        ] {
            assert!(
                !report.diagnostics.contains(secret),
                "{script:?} diagnostic leaked {secret}"
            );
        }
        assert_request_separation(&server);
        assert_eq!(server.errors(), Vec::<String>::new(), "{script:?}");
    }
}

#[tokio::test]
#[ignore = "requires an interactive Windows desktop for the real Win32 fixture window"]
async fn fast_two_runs_same_window_reject_late_approval_on_fixture() {
    let env_a = TempEnv::new("same_window_a");
    let env_b = TempEnv::new("same_window_b");
    let fixture = Fixture::spawn();
    let server_a = ScriptServer::start(ScriptKind::FastFive, fixture.ready.edit).await;
    let server_b = ScriptServer::start(ScriptKind::FastFive, fixture.ready.edit).await;
    write_mock_config(&env_a, &server_a.base_url, "auto");
    write_mock_config(&env_b, &server_b.base_url, "auto");
    let state = Arc::new(AppRuntimeState::new());
    verify_probe(&env_a, &state, &server_a).await;
    verify_probe(&env_b, &state, &server_b).await;
    fixture.ready.set_text(fixture.ready.edit, "");
    let clicks_before = button_clicks();
    let user_text = format!("/computer {USER_TASK}");
    let (approval_tx, approval_rx) = tokio::sync::oneshot::channel();
    let (report_a, report_b) = tokio::join!(
        run_task_with_text(
            &env_a,
            &state,
            &fixture,
            &server_a,
            TaskRunSpec {
                user_text: &user_text,
                mode: "confirm",
                behavior: Behavior::Normal,
                run_tag: "same-window-a",
                type_approval: Some(approval_tx),
            },
        ),
        async {
            let pending_a = tokio::time::timeout(Duration::from_secs(30), approval_rx)
                .await
                .expect("A must reach type approval")
                .unwrap();
            assert!(!pending_a.approval_id.is_empty());
            assert_eq!(control_text(fixture.ready.edit), "");
            let report_b = run_task(
                &env_b,
                &state,
                &fixture,
                &server_b,
                "full",
                Behavior::Normal,
                "same-window-b",
            )
            .await;
            assert_eq!(
                report_b.finished_status, "completed",
                "{:?}",
                report_b.finished_error
            );
            assert_eq!(control_text(fixture.ready.edit), DRAFT);
            // The old responder belongs only to A, even after B has ended.
            let _ = pending_a.responder.send(ToolApprovalDecision {
                approved: true,
                allow_for_session: false,
                feedback: None,
            });
            report_b
        }
    );
    assert_statuses(&report_a, true);
    assert_statuses(&report_b, true);
    assert_eq!(
        fixture_token_from_tools(&report_a),
        fixture_token_from_tools(&report_b)
    );
    assert_eq!(control_text(fixture.ready.edit), DRAFT);
    assert_eq!(button_clicks() - clicks_before, 0);
    assert!(
        report_a
            .tools
            .iter()
            .filter(|tool| tool.name == "computer_type")
            .all(|tool| {
                tool.details.as_ref().is_none_or(|details| {
                    details["actionState"] != "sent" && details.get("desktopRead").is_none()
                })
            }),
        "A must not submit the late-approved input"
    );
    assert_eq!(
        report_b
            .tools
            .iter()
            .filter(|tool| tool.name == "computer_type")
            .count(),
        1
    );
    assert_eq!(
        server_a.desktop_count(),
        4,
        "A must stop without replanning or replay"
    );
    assert_eq!(server_b.desktop_count(), 5);
    assert!(state.active_runs.is_empty());
    assert_eq!(server_a.errors(), Vec::<String>::new());
    assert_eq!(server_b.errors(), Vec::<String>::new());
}
