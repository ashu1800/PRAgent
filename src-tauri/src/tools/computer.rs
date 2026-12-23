use async_trait::async_trait;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::tools::{AgentTool, ToolContext, ToolExecutionOutput, COMPUTER_TOOL_NAMES};

mod native;

#[cfg(test)]
pub(crate) use native::continuous::FixtureWindow;
pub use native::continuous::WindowObserver;

/// All desktop tools share one queue so actions and screenshots from different runs cannot interleave.
static DESKTOP_ACTION_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(all(test, windows))]
pub(crate) fn desktop_action_lock_is_free_for_test() -> bool {
    DESKTOP_ACTION_LOCK.try_lock().is_ok()
}

pub struct ComputerTool {
    settings_path: Option<std::path::PathBuf>,
    name: &'static str,
}

pub(crate) fn tools_for(
    allowed: impl Fn(&str) -> bool,
    settings: &std::path::Path,
) -> Vec<Box<dyn AgentTool>> {
    COMPUTER_TOOL_NAMES
        .iter()
        .copied()
        .filter(|name| allowed(name))
        .map(|name| {
            Box::new(ComputerTool {
                name,
                settings_path: crate::tools::computer_requires_screenshot(name)
                    .then(|| settings.to_owned()),
            }) as Box<dyn AgentTool>
        })
        .collect()
}

pub(crate) fn window_label_for_approval(tool_name: &str, args: &Value) -> Option<String> {
    if !crate::tools::is_computer_tool_name(tool_name) || tool_name == "computer_windows" {
        return None;
    }
    let window = args.get("window").and_then(Value::as_str)?;
    if window.trim().is_empty() {
        None
    } else {
        native::window_label(window)
    }
}

pub(crate) fn frame_is_current(
    window: &str,
    expected: &str,
    intent: Option<uuid::Uuid>,
    size: [u32; 2],
) -> bool {
    native::frame_is_current(window, expected, intent, size)
}

pub(crate) fn forget_observation(intent: uuid::Uuid) {
    native::forget_observation(intent);
}

pub(crate) fn forget_intent(intent: uuid::Uuid) {
    native::forget_intent(intent);
}

/// 规划轮只发布一次同窗观察，后台采样不占用输入队列，发布时才与动作串行。
pub(crate) async fn planning_frame(
    observer: std::sync::Arc<WindowObserver>,
    intent: uuid::Uuid,
    cancel: CancellationToken,
    has_image: bool,
) -> AppResult<Option<ToolExecutionOutput>> {
    let guard = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(AppError::Aborted),
        guard = DESKTOP_ACTION_LOCK.lock() => guard,
    };
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        observer.planning_frame(intent, &cancel, has_image)
    })
    .await
    .map_err(|e| AppError::Tool(format!("无法读取当前窗口画面：{e}")))?
    .map_err(AppError::Tool)
}

/// 只在核对期间占用桌面队列，不跨越用户等待时间。
pub(crate) async fn validate_approval_frame(
    args: &Value,
    expected: &str,
    intent: Option<uuid::Uuid>,
) -> Result<(), String> {
    let args = args.clone();
    let expected = expected.to_owned();
    let serial = DESKTOP_ACTION_LOCK.lock().await;
    tokio::task::spawn_blocking(move || {
        let _serial = serial;
        native::validate_approval_frame(&args, &expected, intent)
    })
    .await
    .map_err(|e| format!("无法核对审批截图：{e}"))?
}

fn definition_for(name: &'static str) -> ToolDefinition {
    let window =
        || json!({ "type": "string", "description": "Opaque token from `computer_windows`." });
    let (description, parameters) = match name {
        "computer_windows" => (
            "List visible Windows desktop windows. Returns opaque `window` tokens with process and title, bound to the window's process identity. The result may be saved to the session and sent to the active model.",
            json!({ "type": "object", "additionalProperties": false, "properties": {} }),
        ),
        "computer_observe" => (
            "Capture one selected window as an image (requires a vision-capable model). Coordinates match the returned screenshot. `frameSettled` is true when consecutive captured frames match or no new Windows.Graphics.Capture frame arrives for 150 ms; if changing frames continue through the 250 ms sample, the latest snapshot is returned with false. This is a visual hint, not proof that the app is ready. The result may be saved to the session and sent to the active model.",
            json!({
                "type": "object", "additionalProperties": false,
                "properties": { "window": window() },
                "required": ["window"]
            }),
        ),
        "computer_inspect" => (
            "Read the selected window's UI Automation tree and read-only controls. Each index/path applies only to this reading, never as an action target. Password values are omitted. The result may be saved to the session and sent to the active model.",
            json!({
                "type": "object", "additionalProperties": false,
                "properties": { "window": window() },
                "required": ["window"]
            }),
        ),
        "computer_click" => (
            "Click (x, y) in the selected window using pixels from the latest screenshot; does not move the global pointer.",
            json!({
                "type": "object", "additionalProperties": false,
                "properties": {
                    "window": window(),
                    "x": { "type": "integer", "minimum": 0 },
                    "y": { "type": "integer", "minimum": 0 }
                },
                "required": ["window", "x", "y"]
            }),
        ),
        "computer_type" => (
            "Type plain text into the selected window. No control characters. Use computer_key for Enter or Tab. Verify the result with computer_inspect or computer_observe.",
            json!({
                "type": "object", "additionalProperties": false,
                "properties": {
                    "window": window(),
                    "text": { "type": "string", "minLength": 1, "maxLength": 2000 }
                },
                "required": ["window", "text"]
            }),
        ),
        "computer_key" => (
            "Post one key to the selected window. Verify the result: some apps ignore background keys. If ignored, inspect and click the corresponding on-screen button. ctrl+a and ctrl+z are semantic edit shortcuts only for a focused, non-password native Edit or RichEdit field; they do not use global modifiers or the clipboard.",
            json!({
                "type": "object", "additionalProperties": false,
                "properties": {
                    "window": window(),
                    "key": {
                        "type": "string",
                        "enum": crate::tools::COMPUTER_KEYS
                    }
                },
                "required": ["window", "key"]
            }),
        ),
        "computer_scroll" => (
            "Scroll at (x, y) in the latest computer_observe screenshot. Use 1 to 20 wheel notches, positive up or negative down.",
            json!({
                "type": "object", "additionalProperties": false,
                "properties": {
                    "window": window(),
                    "x": { "type": "integer", "minimum": 0 },
                    "y": { "type": "integer", "minimum": 0 },
                    "delta": { "type": "integer", "minimum": -20, "maximum": 20 }
                },
                "required": ["window", "x", "y", "delta"]
            }),
        ),
        "computer_drag" => (
            "Drag within one control in the selected window from (x, y) to (toX, toY) using pixels from the latest computer_observe screenshot. Does not move the global pointer; cross-control, cross-window and file drags are not supported.",
            json!({
                "type": "object", "additionalProperties": false,
                "properties": {
                    "window": window(),
                    "x": { "type": "integer", "minimum": 0 },
                    "y": { "type": "integer", "minimum": 0 },
                    "toX": { "type": "integer", "minimum": 0 },
                    "toY": { "type": "integer", "minimum": 0 }
                },
                "required": ["window", "x", "y", "toX", "toY"]
            }),
        ),
        _ => unreachable!("unknown computer tool name"),
    };
    ToolDefinition {
        name: name.to_string(),
        description: description.to_string(),
        parameters,
    }
}

fn check_screenshot_permission(path: Option<&std::path::Path>) -> Result<(), String> {
    if let Some(path) = path {
        if !crate::config::settings::load_settings(path)
            .is_ok_and(|s| s.allows_computer_screenshots())
        {
            return Err("Window screenshot permission is no longer available.".into());
        }
    }
    Ok(())
}

#[async_trait]
impl AgentTool for ComputerTool {
    fn definition(&self) -> ToolDefinition {
        definition_for(self.name)
    }

    async fn execute(
        &self,
        args: Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }
        #[cfg(test)]
        if self.name != "computer_windows" {
            if let Some(fixture) = &ctx.computer_fixture {
                let window = args["window"].as_str().unwrap_or_default();
                if let Err(error) = fixture.validate_window(window) {
                    return Ok(ToolExecutionOutput::error(error));
                }
            }
        }
        if args.get("observationId").is_some() {
            return Ok(ToolExecutionOutput::error(
                "computer tools do not accept observationId; the host binds computer_click, computer_drag and computer_scroll to the latest computer_observe screenshot. Remove observationId and call computer_observe again if the screenshot is stale.",
            ));
        }
        if crate::tools::computer_requires_screenshot(self.name) && !ctx.supports_image {
            return Ok(ToolExecutionOutput::error(
                "computer_observe, computer_click, computer_drag and computer_scroll require a vision-capable model. Use `computer_inspect` to read the window's control tree, or switch to a vision-capable model.",
            ));
        }

        let serial = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(AppError::Aborted),
            guard = DESKTOP_ACTION_LOCK.lock() => guard,
        };
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }

        let name = self.name;
        let task_cancel = ctx.computer_observer.as_ref().map_or_else(
            || cancel.clone(),
            |observer| observer.cancel_token().clone(),
        );
        let submitted = ctx.computer_submitted.clone();
        let intent = ctx.computer_intent;
        let expected_observation = ctx.computer_observation_id.clone();
        let settings_path = self.settings_path.clone();
        #[cfg(test)]
        let fixture = ctx.computer_fixture.clone();
        let observer = ctx.computer_observer.clone();
        let auto_inspect = ctx.computer_auto_inspect;
        let joined = tokio::task::spawn_blocking(move || -> Result<_, String> {
            // Keep the guard inside the blocking task so dropping this future cannot let
            // another desktop call overlap a native action that is still running.
            let _serial = serial;
            // 等待审批或桌面队列期间可能撤权；复查画面后在提交点再核对。
            check_screenshot_permission(settings_path.as_deref())?;
            #[cfg(test)]
            if let ("computer_windows", Some(fixture)) = (name, fixture) {
                return fixture.list_windows();
            }
            if name == "computer_observe" {
                if let Some(observer) = &observer {
                    let mut output = observer.observe(
                        args["window"].as_str().unwrap_or_default(),
                        intent.ok_or("Missing desktop intent")?,
                        &task_cancel,
                    )?;
                    if let Some(label) = window_label_for_approval(name, &args) {
                        output.details.get_or_insert_with(|| json!({}))["windowLabel"] =
                            json!(label);
                    }
                    return Ok(output);
                }
            }
            let input = matches!(
                name,
                "computer_click"
                    | "computer_type"
                    | "computer_key"
                    | "computer_scroll"
                    | "computer_drag"
            );
            let submitted_for_observer = submitted.clone();
            let mut dispatch = native::InputDispatch::new(task_cancel.clone(), submitted, intent);
            if let Some(observer) = observer.as_ref().filter(|_| input) {
                dispatch.bind_observer(observer.clone());
            }
            if matches!(name, "computer_click" | "computer_scroll" | "computer_drag") {
                let expected = expected_observation.as_deref().ok_or(native::STALE_FRAME)?;
                dispatch.bind_landing(&args, expected, settings_path)?;
            }
            let result = native::dispatch(name, &args, &dispatch);
            if input
                && submitted_for_observer
                    .is_some_and(|submitted| submitted.load(std::sync::atomic::Ordering::Acquire))
            {
                if let Some(observer) = &observer {
                    observer.note_input();
                }
            }
            let mut output = result?;
            if auto_inspect && input && !output.is_error {
                if let (Some(observer), Some(intent)) = (&observer, intent) {
                    let window = args["window"].as_str().unwrap_or_default();
                    if let Ok(read) = observer.inspect(window, intent, &task_cancel) {
                        if let Some(data) = read.content.iter().find_map(|part| match part {
                            crate::llm::ToolResultContentPart::Text { text } => {
                                serde_json::from_str::<Value>(text).ok()
                            }
                            _ => None,
                        }) {
                            output.details.get_or_insert_with(|| json!({}))["desktopRead"] = json!({
                                "source": "host", "toolName": "computer_inspect", "data": data,
                            });
                        }
                    }
                }
            }
            if let Some(label) = window_label_for_approval(name, &args) {
                output.details.get_or_insert_with(|| json!({}))["windowLabel"] = json!(label);
            }
            Ok(output)
        })
        .await;
        match joined {
            Ok(Ok(output)) => Ok(output),
            Ok(Err(message)) => {
                if cancel.is_cancelled() {
                    Err(AppError::Aborted)
                } else {
                    Ok(ToolExecutionOutput::error(message))
                }
            }
            Err(join_error) => {
                if cancel.is_cancelled() {
                    Err(AppError::Aborted)
                } else {
                    Err(AppError::Tool(format!(
                        "Desktop tool task failed: {join_error}"
                    )))
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_ctx(supports_image: bool) -> ToolContext {
        ToolContext {
            supports_image,
            ..Default::default()
        }
    }

    #[test]
    fn definitions_cover_every_desktop_tool_with_closed_schemas() {
        let defs: Vec<ToolDefinition> = tools_for(|_| true, std::path::Path::new("."))
            .iter()
            .map(|tool| tool.definition())
            .collect();
        assert_eq!(defs.len(), COMPUTER_TOOL_NAMES.len());
        for def in defs {
            assert_eq!(def.parameters["type"], "object");
            assert_eq!(def.parameters["additionalProperties"], false);
            if def.name != "computer_windows" {
                assert_eq!(def.parameters["required"][0], "window");
            }
        }
    }

    #[test]
    fn invalid_window_has_no_trusted_approval_label() {
        assert!(window_label_for_approval("read", &json!({ "window": "x" })).is_none());
        assert!(window_label_for_approval("computer_observe", &json!({})).is_none());
        assert!(window_label_for_approval("computer_observe", &json!({ "window": "" })).is_none());
    }

    fn action_args(name: &str, observation_id: Option<&str>) -> Value {
        let mut args = match name {
            "computer_drag" => json!({
                "window": "missing-token", "x": 0, "y": 0, "toX": 10, "toY": 10
            }),
            "computer_scroll" => json!({
                "window": "missing-token", "x": 0, "y": 0, "delta": 1
            }),
            _ => json!({ "window": "missing-token", "x": 0, "y": 0 }),
        };
        if let Some(id) = observation_id {
            args["observationId"] = json!(id);
        }
        args
    }

    #[tokio::test]
    async fn coordinates_cannot_use_a_model_supplied_observation() {
        for name in ["computer_click", "computer_scroll", "computer_drag"] {
            let output = ComputerTool {
                name,
                settings_path: None,
            }
            .execute(
                action_args(name, Some("fake")),
                &test_ctx(true),
                CancellationToken::new(),
            )
            .await
            .unwrap();
            assert!(output.is_error);
            assert!(matches!(
                output.content.first(),
                Some(crate::llm::ToolResultContentPart::Text { text }) if text.contains("computer_observe again")
            ));
        }
    }

    #[tokio::test]
    async fn model_supplied_observation_id_is_refused_even_with_host_frame() {
        for name in ["computer_click", "computer_scroll", "computer_drag"] {
            let output = ComputerTool {
                name,
                settings_path: None,
            }
            .execute(
                action_args(name, Some("host-current")),
                &ToolContext {
                    computer_observation_id: Some("host-current".into()),
                    ..test_ctx(true)
                },
                CancellationToken::new(),
            )
            .await
            .unwrap();
            assert!(output.is_error);
            assert!(matches!(
                output.content.first(),
                Some(crate::llm::ToolResultContentPart::Text { text }) if text.contains("observationId")
            ));
        }
    }

    #[tokio::test]
    async fn screenshot_revoked_while_queued_never_reaches_capture() {
        let path = std::env::temp_dir().join(format!("pragent-{}.json", uuid::Uuid::new_v4()));
        let tools = tools_for(|name| name == "computer_observe", &path);
        let busy = DESKTOP_ACTION_LOCK.lock().await;
        let ctx = test_ctx(true);
        let mut pending =
            tools[0].execute(json!({"window":"fixture"}), &ctx, CancellationToken::new());
        tokio::select! {
            biased;
            _ = &mut pending => panic!("desktop lock bypassed"),
            _ = tokio::task::yield_now() => {}
        }
        std::fs::write(&path, r#"{"computerUse":{"screenshots":"never"}}"#).unwrap();
        drop(busy);
        let out = pending.await.unwrap();
        std::fs::remove_file(path).unwrap();
        assert!(out.is_error);
        assert!(
            matches!(out.content.first(), Some(crate::llm::ToolResultContentPart::Text { text }) if text.contains("permission"))
        );
    }

    #[tokio::test]
    async fn correction_cancels_queued_input_before_desktop_dispatch() {
        let _busy = DESKTOP_ACTION_LOCK.lock().await;
        let run = CancellationToken::new();
        let intent = run.child_token();
        let ctx = ToolContext {
            computer_submitted: Some(Default::default()),
            ..test_ctx(true)
        };
        let tool = ComputerTool {
            settings_path: None,
            name: "computer_key",
        };
        let mut pending = tool.execute(
            json!({"window":"fixture", "key":"enter"}),
            &ctx,
            intent.clone(),
        );
        tokio::select! {
            biased;
            _ = &mut pending => panic!("desktop lock bypassed"),
            _ = tokio::task::yield_now() => {}
        }
        intent.cancel();
        assert!(matches!(pending.await, Err(AppError::Aborted)));
        assert!(!run.is_cancelled());
        assert!(!ctx
            .computer_submitted
            .unwrap()
            .load(std::sync::atomic::Ordering::Acquire));
    }

    #[tokio::test]
    async fn drag_requires_host_bound_screenshot_before_dispatch() {
        let output = ComputerTool {
            settings_path: None,
            name: "computer_drag",
        }
        .execute(
            action_args("computer_drag", None),
            &test_ctx(true),
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert!(output.is_error);
        assert!(matches!(
            output.content.first(),
            Some(crate::llm::ToolResultContentPart::Text { text })
                if text.contains("Missing or changed screenshot")
                    && text.contains("dragging")
        ));
    }

    #[test]
    fn drag_and_combo_key_schemas_are_closed_and_complete() {
        let drag = definition_for("computer_drag");
        assert_eq!(drag.parameters["additionalProperties"], false);
        assert_eq!(
            drag.parameters["required"],
            json!(["window", "x", "y", "toX", "toY"])
        );
        for field in ["x", "y", "toX", "toY"] {
            assert_eq!(drag.parameters["properties"][field]["type"], "integer");
            assert_eq!(drag.parameters["properties"][field]["minimum"], 0);
        }
        let key = definition_for("computer_key");
        assert_eq!(key.parameters["properties"]["key"]["enum"][9], "ctrl+a");
        assert_eq!(key.parameters["properties"]["key"]["enum"][10], "ctrl+z");
    }

    #[tokio::test]
    async fn text_only_models_are_rejected_before_capturing() {
        for (name, args) in [
            ("computer_observe", json!({ "window": "missing-token" })),
            (
                "computer_click",
                json!({ "window": "missing-token", "x": 0, "y": 0 }),
            ),
            (
                "computer_scroll",
                json!({ "window": "missing-token", "x": 0, "y": 0, "delta": 1 }),
            ),
            (
                "computer_drag",
                json!({ "window": "missing-token", "x": 0, "y": 0, "toX": 10, "toY": 10 }),
            ),
        ] {
            let out = ComputerTool {
                name,
                settings_path: None,
            }
            .execute(
                args,
                &ToolContext {
                    computer_observation_id: Some("host-current".into()),
                    ..test_ctx(false)
                },
                CancellationToken::new(),
            )
            .await
            .unwrap();
            assert!(out.is_error, "{name} must be rejected for text-only models");
            assert!(matches!(
                out.content.first(),
                Some(crate::llm::ToolResultContentPart::Text { text })
                    if text.contains("vision-capable") && text.contains("computer_inspect")
            ));
        }
    }
}
