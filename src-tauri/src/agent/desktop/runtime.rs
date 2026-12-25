//! 一次桌面任务的生命周期与取消边界。
//!
//! 每个 run 至多有一个活动任务；任务持有独立的取消令牌和当前意图令牌。
//! 任务结束、切换、失败、拒绝、停止或会话关闭都会取消令牌并清空目标与能力记录，
//! 旧任务或旧意图的迟到事件因 task_id/intent 不匹配被忽略。
//! 这里记录的能力与目标只用于状态隔离，不参与权限或坐标制式判断。

use tokio_util::sync::CancellationToken;

use super::status::{ComputerUseStatus, DesktopMode};
use super::{frame_observation_for_action, DesktopRoute, DesktopTurn};
use crate::agent::state::ActiveRunHandle;
use crate::config::models::{ApiProtocol, ComputerUseFallback, DesktopProfile};
use crate::tools::ToolExecutionOutput;

/// 任务实际解析到的模型能力记录；每次开始或继续任务时与实际模型同步。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::agent) struct DesktopCapability {
    provider: String,
    model_id: String,
    api: ApiProtocol,
    profile: DesktopProfile,
    supports_image: bool,
    reason: ComputerUseFallback,
}

impl DesktopCapability {
    pub(in crate::agent) fn from_route(route: &DesktopRoute) -> Self {
        let model = &route.model;
        Self {
            reason: route.reason,
            provider: model.provider.clone(),
            model_id: model.id.clone(),
            api: model.api,
            profile: model.desktop_profile,
            supports_image: model.supports_image,
        }
    }
}

/// 任务标识与当前意图版本；只能由宿主分配，模型不得填写。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::agent) struct DesktopStamp {
    task_id: String,
    intent: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DesktopPhase {
    Planning,
    Observing,
    Acting,
    Verifying,
    Steering,
    Ended,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::agent) enum DesktopEndReason {
    Completed,
    Refused,
    Failed,
    Stopped,
    SessionClosed,
}

struct DesktopTask {
    task_id: String,
    intent: u64,
    capability: DesktopCapability,
    /// 即使同一会话从相同的历史任务重启，也不继承原生窗口注册表中的观察。
    observation_scope: uuid::Uuid,
    /// 当前目标窗口与已发布观察；旧观察不能跨任务或跨意图复用。
    target: Option<super::Frame>,
    window_label: Option<String>,
    phase: DesktopPhase,
    /// 任务级取消边界：任务结束时取消，所有意图和相关工作都停止。
    cancel: CancellationToken,
    /// 当前意图的取消边界：用户纠正时只取消旧意图，不结束任务。
    intent_cancel: CancellationToken,
    refused: bool,
    #[cfg(windows)]
    observer: Option<std::sync::Arc<crate::tools::computer::WindowObserver>>,
}

impl DesktopTask {
    fn stamp(&self) -> DesktopStamp {
        DesktopStamp {
            task_id: self.task_id.clone(),
            intent: self.intent,
        }
    }
}

/// 运行循环持有的桌面任务宿主。
pub(in crate::agent) struct DesktopRuntime {
    run_cancel: CancellationToken,
    active: Option<DesktopTask>,
    handle: Option<ActiveRunHandle>,
}

impl DesktopRuntime {
    pub(in crate::agent) fn for_run(handle: &ActiveRunHandle) -> Self {
        let mut runtime = Self::new(handle.cancel.clone());
        runtime.handle = Some(handle.clone());
        runtime
    }

    fn publish(&self, task: &DesktopTask) {
        if let Some(handle) = &self.handle {
            if task.intent_cancel.is_cancelled() && task.phase != DesktopPhase::Ended {
                return;
            }
            #[cfg(windows)]
            let observer = task
                .observer
                .as_ref()
                .filter(|observer| !observer.cancel_token().is_cancelled());
            #[cfg(windows)]
            let (mode, token) = observer.map_or((DesktopMode::Standard, None), |observer| {
                (DesktopMode::Fast, Some(observer.cancel_token()))
            });
            #[cfg(not(windows))]
            let (mode, token) = (DesktopMode::Standard, None);
            handle.publish_desktop(
                ComputerUseStatus {
                    task_id: task.task_id.clone(),
                    mode,
                    phase: task.phase,
                    provider: task.capability.provider.clone(),
                    model_id: task.capability.model_id.clone(),
                    window_label: task.window_label.clone(),
                    reason: (mode == DesktopMode::Standard).then_some(task.capability.reason),
                    observing: false,
                },
                token,
            );
        }
    }

    fn publish_current(&self) {
        if let Some(task) = &self.active {
            self.publish(task);
        }
    }

    pub(in crate::agent) fn new(run_cancel: CancellationToken) -> Self {
        Self {
            run_cancel,
            active: None,
            handle: None,
        }
    }

    /// 绑定或开始当前桌面任务；同一 task_id 跨轮保留意图与令牌。
    pub(in crate::agent) fn begin_task(
        &mut self,
        task_id: &str,
        capability: DesktopCapability,
    ) -> DesktopStamp {
        if let Some(task) = self
            .active
            .as_mut()
            .filter(|task| task.task_id == task_id && !task.cancel.is_cancelled())
        {
            if task.capability != capability {
                task.capability = capability;
            }
            return task.stamp();
        }
        let _ = self.finish(DesktopEndReason::Completed);
        let cancel = self.run_cancel.child_token();
        let intent_cancel = cancel.child_token();
        let task = DesktopTask {
            task_id: task_id.to_string(),
            intent: 1,
            capability,
            observation_scope: uuid::Uuid::new_v4(),
            target: None,
            window_label: None,
            phase: DesktopPhase::Planning,
            cancel,
            intent_cancel,
            refused: false,
            #[cfg(windows)]
            observer: None,
        };
        let stamp = task.stamp();
        if let Some(handle) = &self.handle {
            handle.bind_desktop_intent(Some(&task.intent_cancel));
        }
        self.active = Some(task);
        stamp
    }

    /// 同步本轮桌面请求实际绑定的观察目标。
    pub(in crate::agent) fn bind_turn(&mut self, stamp: &DesktopStamp, turn: &DesktopTurn) {
        let Some(task) = self.current_mut(stamp) else {
            return;
        };
        task.target = turn.frame.clone().filter(|_| task.task_id == turn.task_id);
    }

    pub(in crate::agent) fn observation_scope(&self) -> Option<uuid::Uuid> {
        self.active
            .as_ref()
            .filter(|task| !task.intent_cancel.is_cancelled())
            .map(|task| task.observation_scope)
    }

    #[cfg(windows)]
    pub(in crate::agent) fn frame_is_current(&self, turn: &DesktopTurn) -> bool {
        turn.frame.as_ref().is_none_or(|frame| {
            crate::tools::computer::frame_is_current(
                &frame.window,
                &frame.observation_id,
                self.observation_scope(),
                [frame.width, frame.height],
            )
        })
    }

    /// 仅当前任务与意图绑定的坐标动作可取得观察编号。
    pub(in crate::agent) fn observation_for_action(
        &self,
        tool: &str,
        args: &serde_json::Value,
    ) -> Option<String> {
        let task = self
            .active
            .as_ref()
            .filter(|task| !task.intent_cancel.is_cancelled())?;
        frame_observation_for_action(task.target.as_ref(), tool, args)
    }

    pub(in crate::agent) fn set_phase(&mut self, stamp: &DesktopStamp, phase: DesktopPhase) {
        if let Some(task) = self.current_mut(stamp) {
            task.phase = phase;
            self.publish_current();
        }
    }

    #[cfg(windows)]
    pub(in crate::agent) fn stamp_is_current(&self, stamp: &DesktopStamp) -> bool {
        self.active.as_ref().is_some_and(|task| {
            task.task_id == stamp.task_id
                && task.intent == stamp.intent
                && !task.cancel.is_cancelled()
                && !task.intent_cancel.is_cancelled()
        })
    }

    #[cfg(windows)]
    pub(in crate::agent) fn observer(
        &self,
    ) -> Option<std::sync::Arc<crate::tools::computer::WindowObserver>> {
        self.active.as_ref().and_then(|task| task.observer.clone())
    }

    #[cfg(windows)]
    pub(in crate::agent) fn detach_observer_for_window(
        &mut self,
        stamp: &DesktopStamp,
        window: &str,
    ) {
        let Some(task) = self.current_mut(stamp) else {
            return;
        };
        let mismatch = task
            .observer
            .as_ref()
            .is_some_and(|observer| observer.window() != window.trim());
        if mismatch {
            if let Some(observer) = task.observer.take() {
                observer.detach();
            }
        }
    }

    #[cfg(windows)]
    pub(in crate::agent) fn attach_observer(
        &mut self,
        stamp: &DesktopStamp,
        observer: std::sync::Arc<crate::tools::computer::WindowObserver>,
    ) -> bool {
        let Some(task) = self
            .current_mut(stamp)
            .filter(|task| !task.intent_cancel.is_cancelled())
        else {
            observer.stop();
            return false;
        };
        if let Some(previous) = task.observer.replace(observer) {
            previous.detach();
        }
        task.phase = DesktopPhase::Observing;
        self.publish_current();
        true
    }

    /// 当前意图或任务取消边界；没有活动桌面任务时沿用运行级令牌。
    pub(in crate::agent) fn cancel_token(&self) -> CancellationToken {
        self.active.as_ref().map_or_else(
            || self.run_cancel.clone(),
            |task| task.intent_cancel.clone(),
        )
    }

    /// 用户纠正使旧意图失效：递增版本、取消旧意图令牌并清空旧目标。
    pub(in crate::agent) fn advance_intent(
        &mut self,
        stamp: &DesktopStamp,
    ) -> Option<DesktopStamp> {
        let task = self.current_mut(stamp)?;
        task.intent = task.intent.saturating_add(1);
        task.intent_cancel.cancel();
        #[cfg(windows)]
        if let Some(observer) = task.observer.take() {
            observer.stop();
        }
        task.intent_cancel = task.cancel.child_token();
        #[cfg(windows)]
        crate::tools::computer::forget_intent(task.observation_scope);
        task.observation_scope = uuid::Uuid::new_v4();
        task.target = None;
        task.refused = false;
        task.phase = DesktopPhase::Steering;
        task.window_label = None;
        let next = task.stamp();
        if let Some(handle) = &self.handle {
            handle.bind_desktop_intent(Some(&self.cancel_token()));
        }
        self.publish_current();
        Some(next)
    }

    pub(in crate::agent) fn note_tool_started(
        &mut self,
        stamp: &DesktopStamp,
        tool: &str,
        label: Option<String>,
    ) {
        let Some(task) = self.current_mut(stamp) else {
            return;
        };
        if !crate::tools::is_computer_tool_name(tool) {
            return;
        }
        task.window_label = label;
        task.phase = if super::is_input_tool(tool) {
            DesktopPhase::Acting
        } else {
            DesktopPhase::Observing
        };
        self.publish_current();
    }

    pub(in crate::agent) fn note_tool_finished(
        &mut self,
        stamp: &DesktopStamp,
        tool: &str,
        output: &ToolExecutionOutput,
    ) {
        let Some(task) = self.current_mut(stamp) else {
            return;
        };
        // 同一批后续动作只见过原请求的画面，不能借用刚读到的新图或输入前的旧图。
        if matches!(
            tool,
            "computer_observe" | "cua_repl" | "computer_launch_app" | "computer_activate_window"
        ) || super::is_input_tool(tool)
        {
            task.target = None;
            #[cfg(windows)]
            if tool != "computer_observe" || output.is_error {
                crate::tools::computer::forget_observation(task.observation_scope);
            }
        }
        if output.is_error {
            task.refused = output
                .details
                .as_ref()
                .and_then(|details| details.get("status"))
                .and_then(serde_json::Value::as_str)
                .is_some_and(|status| status == "denied");
            #[cfg(windows)]
            if task.refused {
                if let Some(observer) = task.observer.take() {
                    observer.detach();
                    crate::tools::computer::forget_observation(task.observation_scope);
                    task.target = None;
                    self.publish_current();
                }
            }
            return;
        }
        task.refused = false;
        if super::is_input_tool(tool) {
            task.phase = DesktopPhase::Verifying;
            self.publish_current();
        }
    }

    /// 结束当前任务并释放令牌、目标与能力记录；停止与关闭优先，重复调用无副作用。
    pub(in crate::agent) fn finish(
        &mut self,
        reason: DesktopEndReason,
    ) -> Option<(DesktopPhase, DesktopEndReason)> {
        let mut task = self.active.take()?;
        if let Some(handle) = &self.handle {
            handle.bind_desktop_intent(None);
        }
        let reason = if task.refused
            && matches!(
                reason,
                DesktopEndReason::Completed | DesktopEndReason::Failed
            ) {
            DesktopEndReason::Refused
        } else {
            reason
        };
        task.cancel.cancel();
        task.intent_cancel.cancel();
        #[cfg(windows)]
        if let Some(observer) = task.observer.take() {
            observer.stop();
        }
        #[cfg(windows)]
        crate::tools::computer::forget_intent(task.observation_scope);
        task.target = None;
        task.phase = DesktopPhase::Ended;
        self.publish(&task);
        Some((task.phase, reason))
    }

    fn current_mut(&mut self, stamp: &DesktopStamp) -> Option<&mut DesktopTask> {
        self.active.as_mut().filter(|task| {
            task.task_id == stamp.task_id
                && task.intent == stamp.intent
                && !task.cancel.is_cancelled()
        })
    }
}

impl Drop for DesktopRuntime {
    fn drop(&mut self) {
        let _ = self.finish(DesktopEndReason::SessionClosed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn capability(provider: &str, model: &str, profile: DesktopProfile) -> DesktopCapability {
        DesktopCapability {
            provider: provider.into(),
            model_id: model.into(),
            api: ApiProtocol::OpenaiResponses,
            profile,
            supports_image: profile != DesktopProfile::ReadOnly,
            reason: ComputerUseFallback::StandardOnly,
        }
    }

    fn turn(task_id: &str, frame: Option<(&str, &str)>) -> DesktopTurn {
        DesktopTurn {
            task_id: task_id.into(),
            first: frame.is_none(),
            frame: frame.map(|(window, observation_id)| super::super::Frame {
                window: window.into(),
                observation_id: observation_id.into(),
                width: 1280,
                height: 800,
            }),
            unverified_input: None,
        }
    }

    fn output(error: bool, status: Option<&str>) -> ToolExecutionOutput {
        ToolExecutionOutput {
            content: Vec::new(),
            is_error: error,
            details: status.map(|status| json!({ "status": status })),
        }
    }

    #[test]
    fn task_switches_reset_intent_target_and_tokens() {
        let run = CancellationToken::new();
        let mut runtime = DesktopRuntime::new(run.clone());
        let first = runtime.begin_task("task-a", capability("p", "m1", DesktopProfile::Pixels));
        assert_eq!((first.task_id.as_str(), first.intent), ("task-a", 1));
        let first_token = runtime.cancel_token();
        assert!(!first_token.is_cancelled());
        runtime.bind_turn(&first, &turn("task-a", Some(("w1", "obs-1"))));
        assert_eq!(
            runtime
                .observation_for_action("computer_click", &json!({"window":"w1"}))
                .as_deref(),
            Some("obs-1")
        );
        assert!(runtime
            .observation_for_action("computer_click", &json!({"window":"w2"}))
            .is_none());
        assert_eq!(
            runtime.active.as_ref().unwrap().capability.profile,
            DesktopProfile::Pixels
        );

        // 同一任务跨轮保留意图与令牌；能力记录随实际模型同步，但不改变权限。
        let same = runtime.begin_task("task-a", capability("p", "m2", DesktopProfile::ReadOnly));
        assert_eq!((same.task_id.as_str(), same.intent), ("task-a", 1));
        assert_eq!(
            runtime.active.as_ref().unwrap().capability.profile,
            DesktopProfile::ReadOnly
        );
        runtime.bind_turn(&same, &turn("task-a", Some(("w1", "obs-2"))));
        assert_eq!(
            runtime
                .observation_for_action("computer_click", &json!({"window":"w1"}))
                .as_deref(),
            Some("obs-2")
        );

        // 新任务结束旧任务并取消旧令牌，清空旧目标与能力。
        let second = runtime.begin_task(
            "task-b",
            capability("p", "m3", DesktopProfile::Relative1000),
        );
        assert_eq!((second.task_id.as_str(), second.intent), ("task-b", 1));
        assert!(first_token.is_cancelled());
        assert_eq!(
            runtime.active.as_ref().unwrap().capability.profile,
            DesktopProfile::Relative1000
        );
        assert!(runtime
            .observation_for_action("computer_click", &json!({"window":"w1"}))
            .is_none());
        runtime.bind_turn(&first, &turn("task-b", Some(("w1", "obs-3"))));
        assert!(runtime
            .observation_for_action("computer_click", &json!({"window":"w1"}))
            .is_none());
        assert!(!run.is_cancelled());
    }

    #[test]
    fn intent_advance_and_stop_ignore_late_events() {
        let run = CancellationToken::new();
        let mut runtime = DesktopRuntime::new(run.clone());
        let first = runtime.begin_task("task-a", capability("p", "m", DesktopProfile::Pixels));
        runtime.bind_turn(&first, &turn("task-a", Some(("w1", "obs-1"))));
        runtime.set_phase(&first, DesktopPhase::Planning);
        let old_token = runtime.cancel_token();

        let next = runtime.advance_intent(&first).unwrap();
        assert_eq!(next.intent, 2);
        assert!(old_token.is_cancelled());
        assert!(!runtime.cancel_token().is_cancelled());
        assert!(runtime
            .observation_for_action("computer_click", &json!({"window":"w1"}))
            .is_none());

        // 旧意图或旧任务的迟到事件不能修改当前状态。
        runtime.set_phase(&first, DesktopPhase::Acting);
        runtime.bind_turn(&first, &turn("task-a", Some(("w1", "obs-stale"))));
        runtime.note_tool_finished(&first, "computer_type", &output(true, Some("denied")));
        assert!(runtime.advance_intent(&first).is_none());
        let task = runtime.active.as_ref().unwrap();
        assert_eq!(task.intent, 2);
        assert_eq!(task.phase, DesktopPhase::Steering);
        assert!(task.target.is_none());
        assert!(!task.refused);

        runtime.bind_turn(&next, &turn("task-a", Some(("w1", "obs-2"))));
        assert_eq!(
            runtime
                .observation_for_action("computer_click", &json!({"window":"w1"}))
                .as_deref(),
            Some("obs-2")
        );
        runtime.set_phase(&next, DesktopPhase::Planning);
        runtime.note_tool_started(&next, "computer_type", None);
        assert_eq!(runtime.active.as_ref().unwrap().phase, DesktopPhase::Acting);
        runtime.note_tool_finished(&next, "computer_type", &output(false, None));
        assert_eq!(
            runtime.active.as_ref().unwrap().phase,
            DesktopPhase::Verifying
        );

        // 停止优先：运行令牌取消后迟到阶段事件无效，收尾仍可清理。
        run.cancel();
        assert!(runtime.cancel_token().is_cancelled());
        runtime.set_phase(&next, DesktopPhase::Acting);
        assert_eq!(
            runtime.active.as_ref().unwrap().phase,
            DesktopPhase::Verifying
        );
        assert_eq!(
            runtime.finish(DesktopEndReason::Stopped),
            Some((DesktopPhase::Ended, DesktopEndReason::Stopped))
        );
        assert!(runtime.active.is_none());
        assert!(runtime.finish(DesktopEndReason::Completed).is_none());
    }

    #[test]
    fn observation_scope_and_batch_end_at_intent_boundaries() {
        let mut runtime = DesktopRuntime::new(CancellationToken::new());
        let cap = capability("p", "m", DesktopProfile::Pixels);
        let stamp = runtime.begin_task("task", cap.clone());
        let first = runtime.observation_scope().unwrap();
        let args = json!({"window":"w"});
        let turn = turn("task", Some(("w", "frame")));
        for tool in ["computer_observe", "computer_click", "computer_type"] {
            runtime.bind_turn(&stamp, &turn);
            assert_eq!(
                runtime
                    .observation_for_action("computer_click", &args)
                    .as_deref(),
                Some("frame")
            );
            runtime.note_tool_finished(&stamp, tool, &output(false, None));
            assert!(runtime
                .observation_for_action("computer_click", &args)
                .is_none());
        }
        let next = runtime.advance_intent(&stamp).unwrap();
        let corrected = runtime.observation_scope().unwrap();
        assert_ne!(first, corrected);
        runtime.bind_turn(&stamp, &turn);
        assert!(runtime
            .observation_for_action("computer_drag", &args)
            .is_none());
        runtime.bind_turn(&next, &turn);
        runtime.finish(DesktopEndReason::Completed);
        assert!(runtime.observation_scope().is_none());
        runtime.begin_task("task", cap);
        assert_ne!(runtime.observation_scope().unwrap(), corrected);
        assert!(runtime
            .observation_for_action("computer_scroll", &args)
            .is_none());
    }

    #[test]
    fn every_end_reason_releases_task_resources() {
        for reason in [
            DesktopEndReason::Completed,
            DesktopEndReason::Refused,
            DesktopEndReason::Failed,
            DesktopEndReason::Stopped,
            DesktopEndReason::SessionClosed,
        ] {
            let run = CancellationToken::new();
            let mut runtime = DesktopRuntime::new(run.clone());
            let stamp = runtime.begin_task("task", capability("p", "m", DesktopProfile::Pixels));
            runtime.bind_turn(&stamp, &turn("task", Some(("w", "obs"))));
            let token = runtime.cancel_token();
            assert_eq!(runtime.finish(reason), Some((DesktopPhase::Ended, reason)));
            assert!(token.is_cancelled());
            assert!(runtime.active.is_none());
            assert!(runtime
                .observation_for_action("computer_click", &json!({"window":"w"}))
                .is_none());
            runtime.set_phase(&stamp, DesktopPhase::Acting);
            assert!(runtime.advance_intent(&stamp).is_none());
            assert!(runtime.finish(reason).is_none());
            assert!(!run.is_cancelled());

            // 同一 run 随后开始的任务使用全新令牌、意图与能力记录。
            let next = runtime.begin_task("next", capability("q", "m2", DesktopProfile::ReadOnly));
            assert_eq!((next.task_id.as_str(), next.intent), ("next", 1));
            assert!(!runtime.cancel_token().is_cancelled());
            assert_eq!(
                runtime.active.as_ref().unwrap().capability.profile,
                DesktopProfile::ReadOnly
            );
            let _ = runtime.finish(DesktopEndReason::Completed);
        }
    }

    #[test]
    fn denied_action_is_not_a_completed_task_even_after_a_normal_reply() {
        let run = CancellationToken::new();
        let mut runtime = DesktopRuntime::new(run);

        for reason in [DesktopEndReason::Completed, DesktopEndReason::Failed] {
            let stamp = runtime.begin_task("denied", capability("p", "m", DesktopProfile::Pixels));
            runtime.note_tool_finished(&stamp, "computer_type", &output(true, Some("denied")));
            assert_eq!(
                runtime.finish(reason),
                Some((DesktopPhase::Ended, DesktopEndReason::Refused))
            );
        }

        let stamp = runtime.begin_task("recovered", capability("p", "m", DesktopProfile::Pixels));
        runtime.note_tool_finished(&stamp, "computer_type", &output(true, Some("denied")));
        runtime.note_tool_finished(&stamp, "computer_type", &output(false, None));
        assert_eq!(
            runtime.finish(DesktopEndReason::Failed),
            Some((DesktopPhase::Ended, DesktopEndReason::Failed))
        );

        // 权限或前置条件不可用不是用户拒绝；停止仍优先于拒绝。
        let stamp = runtime.begin_task("blocked", capability("p", "m", DesktopProfile::Pixels));
        runtime.note_tool_finished(&stamp, "computer_type", &output(true, Some("unavailable")));
        assert_eq!(
            runtime.finish(DesktopEndReason::Failed),
            Some((DesktopPhase::Ended, DesktopEndReason::Failed))
        );

        let stamp = runtime.begin_task("stopped", capability("p", "m", DesktopProfile::Pixels));
        runtime.note_tool_finished(&stamp, "computer_type", &output(true, Some("denied")));
        assert_eq!(
            runtime.finish(DesktopEndReason::Stopped),
            Some((DesktopPhase::Ended, DesktopEndReason::Stopped))
        );
    }

    #[test]
    fn drop_cancels_active_task_token() {
        let run = CancellationToken::new();
        let mut runtime = DesktopRuntime::new(run.clone());
        let stamp = runtime.begin_task("task", capability("p", "m", DesktopProfile::Pixels));
        runtime.bind_turn(&stamp, &turn("task", Some(("w", "obs"))));
        let token = runtime.cancel_token();
        drop(runtime);
        assert!(token.is_cancelled());
        assert!(!run.is_cancelled());
    }
}
