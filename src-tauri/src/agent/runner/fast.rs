//! 已验证桌面路由通过普通 Responses 逐轮规划。观察、审批和输入共用原运行器。

use std::sync::Arc;

use serde_json::json;

use crate::agent::desktop::{DesktopRoute, DesktopRuntime, DesktopStamp, DesktopTurn};
use crate::agent::state::ActiveRunHandle;
use crate::config::paths::PiPaths;
use crate::error::{AppError, AppResult};
use crate::llm::{AgentMessage, ToolResultContentPart};
use crate::tools::{ToolContext, ToolExecutionOutput};

use super::{check_tool_approval, ApprovalScope, EventSink, Progress};

/// 在每次 Responses 请求前发布最新授权帧。没有足够新的动作后帧时只发文字读回。
pub(super) async fn prepare_planning_frame(
    runtime: &DesktopRuntime,
    route: &DesktopRoute,
    turn: &mut DesktopTurn,
    message: &mut AgentMessage,
    allowed: bool,
) -> AppResult<()> {
    if !allowed || !runtime.frame_is_current(turn) {
        turn.strip_unseen_images(message);
    }
    let Some(observer) = runtime.observer() else {
        return Ok(());
    };
    if !allowed || !route.may_sample(observer.window()) {
        return Err(AppError::Aborted);
    }
    let intent = runtime.observation_scope().ok_or(AppError::Aborted)?;
    let shot = crate::tools::computer::planning_frame(
        observer,
        intent,
        runtime.cancel_token(),
        turn.screenshot_window().is_some(),
    )
    .await?;
    if let Some(shot) = shot {
        turn.attach_planning_frame(message, &shot)
            .ok_or_else(|| AppError::Tool("无法把最新画面绑定到当前桌面请求".into()))?;
    }
    Ok(())
}

/// 首次观察除单张截图授权外，再单独确认持续采集，并把观察器绑定到当前意图。
/// 审批等待期间不持有桌面锁，拒绝持续采集时保留标准单张观察路径。
pub(super) struct ObserverSetup<'a> {
    pub call_id: &'a str,
    pub name: &'a str,
    pub args: &'a serde_json::Value,
    pub context: &'a ToolContext,
    pub paths: &'a PiPaths,
    pub session: &'a Arc<tokio::sync::Mutex<super::SessionManager>>,
    pub route: Option<&'a mut DesktopRoute>,
    pub runtime: &'a mut DesktopRuntime,
    pub stamp: Option<&'a DesktopStamp>,
    pub handle: &'a ActiveRunHandle,
    pub channel: &'a EventSink,
}

pub(super) async fn prepare_observer(setup: ObserverSetup<'_>) -> AppResult<ToolContext> {
    let ObserverSetup {
        call_id,
        name,
        args,
        context,
        paths,
        session,
        route,
        runtime,
        stamp,
        handle,
        channel,
    } = setup;
    let mut context = context.clone();
    if name != "computer_observe" {
        return Ok(context);
    }
    let Some(route) = route else {
        context.computer_observer = None;
        return Ok(context);
    };
    let window = args["window"].as_str().unwrap_or_default();
    context.computer_observer = None;
    if handle.desktop_observation_stopped(&route.task_id) {
        route.continuous_decision(window, false);
        return Ok(context);
    }
    if let Some(observer) = context.computer_intent.and_then(|intent| {
        runtime
            .observer()
            .filter(|observer| observer.matches(window, intent))
    }) {
        context.computer_observer = Some(observer);
        return Ok(context);
    }
    if route.needs_continuous_authorization(window) {
        let mut authorization = route.screenshot_authorization();
        authorization.scope = "continuous".into();
        let decision = check_tool_approval(
            &(call_id.to_owned(), name.to_owned(), args.clone()),
            &context,
            handle,
            &runtime.cancel_token(),
            channel,
            false,
            ApprovalScope::Screenshot {
                paths,
                authorization: Some(authorization),
                preview: None,
            },
        )
        .await?;
        route.continuous_decision(window, decision.is_none());
        if decision.is_some() {
            return Ok(context);
        }
    }
    if !route.may_sample(window) {
        return Ok(context);
    }
    let intent = context
        .computer_intent
        .ok_or_else(|| AppError::Tool("Missing desktop intent".into()))?;
    let cancel = runtime.cancel_token();
    if cancel.is_cancelled() {
        return Err(AppError::Aborted);
    }
    if super::plan_mode_active(session).await {
        return Err(AppError::Aborted);
    }
    #[cfg(test)]
    if let Some(fixture) = &context.computer_fixture {
        if !fixture.allows_endpoint(&route.model.base_url) {
            return Err(AppError::Tool("测试观察仅允许指定的回环端点".into()));
        }
        fixture.validate_window(window).map_err(AppError::Tool)?;
    }
    let window = window.to_owned();
    let settings_path = paths.global_settings_path();
    let observer = tokio::task::spawn_blocking(move || {
        crate::tools::computer::WindowObserver::start(&window, intent, settings_path, cancel)
    })
    .await
    .map_err(|error| AppError::Tool(format!("无法启动窗口观察：{error}")))?
    .map_err(AppError::Tool)?;
    let observer = Arc::new(observer);
    let Some(stamp) = stamp else {
        observer.stop();
        return Err(AppError::Aborted);
    };
    if !runtime.attach_observer(stamp, Arc::clone(&observer)) {
        return Err(AppError::Aborted);
    }
    // 撤权或窗口失效会由采集线程取消令牌，也要让审批和网络等待立即醒来。
    let observer_cancel = observer.cancel_token().clone();
    let observer_for_watcher = Arc::clone(&observer);
    let intent_cancel = runtime.cancel_token();
    tokio::spawn(async move {
        observer_cancel.cancelled().await;
        if observer_for_watcher.should_cancel_intent() {
            intent_cancel.cancel();
        }
    });
    context.computer_observer = Some(observer);
    Ok(context)
}

/// 读回本身不改输入提交状态，也不产生额外模型工具调用。
pub(super) fn record_host_read(
    output: &mut ToolExecutionOutput,
    progress: &mut Progress,
    expected_window: &str,
    inspect_allowed: bool,
    current_intent: bool,
) {
    let Some(details) = output.details.as_mut() else {
        return;
    };
    if output.is_error
        || !inspect_allowed
        || !current_intent
        || details["actionState"] != "sent"
        || details["actionId"].as_str().is_none_or(str::is_empty)
    {
        details
            .as_object_mut()
            .map(|object| object.remove("desktopRead"));
        return;
    }
    let action_id = details["actionId"].clone();
    let Some(raw_read) = details.get("desktopRead").cloned() else {
        return;
    };
    if raw_read["source"] != "host"
        || raw_read["toolName"] != "computer_inspect"
        || raw_read["data"]["window"].as_str() != Some(expected_window)
    {
        details
            .as_object_mut()
            .map(|object| object.remove("desktopRead"));
        return;
    }
    let Some(data) = crate::agent::desktop::compact_read_value(raw_read["data"].clone()) else {
        details
            .as_object_mut()
            .map(|object| object.remove("desktopRead"));
        return;
    };
    if !progress.latest_sent_action_matches(action_id.as_str().unwrap_or_default(), expected_window)
    {
        details
            .as_object_mut()
            .map(|object| object.remove("desktopRead"));
        return;
    }
    let args = json!({ "window": expected_window });
    let mut review_data = data.clone();
    if let Some(controls) = review_data.get_mut("controls") {
        let controls = std::mem::take(controls);
        review_data["nodes"] = controls;
    }
    let mut synthetic = ToolExecutionOutput {
        content: vec![ToolResultContentPart::Text {
            text: review_data.to_string(),
        }],
        is_error: false,
        details: None,
    };
    progress.set_review_gate(true, false, false);
    progress.record("computer_inspect", &args, &mut synthetic);
    let review = synthetic
        .details
        .as_ref()
        .and_then(|details| details.get("desktopReview"))
        .filter(|review| review["actionId"] == action_id)
        .cloned();
    let change = synthetic
        .details
        .as_ref()
        .and_then(|details| details.get("desktopChange"))
        .filter(|change| matches!(change.as_str(), Some("changed" | "unchanged")))
        .cloned();
    let Some(review) = review else {
        details
            .as_object_mut()
            .map(|object| object.remove("desktopRead"));
        return;
    };
    let mut read_details = json!({ "desktopReview": review });
    if let Some(change) = change {
        read_details["desktopChange"] = change;
        if let Some(regions) = synthetic
            .details
            .as_ref()
            .and_then(|details| details.get("desktopChangedRegions"))
        {
            read_details["desktopChangedRegions"] = regions.clone();
        }
    }
    // 仅保留有界的非密码控件摘要供规划与会话回执使用，不暴露原始控件树和 HWND。
    // 摘要可含普通字段值；诊断只记录动作元数据，不记录此回执正文。
    let Some(read) = details.get_mut("desktopRead") else {
        return;
    };
    *read = json!({
        "source": "host",
        "toolName": "computer_inspect",
        "data": data,
        "details": read_details,
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_read_does_not_mutate_progress_for_a_stale_action_id() {
        use super::super::progress::SendOutcome;

        let mut progress = Progress::default();
        let args = json!({ "window": "w", "x": 10, "y": 10 });
        let planned = progress.plan("computer_click", &args);
        assert!(progress.begin_send(&planned.action_id));
        progress.finish_send(&planned.action_id, SendOutcome::Sent);

        let mut output = ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text { text: "{}".into() }],
            is_error: false,
            details: Some(json!({
                "actionId": "action-2",
                "actionState": "sent",
                "desktopRead": {
                    "source": "host", "toolName": "computer_inspect",
                    "data": { "window": "w", "controls": [] }
                }
            })),
        };
        record_host_read(&mut output, &mut progress, "w", true, true);
        assert!(output.details.unwrap().get("desktopRead").is_none());
        assert!(progress.latest_sent_action_matches("action-1", "w"));
    }

    #[test]
    fn host_read_is_removed_when_the_sent_action_or_window_does_not_match() {
        for (state, window, expected) in [
            ("sent", "w", false),
            ("unknown", "w", false),
            ("blocked", "w", false),
            ("sent", "other", false),
        ] {
            let mut progress = Progress::default();
            let mut output = ToolExecutionOutput {
                content: vec![ToolResultContentPart::Text { text: "{}".into() }],
                is_error: false,
                details: Some(json!({
                    "actionId": "action-1",
                    "actionState": state,
                    "desktopRead": {
                        "source": "host", "toolName": "computer_inspect",
                        "data": { "window": window, "controls": [] },
                        "details": { "desktopReview": { "actionId":"action-1", "status":"verified" } }
                    }
                })),
            };
            record_host_read(&mut output, &mut progress, "w", true, true);
            assert_eq!(
                output
                    .details
                    .as_ref()
                    .unwrap()
                    .get("desktopRead")
                    .is_some(),
                expected
            );
        }
    }
}
