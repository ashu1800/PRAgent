//! `/computer` 的确定性快捷指令：只接受明确、单一、无附件和无纠正的安全文法。
//! 命中后不请求模型；每一步都走原工具的审批、事件与日志链，目标歧义或失败立即本地停止。

use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use serde_json::{json, Value};

use super::{AgentStreamEvent, EventSink};
use crate::agent::state::ActiveRunHandle;
use crate::config::models::ResolvedModel;
use crate::error::{AppError, AppResult};
use crate::llm::{AgentMessage, AssistantContentPart, StopReason, ToolResultContentPart};
use crate::session::manager::SessionManager;
use crate::session::schema::SessionPayload;
use crate::tools::{AgentTool, ToolContext, ToolExecutionOutput};

/// 快捷指令解析结果。
#[derive(Debug, PartialEq, Eq)]
pub(super) enum InstantCommand {
    Action(InstantAction),
    /// 语法命中但按键不在安全允许范围内。
    UnsupportedKey {
        key: String,
    },
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum InstantAction {
    ListWindows,
    Inspect { title: String },
    PressKey { title: String, key: &'static str },
}

/// 当前回合里桌面工具可用性的原始输入；由 runner 的桌面路径构造。
pub(super) struct InstantContext<'a> {
    pub locale: Option<&'a str>,
    pub model: &'a ResolvedModel,
    pub tools_impl: &'a Arc<Vec<Box<dyn AgentTool>>>,
    pub tool_selection: Option<&'a [String]>,
    pub desktop_enabled: bool,
    pub read_only: bool,
    pub workspace_read_only: bool,
    pub plan_mode: bool,
    pub perm_mode: &'a str,
    pub non_interactive: bool,
    pub cwd: &'a Path,
    pub shell_path_override: Option<&'a str>,
    pub handle: &'a ActiveRunHandle,
    pub cancel: &'a tokio_util::sync::CancellationToken,
    pub channel: &'a EventSink,
    pub session_arc: &'a Arc<tokio::sync::Mutex<SessionManager>>,
}

enum StepOutcome {
    Done(ToolExecutionOutput),
    Aborted,
}

#[derive(Debug, PartialEq, Eq)]
enum WindowLookup {
    NotFound,
    Ambiguous(usize),
    Truncated,
    Unreadable,
}

/// 只匹配明确的文法，不猜测普通自然语言任务。
pub(super) fn parse(command: &str) -> Option<InstantCommand> {
    let command = command.trim();
    if command == "列出窗口" || command.eq_ignore_ascii_case("list windows") {
        return Some(InstantCommand::Action(InstantAction::ListWindows));
    }
    if let Some(rest) = command.strip_prefix("查看「") {
        if let Some(title) = rest.strip_suffix("」的控件") {
            return Some(InstantCommand::Action(InstantAction::Inspect {
                title: title.to_string(),
            }));
        }
    }
    if let Some(rest) = strip_prefix_ascii_ci(command, "inspect \"") {
        if let Some(title) = rest.strip_suffix('"') {
            return Some(InstantCommand::Action(InstantAction::Inspect {
                title: title.to_string(),
            }));
        }
    }
    if let Some(rest) = command.strip_prefix("在「") {
        if let Some((title, key)) = rest.split_once("」按 ") {
            return Some(match allowed_key(key) {
                Some(key) => InstantCommand::Action(InstantAction::PressKey {
                    title: title.to_string(),
                    key,
                }),
                None => InstantCommand::UnsupportedKey {
                    key: key.to_string(),
                },
            });
        }
    }
    if let Some(rest) = strip_prefix_ascii_ci(command, "press ") {
        if let Some((key, title_quoted)) = rest.split_once(" in \"") {
            if let Some(title) = title_quoted.strip_suffix('"') {
                return Some(match allowed_key(key) {
                    Some(key) => InstantCommand::Action(InstantAction::PressKey {
                        title: title.to_string(),
                        key,
                    }),
                    None => InstantCommand::UnsupportedKey {
                        key: key.to_string(),
                    },
                });
            }
        }
    }
    None
}

fn strip_prefix_ascii_ci<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let head = text.get(..prefix.len())?;
    if !head.eq_ignore_ascii_case(prefix) {
        return None;
    }
    text.get(prefix.len()..)
}

/// 与 runner 的 computer_allowed 保持同一工具范围语义，不跨 await 捕获闭包。
fn tool_allowed(ctx: &InstantContext<'_>, name: &str) -> bool {
    ctx.desktop_enabled
        && ctx
            .tool_selection
            .is_none_or(|names| names.iter().any(|n| n.trim().eq_ignore_ascii_case(name)))
}

fn allowed_key(raw: &str) -> Option<&'static str> {
    if raw.eq_ignore_ascii_case("ctrl+a") {
        Some("ctrl+a")
    } else if raw.eq_ignore_ascii_case("ctrl+z") {
        Some("ctrl+z")
    } else {
        None
    }
}

/// 在窗口列表 JSON 中按原始完整标题精确匹配，只有唯一且列表未截断时才返回令牌。
fn resolve_window_token(list_text: &str, title: &str) -> Result<String, WindowLookup> {
    let value: Value = serde_json::from_str(list_text).map_err(|_| WindowLookup::Unreadable)?;
    let truncated = value.get("truncated").and_then(Value::as_bool) == Some(true)
        || value
            .get("omittedWindows")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            > 0;
    if truncated {
        return Err(WindowLookup::Truncated);
    }
    let windows = value
        .get("windows")
        .and_then(Value::as_array)
        .ok_or(WindowLookup::Unreadable)?;
    if title.is_empty() {
        return Err(WindowLookup::NotFound);
    }
    let mut tokens: Vec<String> = Vec::new();
    for window in windows {
        if window.get("title").and_then(Value::as_str) != Some(title) {
            continue;
        }
        if let Some(token) = window
            .get("window")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())
        {
            tokens.push(token.to_string());
        }
    }
    match tokens.len() {
        0 => Err(WindowLookup::NotFound),
        1 => Ok(tokens.remove(0)),
        count => Err(WindowLookup::Ambiguous(count)),
    }
}

fn localized(locale: Option<&str>, zh: String, en: String) -> String {
    if locale.is_some_and(|value| value.to_ascii_lowercase().starts_with("zh")) {
        zh
    } else {
        en
    }
}

fn output_text(output: &ToolExecutionOutput) -> String {
    output
        .content
        .iter()
        .filter_map(|part| match part {
            ToolResultContentPart::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn stop_unavailable(locale: Option<&str>) -> String {
    localized(
        locale,
        "桌面快捷操作当前不可用（只读、计划模式或非交互会话），本次未执行任何操作。".to_string(),
        "Desktop shortcuts are unavailable in this read-only, plan-mode or non-interactive run; nothing was executed.".to_string(),
    )
}

fn stop_scope(locale: Option<&str>, tool: &str) -> String {
    localized(
        locale,
        format!("当前工具范围不允许 `{tool}`，本次未执行任何操作。"),
        format!(
            "Tool `{tool}` is not enabled by the current tool selection; nothing was executed."
        ),
    )
}

fn stop_unsupported_key(locale: Option<&str>, key: &str) -> String {
    localized(
        locale,
        format!("仅支持 Ctrl+A 或 Ctrl+Z（当前：{key}），本次未执行任何操作。"),
        format!("Only Ctrl+A and Ctrl+Z are supported (requested: {key}); nothing was executed."),
    )
}

fn stop_not_found(locale: Option<&str>, title: &str) -> String {
    localized(
        locale,
        format!("未找到标题完全一致的窗口「{title}」，本次未执行任何操作。"),
        format!("No window has the exact title \"{title}\"; nothing was executed."),
    )
}

fn stop_ambiguous(locale: Option<&str>, title: &str, count: usize) -> String {
    localized(
        locale,
        format!("有 {count} 个窗口标题完全一致，无法确定「{title}」；本次未执行任何操作。"),
        format!(
            "Multiple ({count}) windows share the exact title \"{title}\", so the target is ambiguous; nothing was executed."
        ),
    )
}

fn stop_truncated(locale: Option<&str>, title: &str) -> String {
    localized(
        locale,
        format!("窗口列表已截断，无法确认「{title}」是否唯一；本次未执行任何操作。"),
        format!(
            "The window list was truncated, so the uniqueness of \"{title}\" could not be confirmed; nothing was executed."
        ),
    )
}

fn stop_unreadable(locale: Option<&str>, detail: Option<&str>) -> String {
    let mut text = localized(
        locale,
        "无法读取当前窗口列表，本次未执行任何操作。".to_string(),
        "Could not read the current window list; nothing was executed.".to_string(),
    );
    if let Some(detail) = detail.map(str::trim).filter(|detail| !detail.is_empty()) {
        text.push(' ');
        text.push_str(detail);
    }
    text
}

fn failure_receipt(locale: Option<&str>, output: &ToolExecutionOutput) -> String {
    let detail = output_text(output);
    let detail = detail.trim();
    let denied = output
        .details
        .as_ref()
        .and_then(|details| details.get("status"))
        .and_then(Value::as_str)
        == Some("denied");
    localized(
        locale,
        format!(
            "{}{detail}",
            if denied {
                "操作已被拒绝，未执行："
            } else {
                "操作未完成："
            }
        ),
        format!(
            "{}{detail}",
            if denied {
                "Action was denied and not executed: "
            } else {
                "Action did not complete: "
            }
        ),
    )
}

/// 助手回执只写受控摘要，不回显窗口标题，详情留在工具结果行。
fn action_receipt(
    locale: Option<&str>,
    action: &InstantAction,
    output: &ToolExecutionOutput,
) -> String {
    if output.is_error {
        return failure_receipt(locale, output);
    }
    match action {
        InstantAction::ListWindows => {
            let parsed = serde_json::from_str::<Value>(&output_text(output)).ok();
            let count = parsed
                .as_ref()
                .and_then(|value| value.get("windows"))
                .and_then(Value::as_array)
                .map(Vec::len);
            let truncated = parsed.as_ref().is_some_and(|value| {
                value.get("truncated").and_then(Value::as_bool) == Some(true)
                    || value
                        .get("omittedWindows")
                        .and_then(Value::as_u64)
                        .unwrap_or(0)
                        > 0
            });
            let suffix = if truncated {
                localized(
                    locale,
                    "（窗口列表已截断。）".to_string(),
                    " (The window list was truncated.)".to_string(),
                )
            } else {
                String::new()
            };
            match count {
                Some(0) => localized(
                    locale,
                    "当前没有可见窗口。".to_string(),
                    "No visible windows are available.".to_string(),
                ),
                Some(count) => localized(
                    locale,
                    format!("已列出 {count} 个窗口，详情见上方工具结果。{suffix}"),
                    format!(
                        "Listed {count} windows; see the tool result above for details.{suffix}"
                    ),
                ),
                None => localized(
                    locale,
                    "已列出窗口，详情见上方工具结果。".to_string(),
                    "Listed desktop windows; see the tool result above for details.".to_string(),
                ),
            }
        }
        InstantAction::Inspect { .. } => localized(
            locale,
            "已读取该窗口的控件，详情见上方工具结果。".to_string(),
            "Read the window controls; see the tool result above for details.".to_string(),
        ),
        InstantAction::PressKey { key, .. } => {
            let label = if *key == "ctrl+a" { "Ctrl+A" } else { "Ctrl+Z" };
            localized(
                locale,
                format!("已发送 {label}，详情见上方工具结果。"),
                format!("Sent {label}; see the tool result above for details."),
            )
        }
    }
}

async fn stop_now(ctx: &InstantContext<'_>, text: String) -> AppResult<Option<bool>> {
    emit_local_assistant(
        ctx,
        vec![AssistantContentPart::Text { text }],
        StopReason::Stop,
        None,
    )
    .await?;
    Ok(Some(false))
}

/// 持久化合成的本地助手消息并发出与原事件链一致的事件；不写 usage，也不声称来自模型。
async fn emit_local_assistant(
    ctx: &InstantContext<'_>,
    content: Vec<AssistantContentPart>,
    stop_reason: StopReason,
    preview: Option<(&str, &str, &Value)>,
) -> AppResult<()> {
    let mut mgr = ctx.session_arc.lock().await;
    if ctx.cancel.is_cancelled() && preview.is_none() {
        return Ok(());
    }
    let entry_id = crate::session::manager::short_id();
    ctx.channel.send(AgentStreamEvent::MessageStart {
        entry_id,
        role: "assistant".to_string(),
    });
    match preview {
        Some((tool_call_id, tool_name, arguments)) => {
            ctx.channel.send(AgentStreamEvent::ToolCallStart {
                content_index: 0,
                tool_call_id: tool_call_id.to_string(),
                tool_name: tool_name.to_string(),
            });
            ctx.channel.send(AgentStreamEvent::ToolCallReady {
                tool_call_id: tool_call_id.to_string(),
                tool_name: tool_name.to_string(),
                arguments: arguments.clone(),
            });
        }
        None => {
            if let Some(AssistantContentPart::Text { text }) = content.first() {
                ctx.channel.send(AgentStreamEvent::TextDelta {
                    content_index: 0,
                    delta: text.clone(),
                });
            }
        }
    }
    let message = AgentMessage::Assistant {
        content,
        api: ctx.model.api,
        provider: String::new(),
        model: String::new(),
        usage: None,
        stop_reason: Some(stop_reason.clone()),
        error_message: None,
        timestamp: chrono::Utc::now().timestamp_millis(),
    };
    let saved = mgr.append_payload(SessionPayload::Message { message })?;
    ctx.channel.send(AgentStreamEvent::MessageEnd {
        entry_id: saved.id,
        context_tokens: None,
        usage: None,
        stop_reason,
        api: ctx.model.api,
        provider: String::new(),
        model_id: String::new(),
    });
    Ok(())
}

/// 统一执行一步桌面工具：合成调用消息、审批、取消、执行、结果日志与事件都走原链。
async fn execute_step(
    ctx: &InstantContext<'_>,
    tool_ctx: &ToolContext,
    progress: &mut super::Progress,
    tool_name: &str,
    args: Value,
) -> AppResult<StepOutcome> {
    if ctx.cancel.is_cancelled() {
        return Ok(StepOutcome::Aborted);
    }
    // 快捷按键与纠正后的规划共享本任务的提交记录。
    let action = (tool_name == "computer_key").then(|| progress.plan(tool_name, &args));
    let tool_call_id = uuid::Uuid::new_v4().to_string();
    let call = (tool_call_id.clone(), tool_name.to_string(), args.clone());
    emit_local_assistant(
        ctx,
        vec![AssistantContentPart::ToolCall {
            id: tool_call_id.clone(),
            name: tool_name.to_string(),
            arguments: args.clone(),
        }],
        StopReason::ToolUse,
        Some((tool_call_id.as_str(), tool_name, &args)),
    )
    .await?;
    ctx.channel.send(AgentStreamEvent::ToolExecStart {
        tool_call_id: tool_call_id.clone(),
        tool_name: tool_name.to_string(),
    });
    let started = Instant::now();
    // 与原工具链相同：非 full 权限需要对桌面工具审批；读取类也走同一审批规则。
    let requires_approval = ctx.perm_mode != "full";
    let approval = if requires_approval {
        super::check_tool_approval(
            &call,
            tool_ctx,
            ctx.handle,
            ctx.cancel,
            ctx.channel,
            ctx.non_interactive,
            super::ApprovalScope::Tool(None),
        )
        .await
    } else {
        Ok(None)
    };
    let exec_res = match approval {
        Err(error) => Err(error),
        Ok(Some(output)) => Ok(output),
        Ok(None) => {
            if ctx.cancel.is_cancelled() {
                Err(AppError::Aborted)
            } else if action
                .as_ref()
                .is_some_and(|a| !progress.begin_send(&a.action_id))
            {
                Ok(super::desktop_skipped_output(
                    "Desktop action no longer pending.".into(),
                ))
            } else {
                super::run_builtin_tool_from_list(
                    ctx.tools_impl.as_slice(),
                    tool_name,
                    args,
                    tool_ctx,
                    ctx.cancel.clone(),
                )
                .await
            }
        }
    };
    let duration_ms = started.elapsed().as_millis() as u64;
    let exec_res =
        super::finish_desktop_action(progress, action.as_ref(), &call.2, tool_ctx, exec_res);
    let output = match exec_res {
        Ok(output) => output,
        Err(AppError::Aborted) => {
            super::persist_aborted_tool_results(
                ctx.session_arc,
                ctx.channel,
                std::slice::from_ref(&call),
            )
            .await;
            return Ok(StepOutcome::Aborted);
        }
        Err(error) => super::error_tool_output(format!("Tool execution failed: {error}")),
    };
    let for_caller = output.clone();
    super::persist_and_emit_tool_result(
        ctx.session_arc,
        ctx.channel,
        &tool_call_id,
        tool_name,
        duration_ms,
        output,
    )
    .await?;
    Ok(if ctx.cancel.is_cancelled() {
        StepOutcome::Aborted
    } else {
        StepOutcome::Done(for_caller)
    })
}

/// 尝试执行确定性的 `/computer` 快捷指令。
/// 返回 `Ok(None)` 表示不是受支持的快捷文法，应走原模型流程；
/// 返回 `Ok(Some(aborted))` 表示已在本地结束（`true` 为取消）。
pub(super) async fn try_run(
    ctx: &InstantContext<'_>,
    command: &str,
    progress: &mut super::Progress,
) -> AppResult<Option<bool>> {
    let Some(parsed) = parse(command) else {
        return Ok(None);
    };
    if ctx.cancel.is_cancelled() {
        return Ok(Some(true));
    }
    let action = match parsed {
        InstantCommand::UnsupportedKey { key } => {
            return stop_now(ctx, stop_unsupported_key(ctx.locale, &key)).await;
        }
        InstantCommand::Action(action) => action,
    };
    if !ctx.desktop_enabled
        || ctx.read_only
        || ctx.workspace_read_only
        || ctx.plan_mode
        || super::plan_mode_active(ctx.session_arc).await
    {
        return stop_now(ctx, stop_unavailable(ctx.locale)).await;
    }
    let target_tool = match &action {
        InstantAction::ListWindows => "computer_windows",
        InstantAction::Inspect { .. } => "computer_inspect",
        InstantAction::PressKey { .. } => "computer_key",
    };
    if !tool_allowed(ctx, target_tool) {
        return stop_now(ctx, stop_scope(ctx.locale, target_tool)).await;
    }

    let tool_ctx = ToolContext {
        cwd: ctx.cwd.to_path_buf(),
        computer_submitted: (target_tool == "computer_key").then(Default::default),
        supports_image: ctx.model.supports_image,
        shell_path_override: ctx.shell_path_override.map(str::to_owned),
        ..Default::default()
    };

    let args = match &action {
        InstantAction::ListWindows => json!({}),
        InstantAction::Inspect { title } | InstantAction::PressKey { title, .. } => {
            if !tool_allowed(ctx, "computer_windows") {
                return stop_now(ctx, stop_scope(ctx.locale, "computer_windows")).await;
            }
            if title.is_empty() {
                return stop_now(ctx, stop_not_found(ctx.locale, title)).await;
            }
            let listed = match execute_step(ctx, &tool_ctx, progress, "computer_windows", json!({}))
                .await?
            {
                StepOutcome::Done(output) => output,
                StepOutcome::Aborted => return Ok(Some(true)),
            };
            if listed.is_error {
                return stop_now(ctx, failure_receipt(ctx.locale, &listed)).await;
            }
            let token = match resolve_window_token(&output_text(&listed), title) {
                Ok(token) => token,
                Err(WindowLookup::NotFound) => {
                    return stop_now(ctx, stop_not_found(ctx.locale, title)).await;
                }
                Err(WindowLookup::Ambiguous(count)) => {
                    return stop_now(ctx, stop_ambiguous(ctx.locale, title, count)).await;
                }
                Err(WindowLookup::Truncated) => {
                    return stop_now(ctx, stop_truncated(ctx.locale, title)).await;
                }
                Err(WindowLookup::Unreadable) => {
                    return stop_now(ctx, stop_unreadable(ctx.locale, None)).await;
                }
            };
            match &action {
                InstantAction::PressKey { key, .. } => json!({ "window": token, "key": *key }),
                _ => json!({ "window": token }),
            }
        }
    };

    let output = match execute_step(ctx, &tool_ctx, progress, target_tool, args).await? {
        StepOutcome::Done(output) => output,
        StepOutcome::Aborted => return Ok(Some(true)),
    };
    let receipt = action_receipt(ctx.locale, &action, &output);
    emit_local_assistant(
        ctx,
        vec![AssistantContentPart::Text { text: receipt }],
        StopReason::Stop,
        None,
    )
    .await?;
    Ok(Some(false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_only_exact_safe_shortcuts() {
        assert_eq!(
            parse("列出窗口"),
            Some(InstantCommand::Action(InstantAction::ListWindows))
        );
        assert_eq!(
            parse("list windows"),
            Some(InstantCommand::Action(InstantAction::ListWindows))
        );
        assert_eq!(
            parse("LIST WINDOWS"),
            Some(InstantCommand::Action(InstantAction::ListWindows))
        );
        assert_eq!(
            parse("查看「记事本 - 未命名」的控件"),
            Some(InstantCommand::Action(InstantAction::Inspect {
                title: "记事本 - 未命名".to_string()
            }))
        );
        assert_eq!(
            parse("inspect \"Notepad\""),
            Some(InstantCommand::Action(InstantAction::Inspect {
                title: "Notepad".to_string()
            }))
        );
        assert_eq!(
            parse("在「记事本」按 Ctrl+A"),
            Some(InstantCommand::Action(InstantAction::PressKey {
                title: "记事本".to_string(),
                key: "ctrl+a"
            }))
        );
        assert_eq!(
            parse("press ctrl+z in \"Notepad\""),
            Some(InstantCommand::Action(InstantAction::PressKey {
                title: "Notepad".to_string(),
                key: "ctrl+z"
            }))
        );
        assert_eq!(
            parse("在「记事本」按 Ctrl+C"),
            Some(InstantCommand::UnsupportedKey {
                key: "Ctrl+C".to_string()
            })
        );
        assert_eq!(
            parse("press enter in \"Notepad\""),
            Some(InstantCommand::UnsupportedKey {
                key: "enter".to_string()
            })
        );
        assert_eq!(parse("列出窗口并打开记事本"), None);
        assert_eq!(parse("list windows please"), None);
        assert_eq!(parse("inspect window"), None);
        assert_eq!(parse("open notepad"), None);
    }

    #[test]
    fn resolves_unique_exact_titles_only() {
        let list = json!({
            "windows": [
                { "window": "t1", "title": "Draft - Notepad" },
                { "window": "t2", "title": "Other" },
                { "window": "t3", "title": "draft - Notepad" }
            ],
            "truncated": false,
            "omittedWindows": 0
        })
        .to_string();
        assert_eq!(
            resolve_window_token(&list, "Draft - Notepad"),
            Ok("t1".to_string())
        );
        assert_eq!(
            resolve_window_token(&list, "draft - Notepad"),
            Ok("t3".to_string())
        );
        assert_eq!(
            resolve_window_token(&list, "Draft"),
            Err(WindowLookup::NotFound)
        );
        assert_eq!(resolve_window_token(&list, ""), Err(WindowLookup::NotFound));
        let duplicated = json!({
            "windows": [
                { "window": "t1", "title": "Same" },
                { "window": "t2", "title": "Same" }
            ],
            "truncated": false,
            "omittedWindows": 0
        })
        .to_string();
        assert_eq!(
            resolve_window_token(&duplicated, "Same"),
            Err(WindowLookup::Ambiguous(2))
        );
        let truncated = json!({
            "windows": [{ "window": "t1", "title": "Draft" }],
            "truncated": true,
            "omittedWindows": 0
        })
        .to_string();
        assert_eq!(
            resolve_window_token(&truncated, "Draft"),
            Err(WindowLookup::Truncated)
        );
        let omitted = json!({
            "windows": [{ "window": "t1", "title": "Draft" }],
            "truncated": false,
            "omittedWindows": 1
        })
        .to_string();
        assert_eq!(
            resolve_window_token(&omitted, "Draft"),
            Err(WindowLookup::Truncated)
        );
        assert_eq!(
            resolve_window_token("not json", "Draft"),
            Err(WindowLookup::Unreadable)
        );
    }
}
