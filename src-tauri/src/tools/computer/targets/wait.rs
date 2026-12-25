//! 等待完全在 REPL 工作线程的只读查询路径内运行，不重复向 JS 传输中间值。
use super::Query;
use serde_json::Value;
use std::time::{Duration, Instant};

const TIMEOUT: &str =
    "Timed out waiting for element; inspect the current state before any further input.";

struct Timing {
    timeout: Duration,
    interval: Duration,
    stable: Duration,
}

impl Timing {
    fn parse(options: &Value) -> Result<Self, String> {
        let millis = |key: &str, default: u64| match options.get(key) {
            None => Ok(Duration::from_millis(default)),
            Some(v) => v
                .as_u64()
                .map(Duration::from_millis)
                .ok_or("INVALID_SELECTOR: wait times must be non-negative integer milliseconds"),
        };
        let timeout =
            millis("timeoutMs", 10000)?.clamp(Duration::from_millis(100), Duration::from_secs(60));
        let interval =
            millis("intervalMs", 250)?.clamp(Duration::from_millis(50), Duration::from_secs(2));
        let stable = millis("stableMs", 0)?;
        if stable >= timeout {
            return Err("INVALID_SELECTOR: stableMs must be shorter than timeoutMs".into());
        }
        Ok(Self {
            timeout,
            interval,
            stable,
        })
    }
}

pub(in crate::tools::computer) fn run_query(
    params: &Value,
    stopped: impl Fn() -> bool,
    scan: impl FnMut(&Query) -> Result<Value, String>,
) -> Result<Value, String> {
    let start = Instant::now();
    poll(
        params,
        stopped,
        scan,
        || start.elapsed(),
        std::thread::sleep,
    )
}

// 测试可注入单调时钟，验证整组重排、超时、慢扫描和取消，不依赖机器调度。
pub(super) fn poll(
    params: &Value,
    stopped: impl Fn() -> bool,
    mut scan: impl FnMut(&Query) -> Result<Value, String>,
    elapsed: impl Fn() -> Duration,
    sleep: impl Fn(Duration),
) -> Result<Value, String> {
    let query = Query::parse(params)?;
    let timing = params.get("wait").map(Timing::parse).transpose()?;
    if timing.is_some() && query.limit.is_some() {
        return Err("INVALID_SELECTOR: waits require unique selectors".into());
    }
    let check = || {
        if stopped() {
            return Err("cancelled or timed out");
        }
        let now = elapsed();
        if timing.as_ref().is_some_and(|t| now >= t.timeout) {
            return Err(TIMEOUT);
        }
        Ok(now)
    };
    let mut candidate = None;
    let mut since = Duration::ZERO;
    loop {
        check()?;
        let snapshot = scan(&query)?;
        if snapshot["window"] != params["window"] {
            return Err(super::STALE.into());
        }
        let hits = query.collect(&snapshot)?;
        let now = check()?;
        let Some(t) = &timing else { return Ok(hits) };
        let mut delay = t.interval;
        if hits.as_array().is_some_and(|items| !items.is_empty()) {
            // 相等比较覆盖整组的顺序、路径、位置、可用性与读到的字段值。只保留上一轮，不累计历史。
            if candidate.as_ref() != Some(&hits) {
                since = now;
            }
            let remaining = t.stable.saturating_sub(now - since);
            if remaining.is_zero() {
                return Ok(hits);
            }
            delay = delay.min(remaining);
            candidate = Some(hits);
        } else {
            candidate = None;
        }
        // 每轮重新验证窗口；间隔中尽快响应取消，不能在最后一次慢查询超时后返回成功。
        let wake = (now + delay).min(t.timeout);
        loop {
            let remaining = wake.saturating_sub(check()?);
            if remaining.is_zero() {
                break;
            }
            sleep(remaining.min(Duration::from_millis(40)));
        }
    }
}

#[cfg(test)]
mod tests;
