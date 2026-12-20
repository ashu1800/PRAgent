use async_trait::async_trait;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::tools::{AgentTool, ToolContext, ToolExecutionOutput, COMPUTER_TOOL_NAMES};

mod native;

/// All desktop tools share one queue so actions and screenshots from different runs cannot interleave.
static DESKTOP_ACTION_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub struct ComputerTool {
    name: &'static str,
}

pub(crate) fn tools_for(allowed: impl Fn(&str) -> bool) -> Vec<Box<dyn AgentTool>> {
    COMPUTER_TOOL_NAMES
        .iter()
        .copied()
        .filter(|name| allowed(name))
        .map(|name| Box::new(ComputerTool { name }) as Box<dyn AgentTool>)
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

pub(crate) fn observation_for_action(tool_name: &str, args: &Value) -> Option<String> {
    if !matches!(
        tool_name,
        "computer_click" | "computer_scroll" | "computer_drag"
    ) {
        return None;
    }
    native::observation_id(args.get("window")?.as_str()?)
}

/// 只在核对期间占用桌面队列，不跨越用户等待时间。
pub(crate) async fn validate_approval_frame(args: &Value, expected: &str) -> Result<(), String> {
    let token = args["window"].as_str().ok_or("缺少窗口令牌")?.to_owned();
    let expected = expected.to_owned();
    let serial = DESKTOP_ACTION_LOCK.lock().await;
    tokio::task::spawn_blocking(move || {
        let _serial = serial;
        native::validate_approval_frame(&token, &expected)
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
        if args.get("observationId").is_some() {
            return Ok(ToolExecutionOutput::error(
                "computer tools do not accept observationId; the host binds computer_click, computer_drag and computer_scroll to the latest computer_observe screenshot. Remove observationId and call computer_observe again if the screenshot is stale.",
            ));
        }
        if matches!(
            self.name,
            "computer_observe" | "computer_click" | "computer_scroll" | "computer_drag"
        ) && !ctx.supports_image
        {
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
        let task_cancel = cancel.clone();
        let expected_observation = ctx.computer_observation_id.clone();
        let joined = tokio::task::spawn_blocking(move || -> Result<_, String> {
            // Keep the guard inside the blocking task so dropping this future cannot let
            // another desktop call overlap a native action that is still running.
            let _serial = serial;
            // 必须在桌面队列内核对，避免等待审批或排队时另一个会话替换了截图。
            if matches!(name, "computer_click" | "computer_scroll" | "computer_drag")
                && (expected_observation.is_none()
                    || expected_observation != observation_for_action(name, &args))
            {
                return Err("Missing or changed screenshot; call computer_observe again before clicking, dragging or scrolling".into());
            }
            let mut output = native::execute(name, &args, &task_cancel)?;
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
        let defs: Vec<ToolDefinition> = tools_for(|_| true)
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
            let output = ComputerTool { name }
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
            let output = ComputerTool { name }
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
    async fn drag_requires_host_bound_screenshot_before_dispatch() {
        let output = ComputerTool {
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
            let out = ComputerTool { name }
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
