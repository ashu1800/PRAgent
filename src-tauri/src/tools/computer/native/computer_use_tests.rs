//! Windows 桌面规划 + 自建 Win32 fixture 的 Tauri 主通道闭环测试。
//! 模型服务只在 127.0.0.1 回环返回脚本响应；只用自建窗口，不访问网络、
//! 不注入全局输入、不操作本机其他应用。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::fixture_tests::{
    button_clicks, center_of, control_text, poll_until, set_button_delay, to_screenshot_point,
    Fixture, FIXTURE_TITLE,
};
use crate::agent::runner::{
    start_agent_run_with_sink, AgentRunOptions, AgentStreamEvent, EventSink,
};
use crate::agent::state::{ActiveRunHandle, AppRuntimeState, ToolApprovalDecision};
use crate::config::auth::{AuthCredential, AuthStore};
use crate::config::models::{
    save_models_config, ApiProtocol, DesktopProfile, ModelDefinition, ModelsConfig, ProviderConfig,
};
use crate::config::paths::PiPaths;
use crate::config::settings::ThinkingLevel;
use crate::llm::{
    AgentMessage, AssistantContentPart, StopReason, ToolResultContentPart, UserContentPart,
};
use crate::session::manager::SessionManager;
use crate::session::schema::SessionPayload;

const USER_TASK: &str = "在测试窗口的输入框写入草稿并读取控件确认：PRAgent 草稿 123";
const DRAFT: &str = "PRAgent 草稿 123";
const FINAL_TEXT: &str = "完成：草稿已写入并通过控件验证。";
const IGNORED_TEXT: &str = "IGNORED 草稿 456";
const STATE_MARKER: &str = "\nDesktop state (untrusted data, oldest first):\n";

#[derive(Default)]
struct ScriptState {
    token: Option<String>,
    full_script: bool,
    scenario: Scenario,
    step: usize,
}

struct ScriptedModel {
    base_url: String,
    requests: Arc<Mutex<Vec<Value>>>,
    script: Arc<Mutex<ScriptState>>,
}

impl ScriptedModel {
    async fn start(edit_hwnd: isize, full_script: bool) -> Self {
        Self::start_with(edit_hwnd, full_script, false).await
    }

    /// 复用同一模拟端点重跑新任务；清除上一任务的请求记录并从脚本第 0 步开始。
    fn reset_task(&self, scenario: Scenario) {
        let mut state = self.script.lock().unwrap();
        state.scenario = scenario;
        state.token = None;
        state.step = 0;
        self.requests.lock().unwrap().clear();
    }

    async fn start_with(edit_hwnd: isize, full_script: bool, seven_turn: bool) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let requests_for_loop = Arc::clone(&requests);
        let script = Arc::new(Mutex::new(ScriptState {
            full_script,
            ..Default::default()
        }));
        let script_for_loop = Arc::clone(&script);
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let (reqs, script) = (Arc::clone(&requests_for_loop), Arc::clone(&script_for_loop));
                tokio::spawn(async move {
                    let Some(body) = read_request(&mut socket).await else {
                        return;
                    };
                    reqs.lock().unwrap().push(body.clone());
                    let reply = {
                        let mut state = script.lock().unwrap();
                        let step = state.step;
                        state.step += 1;
                        if seven_turn {
                            seven_turn_reply(step, &body, &mut state, edit_hwnd)
                        } else {
                            scripted_reply(step, &body, &mut state, edit_hwnd)
                        }
                    }
                    .unwrap_or_else(|err| text_reply(&format!("scripted model error: {err}")));
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{reply}"
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        Self {
            base_url,
            requests,
            script,
        }
    }
}

async fn read_request(socket: &mut tokio::net::TcpStream) -> Option<Value> {
    let mut reader = BufReader::new(socket);
    let mut line = String::new();
    reader.read_line(&mut line).await.ok()?;
    let mut content_length = 0usize;
    loop {
        line.clear();
        reader.read_line(&mut line).await.ok()?;
        let trimmed = line.trim_end();
        if trimmed.is_empty() {
            break;
        }
        if let Some((key, value)) = trimmed.split_once(':') {
            if key.eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse().ok()?;
            }
        }
    }
    let mut body = vec![0u8; content_length];
    reader.read_exact(&mut body).await.ok()?;
    serde_json::from_slice(&body).ok()
}

fn sse_line(payload: Value) -> String {
    format!("data: {payload}\n\n")
}

fn tool_reply(id: &str, name: &str, args: &Value) -> String {
    batch_tool_reply(&[(id, name, args)])
}

fn batch_tool_reply(calls: &[(&str, &str, &Value)]) -> String {
    let mut events = String::new();
    for (index, (id, name, args)) in calls.iter().enumerate() {
        let start = json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":index,"id":id,"type":"function","function":{"name":name,"arguments":""}}]}}]});
        let arguments = json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":index,"function":{"arguments":args.to_string()}}]}}]});
        events.push_str(&sse_line(start));
        events.push_str(&sse_line(arguments));
    }
    let finish = json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}});
    format!("{events}{}data: [DONE]\n\n", sse_line(finish))
}

fn text_reply(text: &str) -> String {
    let delta = json!({"choices":[{"index":0,"delta":{"content":text}}]});
    let finish = json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}});
    format!("{}{}data: [DONE]\n\n", sse_line(delta), sse_line(finish))
}

/// 校验规划请求隔离：只有系统提示与本次任务；撤权后不得继续提供截图及坐标工具。
fn user_message(body: &Value, revoked: bool) -> Result<(String, Vec<String>), String> {
    let messages = body["messages"].as_array().ok_or("messages missing")?;
    let tools = body["tools"].as_array().ok_or("tools missing")?;
    let mut expected = vec![
        "computer_windows",
        "computer_inspect",
        "computer_type",
        "computer_key",
    ];
    if !revoked {
        expected.extend([
            "computer_observe",
            "computer_click",
            "computer_scroll",
            "computer_drag",
        ]);
    }
    ensure(
        tools.len() == expected.len()
            && expected
                .iter()
                .all(|name| tools.iter().any(|tool| tool["function"]["name"] == *name)),
        "desktop planner tool list did not match screenshot permission",
    )?;
    ensure(
        messages.len() == 2
            && messages[0]["role"] == "system"
            && messages[1]["role"] == "user"
            && messages[0]["content"]
                .as_str()
                .is_some_and(|prompt| prompt.contains("PRAgent Computer Use")),
        "desktop planner request lost isolation",
    )?;
    let (text, images) = match &messages[1]["content"] {
        Value::String(text) => (text.clone(), Vec::new()),
        Value::Array(parts) => {
            let (mut texts, mut images) = (Vec::new(), Vec::new());
            for part in parts {
                match part["type"].as_str() {
                    Some("text") => texts.push(
                        part["text"]
                            .as_str()
                            .ok_or("text part missing text")?
                            .to_string(),
                    ),
                    Some("image_url") => images.push(
                        part["image_url"]["url"]
                            .as_str()
                            .and_then(|url| url.strip_prefix("data:image/jpeg;base64,"))
                            .ok_or("observation is not a JPEG data URL")?
                            .to_string(),
                    ),
                    _ => return Err("unexpected user content part".into()),
                }
            }
            (texts.join("\n"), images)
        }
        _ => return Err("unexpected user content".into()),
    };
    if text.contains("unrelated-prior-chat") {
        return Err("prior chat leaked into desktop planner".into());
    }
    Ok((text, images))
}

fn desktop_state(text: &str) -> Result<Value, String> {
    let pos = text
        .find(STATE_MARKER)
        .ok_or("desktop task state missing")?;
    serde_json::from_str(text[pos + STATE_MARKER.len()..].trim_end())
        .map_err(|e| format!("desktop task state invalid JSON: {e}"))
}

/// `recent` 按从旧到新排列，返回某工具最近一次的动作载荷。
fn latest<'a>(state: &'a Value, tool: &str) -> Option<&'a Value> {
    state["recent"]
        .as_array()?
        .iter()
        .rev()
        .find(|action| action[0] == tool)
        .map(|action| &action[1])
}

/// 只取真正提交成功的输入动作；被拦截的同批重复项不能当成成功回执。
fn sent_action<'a>(state: &'a Value, tool: &str) -> Option<&'a Value> {
    state["recent"].as_array()?.iter().rev().find_map(|action| {
        (action[0] == tool && action[1]["actionState"] == "sent").then_some(&action[1])
    })
}

fn script_token(state: &ScriptState) -> Result<String, String> {
    state
        .token
        .clone()
        .ok_or_else(|| "script lost window token".to_string())
}

fn fixture_window(listing: &Value) -> Option<&Value> {
    listing["latestRead"]["windows"]
        .as_array()?
        .iter()
        .find(|w| {
            w["title"] == FIXTURE_TITLE && w["pid"].as_u64() == Some(std::process::id() as u64)
        })
}

fn plain_field(tree: &Value) -> Result<&Value, String> {
    tree["controls"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|row| row["role"] == "field" && row["secure"] == false && row["bounds"].is_object())
        .ok_or_else(|| "语义表中找不到普通输入框".to_string())
}

fn scripted_reply(
    index: usize,
    body: &Value,
    state: &mut ScriptState,
    edit_hwnd: isize,
) -> Result<String, String> {
    let revoked = state.scenario == Scenario::RevokePendingClick && index >= 4;
    let (text, images) = user_message(body, revoked)?;
    if !text.starts_with(USER_TASK) {
        return Err("task text missing from planner message".into());
    }
    match index {
        0 if text == USER_TASK => Ok(tool_reply("call_windows", "computer_windows", &json!({}))),
        0 => Err("first planner request should contain only the task".into()),
        1 => {
            let event = desktop_state(&text)?;
            let fixture = fixture_window(&event)
                .ok_or("fixture window not listed with fixture title and this process PID")?;
            let window = fixture["window"]
                .as_str()
                .filter(|token| !token.trim().is_empty())
                .ok_or("fixture window token missing")?
                .to_string();
            state.token = Some(window.clone());
            Ok(tool_reply(
                "call_observe",
                "computer_observe",
                &json!({ "window": window }),
            ))
        }
        2 => Ok(tool_reply(
            "call_inspect",
            "computer_inspect",
            &json!({ "window": script_token(state)? }),
        )),
        3 => {
            let window = script_token(state)?;
            let event = desktop_state(&text)?;
            let tree = &event["latestRead"];
            if tree["window"] != window.as_str() || tree["coordinateSpace"] != "screenshot" {
                return Err("inspect control tree not bound to the current screenshot".into());
            }
            let bounds = &plain_field(tree)?["bounds"];
            let (x, y) = (
                bounds["x"].as_u64().ok_or("field x missing")?
                    + bounds["width"].as_u64().ok_or("field width missing")? / 2,
                bounds["y"].as_u64().ok_or("field y missing")?
                    + bounds["height"].as_u64().ok_or("field height missing")? / 2,
            );
            if state.scenario == Scenario::RefreshBeforeClick {
                // 模型已拿到带图请求，在返回点击前由另一意图换图，不能借新图发卡。
                ensure(images.len() == 1, "缺少待失效的点击依据")?;
                super::tests::call("computer_observe", json!({"window": window}))?;
            }
            Ok(tool_reply(
                "call_click",
                "computer_click",
                &json!({ "window": window, "x": x, "y": y }),
            ))
        }
        4 if sent_action(&desktop_state(&text)?, "computer_click").is_none() => {
            Ok(text_reply("截图失效，未发送点击。"))
        }
        4 => {
            let window = script_token(state)?;
            let type_args = json!({ "window": &window, "text": DRAFT });
            if state.full_script {
                let key_args = json!({ "window": &window, "key": "backspace" });
                Ok(batch_tool_reply(&[
                    ("call_type", "computer_type", &type_args),
                    ("call_type_dup", "computer_type", &type_args),
                    ("call_key_backspace", "computer_key", &key_args),
                ]))
            } else {
                Ok(tool_reply("call_type", "computer_type", &type_args))
            }
        }
        5 => {
            let window = script_token(state)?;
            let deadline = Instant::now() + Duration::from_secs(3);
            while control_text(edit_hwnd) != DRAFT {
                if Instant::now() >= deadline {
                    return Err("fixture edit never received the posted draft".into());
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Ok(tool_reply(
                "call_verify",
                "computer_inspect",
                &json!({ "window": window }),
            ))
        }
        6 => Ok(tool_reply(
            "call_observe2",
            "computer_observe",
            &json!({ "window": script_token(state)? }),
        )),
        7 => Ok(text_reply(FINAL_TEXT)),
        other => Err(format!("unexpected planner request #{other}")),
    }
}

/// A04 固定七轮：列窗、观察、点击、核对焦点、输入、核对正文、总结。
fn seven_turn_reply(
    index: usize,
    body: &Value,
    state: &mut ScriptState,
    edit_hwnd: isize,
) -> Result<String, String> {
    if matches!(index, 0 | 1 | 5) {
        return scripted_reply(index, body, state, edit_hwnd);
    }
    let (text, images) = user_message(body, false)?;
    let event = desktop_state(&text)?;
    let window = script_token(state)?;
    match index {
        2 => {
            let meta = latest(&event, "computer_observe").ok_or("缺少本次观察")?;
            ensure(
                meta["window"] == window && images.len() == 1,
                "观察与目标窗口不匹配",
            )?;
            let (x, y) = to_screenshot_point(center_of(edit_hwnd), meta);
            Ok(tool_reply(
                "call_click",
                "computer_click",
                &json!({ "window": window, "x": x, "y": y }),
            ))
        }
        3 => Ok(tool_reply(
            "call_focus",
            "computer_inspect",
            &json!({ "window": window }),
        )),
        4 => {
            let click = sent_action(&event, "computer_click").ok_or("缺少点击回执")?;
            let tree = &event["latestRead"];
            ensure(
                click["window"] == window
                    && tree["window"] == window
                    && plain_field(tree)?["value"] == ""
                    && super::get_entry(&window)?.focus_hint.map(|(_, hwnd)| hwnd)
                        == Some(edit_hwnd),
                "后台输入目标不是本次点击的空白正文框",
            )?;
            Ok(tool_reply(
                "call_type",
                "computer_type",
                &json!({ "window": window, "text": DRAFT }),
            ))
        }
        6 => {
            let tree = &event["latestRead"];
            ensure(
                tree["window"] == window && plain_field(tree)?["value"] == DRAFT,
                "同窗正文读回不匹配",
            )?;
            Ok(text_reply(FINAL_TEXT))
        }
        other => Err(format!("unexpected seven-turn planner request #{other}")),
    }
}

fn ensure(condition: bool, message: &str) -> Result<(), String> {
    condition.then_some(()).ok_or_else(|| message.to_string())
}

/// 集中核对模型每轮实际收到的图、窗口令牌、控件树与动作反馈。
fn verify_requests(
    requests: &[Value],
    profile: DesktopProfile,
    ready: &Value,
    full: bool,
) -> Result<(), String> {
    ensure(requests.len() == 8, "expected 8 planner requests")?;
    let mut texts = Vec::new();
    let mut images = Vec::new();
    for body in requests {
        let (text, imgs) = user_message(body, false)?;
        texts.push(text);
        images.push(imgs);
    }
    ensure(
        texts[0] == USER_TASK && images[0].is_empty(),
        "first planner request was not only the task",
    )?;
    ensure(
        images[1].is_empty()
            && images[2].len() == 1
            && images[3] == images[2]
            && images[4..7].iter().all(Vec::is_empty)
            && images[7].len() == 1,
        "planner forwarded an older screenshot after new input or a fresh observe",
    )?;
    let listing = desktop_state(&texts[1])?;
    let fixture = fixture_window(&listing)
        .ok_or("fixture window not listed with fixture title and this process PID")?;
    let token = fixture["window"]
        .as_str()
        .filter(|token| !token.trim().is_empty())
        .ok_or("fixture window token missing")?;
    let observe_state = desktop_state(&texts[2])?;
    let meta = latest(&observe_state, "computer_observe").ok_or("no observe")?;
    let jpeg = (images[2].len() == 1)
        .then(|| BASE64.decode(&images[2][0]).ok())
        .flatten()
        .filter(|bytes| bytes.get(..2) == Some(&[0xff, 0xd8]))
        .ok_or("planner did not receive one JPEG observation")?;
    let decoded = image::load_from_memory(&jpeg).map_err(|e| e.to_string())?;
    let relative = profile == DesktopProfile::Relative1000;
    let dimensions_match = if relative {
        meta.get("width").is_none() && meta.get("height").is_none()
    } else {
        meta["width"] == decoded.width() && meta["height"] == decoded.height()
    };
    ensure(
        meta["window"] == token
            && dimensions_match
            && decoded.to_rgb8().pixels().any(|pixel| pixel.0 != [0, 0, 0]),
        "planner observation image/token mismatch or black",
    )?;
    let tree = &desktop_state(&texts[3])?["latestRead"];
    ensure(
        tree["window"] == token
            && tree["coordinateSpace"] == "screenshot"
            && plain_field(tree)?["value"]
                .as_str()
                .is_some_and(str::is_empty),
        "inspect tree not bound to the fresh screenshot",
    )?;
    let bounds = &plain_field(tree)?["bounds"];
    for (axis, size, dim) in [
        ("x", "width", decoded.width()),
        ("y", "height", decoded.height()),
    ] {
        let center = bounds[axis].as_u64().unwrap() + bounds[size].as_u64().unwrap() / 2;
        let pixel = if relative {
            (center * u64::from(dim - 1) + 500) / 1000
        } else {
            center
        };
        ensure(ready[axis] == pixel, "预览未使用本次截图的实际像素")?;
    }
    let click_state = desktop_state(&texts[4])?;
    let click = sent_action(&click_state, "computer_click").ok_or("no click")?;
    ensure(
        click["window"] == token
            && click["via"] == "window-message"
            && click["actionState"] == "sent",
        "click feedback did not report a submitted window-message receipt",
    )?;
    let type_state = desktop_state(&texts[5])?;
    let recent = type_state["recent"]
        .as_array()
        .ok_or("recent type actions missing")?;
    let mut types = recent
        .iter()
        .filter_map(|entry| (entry[0] == "computer_type").then_some(&entry[1]));
    let first_type = types.next().ok_or("missing first type receipt")?;
    let second_type = types.next();
    ensure(
        types.next().is_none(),
        "unexpected extra type receipts in one turn",
    )?;
    let (typed, blocked_type) = match (first_type, second_type) {
        (first, None) if !full && first["actionState"] == "sent" => (first, None),
        (first, Some(second))
            if full && first["actionState"] == "sent" && second["actionState"] == "blocked" =>
        {
            (first, Some(second))
        }
        _ => return Err("type receipt sequence mismatch".into()),
    };
    ensure(
        typed["window"] == token
            && typed["actionState"] == "sent"
            && typed["typedChars"].as_u64() == Some(DRAFT.chars().count() as u64),
        "type feedback mismatch",
    )?;
    if let Some(blocked) = blocked_type {
        ensure(
            blocked["actionId"].as_str().is_some()
                && blocked["actionId"] != typed["actionId"]
                && blocked["typedChars"].is_null(),
            "duplicate type was not visibly blocked without submission",
        )?;
    }
    let verify = &desktop_state(&texts[6])?["latestRead"];
    let path = &plain_field(tree)?["path"];
    let written = verify["controls"]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["path"] == *path))
        .ok_or("original field missing after input")?;
    ensure(
        verify["window"] == token
            && verify["coordinateSpace"] == "window"
            && written["role"] == "field"
            && written["secure"] == false
            && written["editable"] == true
            && written["value"] == DRAFT,
        "control tree readback did not match the draft in the selected field",
    )?;
    // 无图时相对制式不能把窗口像素冒充截图坐标；像素制式保留当前窗口边界。
    ensure(
        if relative {
            written.get("bounds").is_none()
        } else {
            written["bounds"].is_object()
        },
        "post-input field bounds did not match the coordinate profile",
    )?;
    let observe2_state = desktop_state(&texts[7])?;
    let meta2 = latest(&observe2_state, "computer_observe").ok_or("no 2nd observe")?;
    let refreshed = (images[7].len() == 1 && images[7][0] != images[2][0])
        .then(|| BASE64.decode(&images[7][0]).ok())
        .flatten()
        .filter(|bytes| bytes.get(..2) == Some(&[0xff, 0xd8]));
    ensure(
        meta2["window"] == token && refreshed.is_some(),
        "second observation did not deliver a fresh JPEG for the fixture",
    )
}

fn temp_env(tag: &str) -> (PathBuf, PathBuf, PathBuf) {
    let base = std::env::temp_dir().join(format!(
        "pragent_computer_use_{tag}_{}",
        &uuid::Uuid::new_v4().to_string()[..8]
    ));
    let (agent_dir, workspace) = (base.join("agent"), base.join("ws"));
    std::fs::create_dir_all(&agent_dir).unwrap();
    std::fs::create_dir_all(&workspace).unwrap();
    (base, agent_dir, workspace)
}

fn write_mock_config(agent_dir: &Path, base_url: &str, profile: DesktopProfile) {
    let paths = PiPaths::resolve_with_dir(Some(agent_dir));
    let mut models = ModelsConfig::default();
    models.providers.insert(
        "oai".into(),
        ProviderConfig {
            name: Some("oai".into()),
            base_url: base_url.into(),
            api: Some(ApiProtocol::OpenaiCompletions),
            models: vec![ModelDefinition {
                id: "m".into(),
                name: Some("m".into()),
                api: Some(ApiProtocol::OpenaiCompletions),
                reasoning: true,
                input: Some(vec!["text".into(), "image".into()]),
                extra: [("desktopProfile".into(), json!(profile))].into(),
                max_tokens: Some(4096),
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
            key: "test-secret-key".into(),
        },
    );
    auth.save(&paths.auth_path()).unwrap();
}

struct Approval {
    tool: String,
    arguments: Value,
    label: Option<String>,
    observation: Option<String>,
}

fn check_confirm_approvals(approvals: &[Approval], expected: &[&str]) {
    assert_eq!(
        approvals
            .iter()
            .map(|a| a.tool.as_str())
            .collect::<Vec<_>>()
            .as_slice(),
        expected
    );
    for approval in approvals {
        assert!(approval.arguments.get("observationId").is_none());
        if approval.tool == "computer_windows" {
            assert!(approval.label.is_none() && approval.observation.is_none());
            continue;
        }
        let label = approval
            .label
            .as_deref()
            .expect("approval needs trusted window label");
        assert!(
            label.contains(FIXTURE_TITLE) && label.contains(&format!("PID {}", std::process::id())),
            "label was {label:?}"
        );
        assert_eq!(
            approval.observation.is_some(),
            approval.tool == "computer_click"
        );
        if approval.tool == "computer_click" {
            assert!(approval.arguments["x"].is_u64() && approval.arguments["y"].is_u64());
        }
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Scenario {
    #[default]
    Normal,
    CancelOnType,
    RefreshBeforeClick,
    RefreshPendingClick,
    RevokePendingClick,
}

struct RunHarness<'a> {
    fixture: &'a Fixture,
    server: &'a ScriptedModel,
    agent_dir: &'a Path,
    workspace: &'a Path,
}

async fn run_mode(fixture: &Fixture, mode: &str, profile: DesktopProfile, scenario: Scenario) {
    let (base, agent_dir, workspace) = temp_env(mode);
    let server = ScriptedModel::start(fixture.ready.edit, mode == "full").await;
    write_mock_config(&agent_dir, &server.base_url, profile);
    let harness = RunHarness {
        fixture,
        server: &server,
        agent_dir: &agent_dir,
        workspace: &workspace,
    };
    run_mode_in(&harness, mode, profile, scenario, 1, None, false).await;
    let _ = std::fs::remove_dir_all(base);
}

async fn run_mode_in(
    harness: &RunHarness<'_>,
    mode: &str,
    profile: DesktopProfile,
    scenario: Scenario,
    history_messages: usize,
    label: Option<&'static str>,
    seven_turn: bool,
) {
    let fixture = harness.fixture;
    let server = harness.server;
    let agent_dir = harness.agent_dir;
    let workspace = harness.workspace;
    let cancel_on_type = scenario == Scenario::CancelOnType;
    let revoke = scenario == Scenario::RevokePendingClick;
    let block_click = matches!(
        scenario,
        Scenario::RefreshPendingClick | Scenario::RefreshBeforeClick
    ) || revoke;
    server.reset_task(scenario);
    let clicks_before = button_clicks();

    let mut manager =
        SessionManager::create_in_memory(workspace, "oai", "m", ThinkingLevel::High, None).unwrap();
    let filler = "x".repeat(180);
    for i in 0..history_messages.max(1) {
        let text = if i == 0 {
            "unrelated-prior-chat".to_string()
        } else {
            format!("unrelated-prior-chat history-{i} {filler}")
        };
        let message = if i % 2 == 0 {
            AgentMessage::User {
                content: vec![UserContentPart::Text { text }],
                timestamp: i as i64,
            }
        } else {
            AgentMessage::Assistant {
                content: vec![AssistantContentPart::Text { text }],
                api: ApiProtocol::OpenaiCompletions,
                provider: "oai".into(),
                model: "m".into(),
                usage: None,
                stop_reason: Some(StopReason::Stop),
                error_message: None,
                timestamp: i as i64,
            }
        };
        manager
            .append_payload(SessionPayload::Message { message })
            .unwrap();
    }
    let session_id = manager.header.id.clone();
    let session = Arc::new(tokio::sync::Mutex::new(manager));
    let handle = ActiveRunHandle::new(format!("computer-use-{mode}"));
    let state = Arc::new(AppRuntimeState::new());
    state.active_runs.insert(session_id.clone(), handle.clone());
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let channel = tauri::ipc::Channel::new(move |body| {
        let event: AgentStreamEvent = body.deserialize().unwrap();
        let _ = sender.send(event);
        Ok(())
    });
    let t0 = Instant::now();
    let watch_stop = Arc::new(AtomicBool::new(false));
    let watcher = label.map(|_| {
        let stop = Arc::clone(&watch_stop);
        let edit = fixture.ready.edit;
        thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(30);
            let mut seen = None;
            while !stop.load(Ordering::Relaxed) && Instant::now() < deadline {
                if seen.is_none() && control_text(edit) == DRAFT {
                    seen = Some(t0.elapsed().as_millis());
                }
                thread::sleep(Duration::from_millis(1));
            }
            seen
        })
    });
    let task = tokio::spawn(start_agent_run_with_sink(
        state,
        Arc::clone(&session),
        session_id,
        handle.run_id.clone(),
        AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: format!("/computer {USER_TASK}"),
            }],
            timestamp: Utc::now().timestamp_millis(),
        },
        handle.clone(),
        AgentRunOptions {
            agent_dir_override: Some(agent_dir.to_path_buf()),
            permission_mode_override: Some(mode.to_string()),
            ..Default::default()
        },
        EventSink::Tauri(channel),
    ));

    let mut ready_click = Value::Null;
    let mut resolved = Vec::new();
    let mut screenshot_prompts = 0;
    let (mut approvals, mut executed, mut skipped, mut final_text) =
        (Vec::new(), Vec::new(), Vec::new(), String::new());
    let mut listing_ms = None;
    let mut first_click_tool_ms = None;
    let mut first_type_tool_ms = None;
    let mut typed_action = None;
    let mut readback_ms = None;
    let mut readback_ok = false;
    let mut cancel_ms = None;
    let mut finish_ms = 0u128;
    let mut model_stream_ms = 0u64;
    let mut observe_ms = Vec::new();
    loop {
        let event = tokio::time::timeout(Duration::from_secs(120), receiver.recv())
            .await
            .expect("desktop run stalled waiting for an event");
        let Some(event) = event else { break };
        match event {
            AgentStreamEvent::ToolCallReady {
                tool_name,
                arguments,
                ..
            } if tool_name == "computer_click" => {
                assert!(ready_click.is_null());
                ready_click = arguments;
            }
            AgentStreamEvent::ToolApprovalRequested {
                tool_name,
                arguments,
                project_mcp_url,
                window_label,
                observation_id,
                computer_authorization,
                ..
            } => {
                let scope_prompt = computer_authorization.is_some();
                if let Some(auth) = computer_authorization {
                    screenshot_prompts += 1;
                    assert_eq!(tool_name, "computer_observe");
                    assert_eq!(auth.scope, "screenshot");
                    assert_eq!(auth.provider, "oai");
                    assert_eq!(auth.model_id, "m");
                    assert_eq!(
                        auth.endpoint,
                        url::Url::parse(&server.base_url)
                            .unwrap()
                            .origin()
                            .ascii_serialization()
                    );
                    assert!(window_label.is_some() && observation_id.is_none());
                }
                assert!(
                    mode == "confirm" || scope_prompt,
                    "full mode waited for action approval: {tool_name}"
                );
                assert!(project_mcp_url.is_none());
                if tool_name == "computer_click" {
                    assert_eq!(arguments, ready_click, "审批与预览像素不一致");
                    if revoke {
                        let paths = PiPaths::resolve_with_dir(Some(agent_dir));
                        std::fs::write(
                            paths.global_settings_path(),
                            r#"{"computerUse":{"screenshots":"never"}}"#,
                        )
                        .unwrap();
                    }
                }
                if scenario == Scenario::RefreshPendingClick && tool_name == "computer_click" {
                    // 模拟另一会话给同一自建窗口换了一张等尺寸截图，原请求仍只见过上一张。
                    let window = arguments["window"].clone();
                    tokio::task::spawn_blocking(move || {
                        super::tests::call("computer_observe", json!({"window": window})).unwrap();
                    })
                    .await
                    .unwrap();
                }
                let cancelling = cancel_on_type && tool_name == "computer_type";
                if mode == "confirm" {
                    approvals.push(Approval {
                        tool: tool_name,
                        arguments,
                        label: window_label,
                        observation: observation_id,
                    });
                }
                if cancelling {
                    assert!(handle.pending_tool_approval.lock().unwrap().is_some());
                    cancel_ms = Some(t0.elapsed().as_millis());
                    handle.cancel.cancel();
                    continue;
                }
                let pending = handle
                    .pending_tool_approval
                    .lock()
                    .unwrap()
                    .take()
                    .expect("pending approval exists");
                pending
                    .responder
                    .send(ToolApprovalDecision {
                        approved: true,
                        allow_for_session: false,
                        feedback: None,
                    })
                    .unwrap();
            }
            AgentStreamEvent::ToolApprovalResolved { approved, .. } => resolved.push(approved),
            AgentStreamEvent::ToolExecEnd {
                tool_call_id,
                tool_name,
                is_error,
                duration_ms,
                result,
                ..
            } => {
                let at = t0.elapsed().as_millis();
                if tool_name == "computer_windows" && listing_ms.is_none() {
                    listing_ms = Some(at);
                }
                if tool_name == "computer_observe" {
                    observe_ms.push(duration_ms);
                }
                if matches!(tool_name.as_str(), "computer_type" | "computer_click") && !is_error {
                    let details = result.details.as_ref().expect("input receipt");
                    assert!(details["actionId"].is_string());
                    assert_eq!(
                        details["actionState"], "sent",
                        "submission is not verification"
                    );
                }
                if tool_name == "computer_click" && !is_error && first_click_tool_ms.is_none() {
                    first_click_tool_ms = Some(at);
                }
                if tool_name == "computer_type" && !is_error && first_type_tool_ms.is_none() {
                    first_type_tool_ms = Some(at);
                    let details = result.details.as_ref().expect("missing type receipt");
                    assert_eq!(details["actionState"], "sent");
                    typed_action = Some(details["actionId"].as_str().unwrap().to_owned());
                }
                let tool_text = result_text_of(&result.content);
                if tool_name == "computer_inspect"
                    && first_type_tool_ms.is_some()
                    && readback_ms.is_none()
                    && tool_text.contains(DRAFT)
                {
                    if seven_turn {
                        let review =
                            &result.details.as_ref().expect("missing review")["desktopReview"];
                        assert_eq!(review["actionId"].as_str(), typed_action.as_deref());
                        assert_eq!(review["status"], "verified", "{review}");
                        assert_eq!(review["source"], "uia");
                        assert_eq!(review["needsFrame"], false);
                    }
                    readback_ms = Some(at);
                    readback_ok = true;
                }
                let is_skipped = result
                    .details
                    .as_ref()
                    .and_then(|details| details.get("status"))
                    .and_then(Value::as_str)
                    == Some("skipped");
                if mode == "full" && is_skipped {
                    assert!(is_error, "{mode} skipped tool {tool_name} must be error");
                    skipped.push((tool_call_id, tool_name));
                    continue;
                }
                if block_click && tool_name == "computer_click" {
                    let reason = if revoke {
                        "screenshot permission"
                    } else {
                        "computer_observe"
                    };
                    assert!(is_error && tool_text.contains(reason), "{tool_text}");
                    assert_eq!(result.details.unwrap()["actionState"], "blocked");
                    continue;
                }
                if cancel_on_type && is_error {
                    assert_eq!(tool_name, "computer_type");
                    assert_eq!(
                        result.details.expect("aborted details")["aborted"].as_bool(),
                        Some(true)
                    );
                    continue;
                }
                assert!(
                    !is_error,
                    "{mode} tool {tool_name} failed: {:?}",
                    result.content
                );
                if tool_name == "computer_click" {
                    let ToolResultContentPart::Text { text } = &result.content[0] else {
                        panic!("缺少原生点击回执");
                    };
                    let receipt: Value = serde_json::from_str(text).unwrap();
                    for key in ["window", "x", "y"] {
                        assert_eq!(receipt[key], ready_click[key], "执行与预览的 {key} 不一致");
                    }
                }
                if mode == "confirm" {
                    assert_eq!(
                        approvals.len(),
                        executed.len() + 1,
                        "input executed before approval: {tool_name}"
                    );
                }
                executed.push(tool_name);
            }
            AgentStreamEvent::MessageEnd { usage, .. } => {
                if let Some(ms) = usage.and_then(|usage| usage.duration_ms) {
                    model_stream_ms += ms;
                }
            }
            AgentStreamEvent::TextDelta { delta, .. } => final_text.push_str(&delta),
            AgentStreamEvent::RunFinished { status, error, .. } => {
                let expected_status = if cancel_on_type {
                    "aborted"
                } else {
                    "completed"
                };
                assert_eq!(status, expected_status, "{mode} run ended with {error:?}");
                finish_ms = t0.elapsed().as_millis();
                break;
            }
            _ => {}
        }
    }
    task.await.unwrap();
    assert_eq!(
        screenshot_prompts, 1,
        "one screenshot scope per task and fixture"
    );
    watch_stop.store(true, Ordering::Relaxed);
    let actual_input_ms = watcher.and_then(|join| join.join().unwrap());

    let expected: &[&str] = if seven_turn {
        &[
            "computer_windows",
            "computer_observe",
            "computer_click",
            "computer_inspect",
            "computer_type",
            "computer_inspect",
        ]
    } else {
        &[
            "computer_windows",
            "computer_observe",
            "computer_inspect",
            "computer_click",
            "computer_type",
            "computer_inspect",
            "computer_observe",
        ]
    };
    let executed_names: Vec<&str> = executed.iter().map(String::as_str).collect();
    let token = ready_click["window"].as_str().unwrap();
    assert!(
        super::get_entry(token).unwrap().focus_hint.is_none(),
        "任务结束后留下了输入目标"
    );
    if block_click {
        let pending = scenario != Scenario::RefreshBeforeClick;
        check_confirm_approvals(&approvals, &expected[..if pending { 4 } else { 3 }]);
        assert_eq!(
            resolved,
            if pending {
                vec![true, true, true, false]
            } else {
                vec![true; 3]
            }
        );
        assert_eq!(executed_names.as_slice(), &expected[..3]);
        assert_eq!(final_text, "截图失效，未发送点击。");
        let requests = server.requests.lock().unwrap();
        assert_eq!(requests.len(), 5);
        let (text, images) = user_message(&requests[4], revoke).unwrap();
        let state = desktop_state(&text).unwrap();
        assert!(images.is_empty() && state.get("screenshotWindow").is_none());
        assert_eq!(
            latest(&state, "computer_click").unwrap()["actionState"],
            "blocked"
        );
        assert_eq!(control_text(fixture.ready.edit), "");
        assert!(handle.pending_tool_approval.lock().unwrap().is_none());
    } else if cancel_on_type {
        assert!(final_text.is_empty(), "{mode} answered after cancel");
        assert_eq!(
            executed_names.as_slice(),
            &expected[..4],
            "{mode} executed tools after cancel"
        );
        assert_eq!(
            approvals
                .iter()
                .map(|a| a.tool.as_str())
                .collect::<Vec<_>>()
                .as_slice(),
            &expected[..5],
            "{mode} approvals before cancel"
        );
        assert_eq!(
            server.requests.lock().unwrap().len(),
            5,
            "{mode} planner requests after cancel"
        );
        assert!(
            handle.pending_tool_approval.lock().unwrap().is_none(),
            "{mode} pending approval survived cancel"
        );
        assert_eq!(
            control_text(fixture.ready.edit),
            "",
            "{mode} typed into fixture after cancel"
        );
    } else {
        assert_eq!(final_text, FINAL_TEXT, "{mode} final answer");
        assert_eq!(
            executed_names.as_slice(),
            expected,
            "{mode} tool execution order"
        );
        if mode == "full" {
            assert!(
                approvals.is_empty(),
                "full permission must not request desktop approval"
            );
            let skipped_calls: Vec<(&str, &str)> = skipped
                .iter()
                .map(|(id, name)| (id.as_str(), name.as_str()))
                .collect();
            assert_eq!(
                skipped_calls.as_slice(),
                &[
                    ("call_type_dup", "computer_type"),
                    ("call_key_backspace", "computer_key"),
                ],
                "{mode} skipped tool calls after repeated input"
            );
        } else {
            assert!(
                skipped.is_empty(),
                "{mode} should not produce skipped tool results"
            );
            check_confirm_approvals(&approvals, expected);
        }
        let requests_for_verify = server.requests.lock().unwrap();
        let verified = if seven_turn {
            verify_seven_turn_requests(&requests_for_verify, &ready_click)
        } else {
            verify_requests(&requests_for_verify, profile, &ready_click, mode == "full")
        };
        drop(requests_for_verify);
        verified.unwrap_or_else(|e| panic!("{mode}/{profile:?}: {e}"));
    }
    let stored = session.lock().await.build_llm_context(&Default::default());
    let saved_click = stored.llm_messages.iter().find_map(|message| {
        let AgentMessage::Assistant { content, .. } = message else {
            return None;
        };
        content.iter().find_map(|part| match part {
            AssistantContentPart::ToolCall {
                name, arguments, ..
            } if name == "computer_click" => Some(arguments),
            _ => None,
        })
    });
    assert_eq!(saved_click, Some(&ready_click), "会话记录与预览不一致");
    assert!(
        format!("{:?}", stored.llm_messages).contains("unrelated-prior-chat"),
        "{mode} session chat history was lost"
    );
    if let Some(label) = label {
        let requests = server.requests.lock().unwrap();
        let mut images = 0usize;
        let mut request_bytes = 0usize;
        let mut text_bytes = 0usize;
        for body in requests.iter() {
            let (_, imgs) = user_message(body, false).expect("baseline planner request");
            images += imgs.len();
            let size = serde_json::to_vec(body).map(|b| b.len()).unwrap_or(0);
            request_bytes += size;
            text_bytes += size.saturating_sub(imgs.iter().map(String::len).sum::<usize>());
        }
        let actual_edit = control_text(fixture.ready.edit);
        let callbacks = button_clicks().saturating_sub(clicks_before);
        let final_ok = !cancel_on_type && final_text == FINAL_TEXT;
        let cancel_to_finish_ms = cancel_ms.map(|at| finish_ms.saturating_sub(at));
        eprintln!(
            "[[computer-baseline]] label={} status={} history_messages={} requests={} images={} request_bytes={} text_bytes={} model_stream_ms={} listing_ms={} first_click_tool_ms={} first_type_tool_ms={} actual_input_ms={} readback_ms={} readback_ok={} finish_ms={} cancel_ms={} cancel_to_finish_ms={} observe_ms={:?} submit_callbacks={} approvals={} final_ok={} actual_edit_is_draft={}",
            label,
            if cancel_on_type { "aborted" } else { "completed" },
            history_messages,
            requests.len(),
            images,
            request_bytes,
            text_bytes,
            model_stream_ms,
            opt_ms(listing_ms),
            opt_ms(first_click_tool_ms),
            opt_ms(first_type_tool_ms),
            opt_ms(actual_input_ms),
            opt_ms(readback_ms),
            readback_ok,
            finish_ms,
            opt_ms(cancel_ms),
            opt_ms(cancel_to_finish_ms),
            observe_ms,
            callbacks,
            approvals.len(),
            final_ok,
            actual_edit == DRAFT,
        );
    }
}

#[tokio::test]
#[ignore = "requires an interactive Windows desktop for real window capture and background input"]
async fn computer_use_full_and_confirm_round_trip_on_fixture() {
    let fixture = Fixture::spawn();
    for scenario in [
        Scenario::RefreshPendingClick,
        Scenario::RefreshBeforeClick,
        Scenario::RevokePendingClick,
    ] {
        run_mode(&fixture, "confirm", DesktopProfile::Relative1000, scenario).await;
    }
    for (mode, profile) in [
        ("full", DesktopProfile::Pixels),
        ("confirm", DesktopProfile::Pixels),
        ("confirm", DesktopProfile::Relative1000),
    ] {
        fixture.ready.set_text(fixture.ready.edit, "");
        assert_eq!(control_text(fixture.ready.edit), "");
        run_mode(&fixture, mode, profile, Scenario::Normal).await;
        assert!(
            poll_until(
                || control_text(fixture.ready.edit) == DRAFT,
                Duration::from_secs(2)
            ),
            "fixture edit after {mode} run did not contain the draft"
        );
    }
    fixture.ready.set_text(fixture.ready.edit, "");
    assert_eq!(control_text(fixture.ready.edit), "");
    // 等待 computer_type 审批时取消：不批准、停止运行，输入框保持为空。
    run_mode(
        &fixture,
        "confirm",
        DesktopProfile::Relative1000,
        Scenario::CancelOnType,
    )
    .await;
}

// CU-0.2 标准模式离线基线：复用现有 run_mode_in、自建窗口与本地回环模拟端点。
// 只输出固定标签和数值，不输出窗口标题、截图或控件正文。
const SHORT_HISTORY_MESSAGES: usize = 2;
const LONG_HISTORY_MESSAGES: usize = 240;
const DELAYED_STATUS_MS: u64 = 180;

fn tool_text_json(out: &crate::tools::ToolExecutionOutput) -> Value {
    let text = out
        .content
        .iter()
        .find_map(|part| match part {
            ToolResultContentPart::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .expect("tool output missing text");
    serde_json::from_str(text).expect("tool output text is not JSON")
}

fn result_text_of(content: &[ToolResultContentPart]) -> String {
    content
        .iter()
        .filter_map(|part| match part {
            ToolResultContentPart::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn opt_ms(value: Option<u128>) -> String {
    value
        .map(|value| value.to_string())
        .unwrap_or_else(|| "none".into())
}

fn verify_seven_turn_requests(requests: &[Value], ready: &Value) -> Result<(), String> {
    ensure(
        requests.len() == 7,
        "expected 7 seven-turn planner requests",
    )?;
    let mut images = Vec::new();
    for body in requests {
        let (_, imgs) = user_message(body, false)?;
        images.push(imgs);
    }
    ensure(
        images[0].is_empty()
            && images[1].is_empty()
            && images[2].len() == 1
            && images[3].is_empty()
            && images[4].is_empty()
            && images[5].is_empty()
            && images[6].is_empty(),
        "seven-turn planner must carry exactly the observation needed before clicking",
    )?;
    ensure(
        ready["x"].is_u64() && ready["y"].is_u64(),
        "seven-turn click coordinates missing",
    )?;
    let (last_text, _) = user_message(&requests[6], false)?;
    let state = desktop_state(&last_text)?;
    ensure(
        plain_field(&state["latestRead"])?["value"] == DRAFT,
        "seven-turn final inspect did not contain the draft",
    )?;
    let recent = state["recent"]
        .as_array()
        .ok_or("seven-turn recent actions missing")?;
    let typed =
        sent_action(&state, "computer_type").ok_or("seven-turn sent type receipt missing")?;
    let typed_id = typed["actionId"]
        .as_str()
        .ok_or("seven-turn type actionId missing")?;
    let review = recent
        .iter()
        .filter_map(|entry| entry[1].get("desktopReview"))
        .find(|review| review["actionId"] == typed_id)
        .ok_or("seven-turn post-type review missing")?;
    ensure(
        review["status"] == "verified"
            && review["source"] == "uia"
            && review["needsFrame"] == false
            && state["screenshotWindow"].is_null(),
        "seven-turn review evidence or stale screenshot state mismatch",
    )?;
    ensure(
        typed["window"] == state["latestRead"]["window"] && typed["typedChars"].is_u64(),
        "seven-turn type receipt lost its window or submission data",
    )
}

/// 忽略输入反例：控件工具返回成功，但列表行不接收文字，后续读回与直接控件值都没有草稿。
fn run_ignored_input_counterexample(fixture: &Fixture) {
    fixture.ready.set_text(fixture.ready.edit, "");
    let cancel = CancellationToken::new();
    let listed = tool_text_json(
        &super::execute("computer_windows", &json!({}), &cancel).expect("list fixture window"),
    );
    let token = listed["windows"]
        .as_array()
        .expect("windows array")
        .iter()
        .find(|w| {
            w["title"].as_str() == Some(FIXTURE_TITLE)
                && w["pid"].as_u64() == Some(std::process::id() as u64)
        })
        .and_then(|w| w["window"].as_str())
        .expect("fixture window token")
        .to_string();
    super::execute("computer_observe", &json!({ "window": token }), &cancel)
        .expect("observe fixture");
    let tree = tool_text_json(
        &super::execute("computer_inspect", &json!({ "window": token }), &cancel)
            .expect("inspect fixture"),
    );
    let row = tree["controls"]
        .as_array()
        .expect("semantic controls")
        .iter()
        .find(|control| control["role"] == "row" && control["name"] == "item 1")
        .expect("fixture list row");
    let bounds = &row["bounds"];
    let x = bounds["x"].as_u64().unwrap() + bounds["width"].as_u64().unwrap() / 2;
    let y = bounds["y"].as_u64().unwrap() + bounds["height"].as_u64().unwrap() / 2;
    super::execute(
        "computer_click",
        &json!({ "window": token, "x": x, "y": y }),
        &cancel,
    )
    .expect("click fixture list row");
    let entry = super::get_entry(&token).unwrap();
    let hint = entry.input_hint(Some(super::FIXTURE_INTENT)).unwrap();
    assert_ne!(
        hint,
        Some(fixture.ready.edit),
        "列表点击不应继承旧编辑框提示"
    );
    let target = super::window::focus_window(&entry.target.content(), hint).unwrap();
    assert_ne!(
        target.0 as isize, fixture.ready.edit,
        "列表选择后输入仍会落入旧正文框"
    );
    let typed = tool_text_json(
        &super::execute(
            "computer_type",
            &json!({ "window": token, "text": IGNORED_TEXT }),
            &cancel,
        )
        .expect("ignored-input tool reports success"),
    );
    let after = tool_text_json(
        &super::execute("computer_inspect", &json!({ "window": token }), &cancel)
            .expect("inspect after ignored input"),
    );
    let typed_chars = typed["typedChars"].as_u64().expect("typedChars receipt");
    assert_eq!(typed_chars, IGNORED_TEXT.chars().count() as u64);
    assert!(!serde_json::to_string(&after)
        .unwrap()
        .contains(IGNORED_TEXT));
    assert_eq!(control_text(fixture.ready.edit), "");
    assert!(!control_text(fixture.ready.listbox).contains(IGNORED_TEXT));
    eprintln!(
        "[[computer-baseline]] label=ignored-input tool_success=true typed_chars={typed_chars} inspect_contains_text=false actual_control_contains_text=false readback_ok=false"
    );
}

struct ButtonDelayReset;

impl Drop for ButtonDelayReset {
    fn drop(&mut self) {
        set_button_delay(0);
    }
}

fn run_delayed_status_checks(button: isize, status: isize) {
    let cancel = CancellationToken::new();
    let listed = tool_text_json(
        &super::execute("computer_windows", &json!({}), &cancel).expect("list fixture window"),
    );
    let token = listed["windows"]
        .as_array()
        .expect("windows array")
        .iter()
        .find(|w| {
            w["title"].as_str() == Some(FIXTURE_TITLE)
                && w["pid"].as_u64() == Some(std::process::id() as u64)
        })
        .and_then(|w| w["window"].as_str())
        .expect("fixture window token")
        .to_string();
    let observe = super::execute("computer_observe", &json!({ "window": token }), &cancel)
        .expect("observe fixture");
    let meta = tool_text_json(&observe);
    let (x, y) = to_screenshot_point(center_of(button), &meta);
    let initial = control_text(status);
    let before = button_clicks();

    let _reset = ButtonDelayReset;
    set_button_delay(DELAYED_STATUS_MS);
    let started = Instant::now();
    let click_result = super::execute(
        "computer_click",
        &json!({ "window": token, "x": x, "y": y }),
        &cancel,
    );
    let click_tool_ms = started.elapsed().as_millis();
    let callback_seen = poll_until(|| button_clicks() > before, Duration::from_secs(2));
    let callback_ms = callback_seen.then(|| started.elapsed().as_millis());
    let early = control_text(status);
    let early_status_unchanged = early == initial && !early.contains("clicked");
    let status_seen = poll_until(
        || {
            let text = control_text(status);
            text != initial && text.contains("clicked")
        },
        Duration::from_secs(2),
    );
    let status_update_ms = status_seen.then(|| started.elapsed().as_millis());
    let expected = control_text(status);
    let inspect_after_update =
        super::execute("computer_inspect", &json!({ "window": token }), &cancel)
            .ok()
            .is_some_and(|out| tool_text_json(&out).to_string().contains(&expected));
    let callbacks = button_clicks().saturating_sub(before);
    click_result.expect("delayed-state button click should be accepted");
    assert_eq!(callbacks, 1, "button callback count mismatch");
    assert!(callback_ms.is_some());
    assert!(early_status_unchanged, "status was not delayed");
    let status_ms = status_update_ms.expect("status never updated");
    assert!(
        status_ms >= u128::from(DELAYED_STATUS_MS),
        "delayed status returned too early: {status_ms}ms"
    );
    assert!(
        inspect_after_update,
        "delayed status not visible to inspect"
    );
    eprintln!(
        "[[computer-baseline]] label=delayed-status delay_ms={} click_tool_ms={} callback_ms={} status_update_ms={} callbacks={} early_status_unchanged={} inspect_after_update={}",
        DELAYED_STATUS_MS,
        click_tool_ms,
        opt_ms(callback_ms),
        status_ms,
        callbacks,
        early_status_unchanged,
        inspect_after_update,
    );
}

#[tokio::test]
#[ignore = "requires an interactive Windows desktop for self-built fixture window capture and background input"]
async fn standard_mode_baseline_on_fixture() {
    let (base, agent_dir, workspace) = temp_env("baseline");
    let fixture = Fixture::spawn();
    {
        let server = ScriptedModel::start_with(fixture.ready.edit, false, true).await;
        write_mock_config(&agent_dir, &server.base_url, DesktopProfile::Pixels);
        let harness = RunHarness {
            fixture: &fixture,
            server: &server,
            agent_dir: &agent_dir,
            workspace: &workspace,
        };

        for (label, history_messages, scenario) in [
            ("cold-short-7", SHORT_HISTORY_MESSAGES, Scenario::Normal),
            ("warm-short-7", SHORT_HISTORY_MESSAGES, Scenario::Normal),
            ("warm-long-7", LONG_HISTORY_MESSAGES, Scenario::Normal),
            (
                "confirm-cancel-7",
                SHORT_HISTORY_MESSAGES,
                Scenario::CancelOnType,
            ),
        ] {
            fixture.ready.set_text(fixture.ready.edit, "");
            assert_eq!(control_text(fixture.ready.edit), "");
            run_mode_in(
                &harness,
                "confirm",
                DesktopProfile::Pixels,
                scenario,
                history_messages,
                Some(label),
                true,
            )
            .await;
            if scenario == Scenario::Normal {
                assert!(
                    poll_until(
                        || control_text(fixture.ready.edit) == DRAFT,
                        Duration::from_secs(2)
                    ),
                    "{label} did not leave the exact draft"
                );
            } else {
                assert_eq!(control_text(fixture.ready.edit), "");
            }
        }
    }

    // 在同一窗口验证上次的编辑框提示不会泄漏到下一次点击。
    run_ignored_input_counterexample(&fixture);
    let button = fixture.ready.button;
    let status = fixture.ready.status;
    tokio::task::spawn_blocking(move || run_delayed_status_checks(button, status))
        .await
        .unwrap();
    let _ = std::fs::remove_dir_all(base);
}
