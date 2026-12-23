//! 工作台只接收状态变化，不接收桌面帧或原生句柄。
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use super::runtime::DesktopPhase;
use crate::agent::runner::AgentStreamEvent;
use crate::agent::state::ActiveRunHandle;
use crate::config::models::ComputerUseFallback;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DesktopMode {
    Standard,
    Fast,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseStatus {
    pub task_id: String,
    pub mode: DesktopMode,
    pub phase: DesktopPhase,
    pub observing: bool,
    pub provider: String,
    pub model_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<ComputerUseFallback>,
}

#[derive(Default)]
pub(crate) struct DesktopMonitor {
    seq: u64,
    last: Option<ComputerUseStatus>,
    observation: Option<CancellationToken>,
    intent: Option<CancellationToken>,
    steering: bool,
    stopped_observation_task: Option<String>,
}

impl DesktopMonitor {
    fn update(&mut self, run_id: &str, status: ComputerUseStatus) -> Option<AgentStreamEvent> {
        if self.last.as_ref() == Some(&status) {
            return None;
        }
        self.seq += 1;
        self.last = Some(status.clone());
        Some(AgentStreamEvent::ComputerUseStatus {
            run_id: run_id.to_owned(),
            seq: self.seq,
            status,
        })
    }
}

impl ActiveRunHandle {
    /// 注册与入队共用一把锁：即使用户在首轮接管前就改口，也不会漏掉这次抢占。
    pub(in crate::agent) fn bind_desktop_intent(&self, token: Option<&CancellationToken>) {
        let mut monitor = self.desktop_monitor.lock().unwrap();
        monitor.intent = token.cloned();
        if monitor.steering {
            if let Some(token) = token {
                token.cancel();
            }
        }
    }

    pub(in crate::agent) fn note_desktop_steering(&self, pending: bool) {
        let mut monitor = self.desktop_monitor.lock().unwrap();
        monitor.steering = pending;
        if pending {
            if let Some(token) = &monitor.intent {
                token.cancel();
            }
        }
    }

    #[cfg(any(windows, test))]
    pub(in crate::agent) fn desktop_observation_stopped(&self, task_id: &str) -> bool {
        self.desktop_monitor
            .lock()
            .unwrap()
            .stopped_observation_task
            .as_deref()
            == Some(task_id)
    }

    /// 只有宿主能提供已获准的采集令牌。普通按需读取没有采集令牌。
    pub(in crate::agent) fn publish_desktop(
        &self,
        mut status: ComputerUseStatus,
        observation: Option<&CancellationToken>,
    ) {
        let event = {
            let mut monitor = self.desktop_monitor.lock().unwrap();
            let ended = status.phase == DesktopPhase::Ended;
            if self.cancel.is_cancelled() && !ended {
                return;
            }
            let token = observation.filter(|t| !ended && !t.is_cancelled());
            status.observing = token.is_some();
            monitor.observation = token.cloned();
            monitor.update(&self.run_id, status)
        };
        if let Some(event) = event {
            self.emit_event(event);
        }
    }

    pub(crate) fn stop_desktop_observation(&self, run_id: &str, task_id: &str) -> bool {
        if self.run_id != run_id || self.cancel.is_cancelled() {
            return false;
        }
        let event = {
            let mut monitor = self.desktop_monitor.lock().unwrap();
            let Some(mut status) = monitor
                .last
                .clone()
                .filter(|s| s.task_id == task_id && s.observing)
            else {
                return false;
            };
            let Some(token) = monitor.observation.take() else {
                return false;
            };
            token.cancel();
            if let Some(intent) = &monitor.intent {
                intent.cancel();
            }
            monitor.stopped_observation_task = Some(task_id.to_owned());
            status.observing = false;
            monitor.update(run_id, status)
        };
        if let Some(event) = event {
            self.emit_event(event);
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::runner::EventSink;

    #[test]
    fn correction_before_binding_cancels_only_the_old_intent() {
        let run = ActiveRunHandle::new("r".into());
        run.note_desktop_steering(true);
        let old = run.cancel.child_token();
        run.bind_desktop_intent(Some(&old));
        assert!(old.is_cancelled());
        run.note_desktop_steering(false);
        let next = run.cancel.child_token();
        run.bind_desktop_intent(Some(&next));
        assert!(!next.is_cancelled());
        run.note_desktop_steering(true);
        assert!(next.is_cancelled() && !run.cancel.is_cancelled());
    }

    #[test]
    fn observation_stop_is_task_scoped_and_does_not_abort_the_run() {
        let run = ActiveRunHandle::new("r".into());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        run.set_sink(EventSink::Channel(tx));
        let intent = run.cancel.child_token();
        run.bind_desktop_intent(Some(&intent));
        let token = intent.child_token();
        let status = ComputerUseStatus {
            task_id: "t".into(),
            mode: DesktopMode::Fast,
            phase: DesktopPhase::Observing,
            observing: false,
            provider: "p".into(),
            model_id: "m".into(),
            window_label: Some("fixture".into()),
            reason: None,
        };
        run.publish_desktop(status.clone(), Some(&token));
        run.publish_desktop(status.clone(), Some(&token));
        assert!(!run.stop_desktop_observation("old", "t"));
        assert!(!run.stop_desktop_observation("r", "other"));
        assert!(!token.is_cancelled());
        assert!(run.stop_desktop_observation("r", "t"));
        assert!(run.desktop_observation_stopped("t"));
        assert!(intent.is_cancelled() && token.is_cancelled() && !run.cancel.is_cancelled());
        run.publish_desktop(status, Some(&token));
        for (seq, observing) in [(1, true), (2, false)] {
            let event = serde_json::to_value(rx.try_recv().unwrap()).unwrap();
            assert_eq!(event["type"], "computerUseStatus");
            assert_eq!(event["taskId"], "t");
            assert_eq!(event["seq"], seq);
            assert_eq!(event["observing"], observing);
        }
        assert!(rx.try_recv().is_err());
    }
}
