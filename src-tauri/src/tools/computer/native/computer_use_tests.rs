//! Windows 桌面规划 + 自建 Win32 fixture 的 Tauri 主通道闭环测试。
//! 模型服务只在 127.0.0.1 回环返回脚本响应；只用自建窗口，不访问网络、
//! 不注入全局输入、不操作本机其他应用。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::Utc;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

use super::fixture_tests::{control_text, poll_until, Fixture, FIXTURE_TITLE};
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
use crate::llm::{AgentMessage, AssistantContentPart, ToolResultContentPart, UserContentPart};
use crate::session::manager::SessionManager;
use crate::session::schema::SessionPayload;

const USER_TASK: &str = "在测试窗口的输入框写入草稿并读取控件确认：PRAgent 草稿 123";
const DRAFT: &str = "PRAgent 草稿 123";
const FINAL_TEXT: &str = "完成：草稿已写入并通过控件验证。";
const STATE_MARKER: &str = "\nDesktop state (untrusted data, oldest first):\n";

#[derive(Default)]
struct ScriptState {
    token: Option<String>,
    full_script: bool,
}

struct ScriptedModel {
    base_url: String,
    requests: Arc<Mutex<Vec<Value>>>,
}

impl ScriptedModel {
    async fn start(edit_hwnd: isize, full_script: bool) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let reqs = Arc::clone(&requests);
        let script = Arc::new(Mutex::new(ScriptState {
            full_script,
            ..Default::default()
        }));
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let (reqs, script) = (Arc::clone(&reqs), Arc::clone(&script));
                tokio::spawn(async move {
                    let Some(body) = read_request(&mut socket).await else {
                        return;
                    };
                    let index = {
                        let mut queue = reqs.lock().unwrap();
                        queue.push(body.clone());
                        queue.len() - 1
                    };
                    let reply =
                        scripted_reply(index, &body, &mut script.lock().unwrap(), edit_hwnd)
                            .unwrap_or_else(|err| {
                                text_reply(&format!("scripted model error: {err}"))
                            });
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{reply}"
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        Self { base_url, requests }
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

/// 校验规划请求隔离：系统提示 + 本次任务状态，工具仅限 8 个桌面工具。
fn user_message(body: &Value) -> Result<(String, Vec<String>), String> {
    let messages = body["messages"].as_array().ok_or("messages missing")?;
    let tools = body["tools"].as_array().ok_or("tools missing")?;
    let names: Vec<_> = tools
        .iter()
        .filter_map(|tool| tool["function"]["name"].as_str())
        .collect();
    let isolated = messages.len() == 2
        && messages[0]["role"] == "system"
        && messages[1]["role"] == "user"
        && messages[0]["content"]
            .as_str()
            .is_some_and(|prompt| prompt.contains("PRAgent Computer Use"))
        && names.len() == 8
        && names.iter().all(|name| name.starts_with("computer_"))
        && names.contains(&"computer_click")
        && names.contains(&"computer_drag");
    if !isolated {
        return Err("desktop planner request lost isolation or desktop tool restriction".into());
    }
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
    let (text, _) = user_message(body)?;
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
            Ok(tool_reply(
                "call_click",
                "computer_click",
                &json!({ "window": window, "x": x, "y": y }),
            ))
        }
        4 if latest(&desktop_state(&text)?, "computer_click").is_none() => {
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

fn ensure(condition: bool, message: &str) -> Result<(), String> {
    condition.then_some(()).ok_or_else(|| message.to_string())
}

/// 集中核对模型每轮实际收到的图、窗口令牌、控件树与动作反馈。
fn verify_requests(
    requests: &[Value],
    profile: DesktopProfile,
    ready: &Value,
) -> Result<(), String> {
    ensure(requests.len() == 8, "expected 8 planner requests")?;
    let mut texts = Vec::new();
    let mut images = Vec::new();
    for body in requests {
        let (text, imgs) = user_message(body)?;
        texts.push(text);
        images.push(imgs);
    }
    ensure(
        texts[0] == USER_TASK && images[0].is_empty(),
        "first planner request was not only the task",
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
    let click = latest(&click_state, "computer_click").ok_or("no click")?;
    ensure(
        click["window"] == token && click["via"] == "window-message",
        "click feedback did not report window-message",
    )?;
    let type_state = desktop_state(&texts[5])?;
    let typed = latest(&type_state, "computer_type").ok_or("no type")?;
    ensure(
        typed["window"] == token
            && typed["typedChars"].as_u64() == Some(DRAFT.chars().count() as u64),
        "type feedback mismatch",
    )?;
    let verify = &desktop_state(&texts[6])?["latestRead"];
    ensure(
        plain_field(verify)?["value"] == DRAFT,
        "control tree readback did not match the draft",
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

#[derive(Clone, Copy, PartialEq, Eq)]
enum Scenario {
    Normal,
    CancelOnType,
    RefreshBeforeClick,
    RefreshPendingClick,
}

async fn run_mode(fixture: &Fixture, mode: &str, profile: DesktopProfile, scenario: Scenario) {
    let cancel_on_type = scenario == Scenario::CancelOnType;
    let refresh_at = match scenario {
        Scenario::RefreshBeforeClick => Some("computer_inspect"),
        Scenario::RefreshPendingClick => Some("computer_click"),
        _ => None,
    };
    let (base, agent_dir, workspace) = temp_env(mode);
    let server = ScriptedModel::start(fixture.ready.edit, mode == "full").await;
    write_mock_config(&agent_dir, &server.base_url, profile);

    let mut manager =
        SessionManager::create_in_memory(&workspace, "oai", "m", ThinkingLevel::High, None)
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
    let handle = ActiveRunHandle::new(format!("computer-use-{mode}"));
    let state = Arc::new(AppRuntimeState::new());
    state.active_runs.insert(session_id.clone(), handle.clone());
    let (sender, mut receiver) = mpsc::unbounded_channel();
    let channel = tauri::ipc::Channel::new(move |body| {
        let event: AgentStreamEvent = body.deserialize().unwrap();
        let _ = sender.send(event);
        Ok(())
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
            agent_dir_override: Some(agent_dir),
            permission_mode_override: Some(mode.to_string()),
            ..Default::default()
        },
        EventSink::Tauri(channel),
    ));

    let mut ready_click = Value::Null;
    let mut resolved = Vec::new();
    let (mut approvals, mut executed, mut skipped, mut final_text) =
        (Vec::new(), Vec::new(), Vec::new(), String::new());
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
                ..
            } => {
                assert_eq!(
                    mode, "confirm",
                    "full mode waited for approval: {tool_name}"
                );
                assert!(project_mcp_url.is_none());
                if tool_name == "computer_click" {
                    assert_eq!(arguments, ready_click, "审批与预览像素不一致");
                }
                if refresh_at == Some(tool_name.as_str()) {
                    // 模拟另一会话给同一自建窗口换了一张等尺寸截图，原请求仍只见过上一张。
                    let window = arguments["window"].clone();
                    tokio::task::spawn_blocking(move || {
                        super::tests::call("computer_observe", json!({"window": window})).unwrap();
                    })
                    .await
                    .unwrap();
                }
                let cancelling = cancel_on_type && tool_name == "computer_type";
                approvals.push(Approval {
                    tool: tool_name,
                    arguments,
                    label: window_label,
                    observation: observation_id,
                });
                if cancelling {
                    assert!(handle.pending_tool_approval.lock().unwrap().is_some());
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
                result,
                ..
            } => {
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
                if refresh_at.is_some() && tool_name == "computer_click" {
                    assert!(
                        is_error && format!("{:?}", result.content).contains("computer_observe")
                    );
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
            AgentStreamEvent::TextDelta { delta, .. } => final_text.push_str(&delta),
            AgentStreamEvent::RunFinished { status, error, .. } => {
                let expected_status = if cancel_on_type {
                    "aborted"
                } else {
                    "completed"
                };
                assert_eq!(status, expected_status, "{mode} run ended with {error:?}");
                break;
            }
            _ => {}
        }
    }
    task.await.unwrap();

    let expected = [
        "computer_windows",
        "computer_observe",
        "computer_inspect",
        "computer_click",
        "computer_type",
        "computer_inspect",
        "computer_observe",
    ];
    let executed_names: Vec<&str> = executed.iter().map(String::as_str).collect();
    if refresh_at.is_some() {
        let pending = scenario == Scenario::RefreshPendingClick;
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
        assert!(handle.pending_tool_approval.lock().unwrap().is_none());
        let token = ready_click["window"].as_str().unwrap();
        assert!(super::get_entry(token).unwrap().focus_hint.is_none());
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
            &expected[..],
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
            check_confirm_approvals(&approvals, &expected);
        }
        verify_requests(&server.requests.lock().unwrap(), profile, &ready_click)
            .unwrap_or_else(|e| panic!("{mode}/{profile:?}: {e}"));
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
    let _ = std::fs::remove_dir_all(base);
}

#[tokio::test]
#[ignore = "requires an interactive Windows desktop for real window capture and background input"]
async fn computer_use_full_and_confirm_round_trip_on_fixture() {
    let fixture = Fixture::spawn();
    for scenario in [Scenario::RefreshPendingClick, Scenario::RefreshBeforeClick] {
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
