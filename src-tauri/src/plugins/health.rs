//! 插件本次启用期间的运行统计。只保留计数、时间和错误分类，不记录调用参数或插件输出。
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;

use super::lock;

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Fault {
    Start,
    Exited,
    Protocol,
    Transport,
    Timeout,
    Request,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeStatus {
    state: &'static str,
    in_flight: usize,
    last_duration_ms: Option<u64>,
    restart_count: u64,
    last_restart_at: Option<i64>,
    retry_after_ms: u64,
    last_error: Option<Fault>,
}

#[derive(Default)]
pub(super) struct Health {
    in_flight: usize,
    last_duration_ms: Option<u64>,
    last_error: Option<Fault>,
    starts: u64,
    last_restart_at: Option<i64>,
    running_since: Option<Instant>,
    digest: String,
    failures: u32,
    retry_at: Option<Instant>,
}

impl Health {
    pub(super) fn snapshot(&self) -> RuntimeStatus {
        let retry_after_ms = self.retry_delay().as_millis() as u64;
        let state = if retry_after_ms > 0 {
            "backoff"
        } else if self.running_since.is_some() || self.in_flight > 0 {
            "running"
        } else {
            "idle"
        };
        RuntimeStatus {
            state,
            in_flight: self.in_flight,
            last_duration_ms: self.last_duration_ms,
            restart_count: self.starts.saturating_sub(1),
            last_restart_at: self.last_restart_at,
            retry_after_ms,
            last_error: self.last_error,
        }
    }

    fn retry_delay(&self) -> Duration {
        self.retry_at.map_or(Duration::ZERO, |at| {
            at.saturating_duration_since(Instant::now())
        })
    }

    pub(super) fn allow_start(&mut self, digest: &str, manual: bool) -> Result<(), String> {
        if manual || self.digest != digest {
            self.digest = digest.to_owned();
            self.failures = 0;
            self.retry_at = None;
        }
        let delay = self.retry_delay();
        if !delay.is_zero() {
            return Err(format!(
                "插件服务异常退出，请在 {} 秒后重试",
                delay.as_secs_f64().ceil() as u64
            ));
        }
        Ok(())
    }

    pub(super) fn started(&mut self) {
        if self.starts > 0 {
            self.last_restart_at = Some(chrono::Utc::now().timestamp_millis());
        }
        self.starts += 1;
        self.running_since = Some(Instant::now());
        self.retry_at = None;
    }

    pub(super) fn stopped(&mut self, fault: Option<Fault>) {
        let started = self.running_since.take();
        let Some(fault) = fault else { return };
        // 短时间内反复崩溃才累进退避；运行稳定后重新从 1 秒起算。
        if started.is_some_and(|time| time.elapsed() >= Duration::from_secs(60)) {
            self.failures = 0;
        }
        let seconds = (1u64 << self.failures.min(5)).min(30);
        self.failures = self.failures.saturating_add(1);
        self.retry_at = Some(Instant::now() + Duration::from_secs(seconds));
        self.last_error = Some(fault);
    }
}

#[cfg(test)]
#[test]
fn service_lifecycle_backoff_is_bounded_and_resets() {
    let mut health = Health::default();
    health.allow_start("v1", false).unwrap();
    for seconds in [1, 2, 4, 8, 16, 30, 30] {
        health.started();
        health.stopped(Some(Fault::Exited));
        assert_eq!(health.retry_delay().as_secs_f64().ceil() as u64, seconds);
        assert!(health.allow_start("v1", false).is_err());
    }
    health.started();
    health.running_since = Some(Instant::now() - Duration::from_secs(61));
    health.stopped(Some(Fault::Exited));
    assert_eq!(health.failures, 1);
    health.allow_start("v2", false).unwrap();
    assert_eq!(health.failures, 0);
    health.stopped(Some(Fault::Start));
    health.allow_start("v2", true).unwrap();
    assert_eq!(health.snapshot().state, "idle");
}

/// 调用方放弃等待（例如取消工具任务）也必须回收在途计数。
pub(super) struct Activity {
    health: Arc<Mutex<Health>>,
    start: Instant,
}

impl Activity {
    pub(super) fn begin(health: Arc<Mutex<Health>>) -> Self {
        lock(&health).in_flight += 1;
        Self {
            health,
            start: Instant::now(),
        }
    }

    pub(super) fn failed(&self, fault: Fault) {
        lock(&self.health).last_error = Some(fault);
    }
}

impl Drop for Activity {
    fn drop(&mut self) {
        let mut health = lock(&self.health);
        health.in_flight -= 1;
        health.last_duration_ms = Some(self.start.elapsed().as_millis() as u64);
    }
}
