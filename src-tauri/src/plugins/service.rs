//! 常驻服务插件运行时：一个插件一个长期存活的 Node 进程，双向换行分隔 JSON-RPC 2.0。
//!
//! 与一次性 `runtime` 不同，这里允许宿主向插件发起请求（命令、工具、钩子、UI 调用、事件），
//! 也允许插件在处理过程中反向调用宿主能力（会话读写、LLM、UI 发布等）。stdout 仍然只承载协议，
//! stderr 仅作为诊断输出。进程边界不是安全沙箱。

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use super::health::{Activity, Fault, Health};
use super::{config, lock, manifest, runtime, PluginHostShared, PluginMeta};

/// 服务协议单行上限。会话消息等加载到插件时可能明显大于一次性命令响应。
pub(crate) const SERVICE_LINE_MAX_BYTES: usize = 16 * 1024 * 1024;
pub(crate) const SERVICE_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const STDERR_KEEP_BYTES: usize = 4 * 1024;
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const STOP_GRACE: Duration = Duration::from_millis(750);
const MAX_CONCURRENT_HOST_CALLS: usize = 8;

pub(crate) struct ServiceWorker {
    pub(super) plugin_id: String,
    pub(super) configuration: Vec<config::ConfigField>,
    permissions: Option<Vec<String>>,
    pub(crate) digest: String,
    pub(crate) development: bool,
    child: tokio::sync::Mutex<Child>,
    health: Arc<Mutex<Health>>,
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    next_id: AtomicU64,
    closed: AtomicBool,
    cancel: CancellationToken,
    host_call_permits: Arc<tokio::sync::Semaphore>,
}

/// 即使外层任务被取消，丢弃 future 时也要移除等待项，并通知服务中断对应处理器。
struct PendingRequest<'a> {
    worker: &'a Arc<ServiceWorker>,
    id: u64,
    reason: Option<&'static str>,
}

impl Drop for PendingRequest<'_> {
    fn drop(&mut self) {
        if lock(&self.worker.pending).remove(&self.id).is_none() {
            return;
        }
        if let Some(reason) = self.reason {
            let worker = Arc::clone(self.worker);
            let params = json!({"id": self.id, "reason": reason});
            // 协议控制消息不属于插件订阅事件，不受 event/notify 权限限制。
            tokio::spawn(async move {
                let _ = worker
                    .send_value(json!({
                        "jsonrpc": "2.0", "method": "$/cancelRequest", "params": params
                    }))
                    .await;
            });
        }
    }
}

impl ServiceWorker {
    pub(super) fn spawn(
        node: &Path,
        meta: PluginMeta,
        development: bool,
        shared: Arc<PluginHostShared>,
        health: Arc<Mutex<Health>>,
    ) -> Result<Arc<Self>, String> {
        let plugin_dir = runtime::path_for_node(&meta.dir);
        let mut command = Command::new(node);
        command
            .arg("--")
            .arg("bundle.mjs")
            .current_dir(&plugin_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        runtime::apply_minimal_env(&mut command, node);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        #[cfg(unix)]
        {
            command.process_group(0);
        }

        let mut child = command
            .spawn()
            .map_err(|error| format!("failed to start Node.js plugin service: {error}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Node.js plugin service stdin unavailable".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Node.js plugin service stdout unavailable".to_string())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "Node.js plugin service stderr unavailable".to_string())?;

        lock(&health).started();
        let worker = Arc::new(Self {
            plugin_id: meta.manifest.id,
            permissions: meta.manifest.permissions,
            configuration: meta.manifest.configuration,
            digest: meta.digest,
            development,
            health,
            child: tokio::sync::Mutex::new(child),
            stdin: tokio::sync::Mutex::new(Some(stdin)),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            closed: AtomicBool::new(false),
            cancel: CancellationToken::new(),
            host_call_permits: Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_HOST_CALLS)),
        });

        let stderr_worker = Arc::downgrade(&worker);
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            let mut chunk = [0u8; 4096];
            let mut collected: Vec<u8> = Vec::new();
            loop {
                match reader.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(read) => {
                        let discard = (collected.len() + read).saturating_sub(STDERR_KEEP_BYTES);
                        if discard > 0 {
                            collected.drain(..discard);
                        }
                        collected.extend_from_slice(&chunk[..read]);
                    }
                }
            }
            let text = String::from_utf8_lossy(&collected).trim().to_string();
            if !text.is_empty() && std::env::var_os("PRAGENT_PLUGIN_DEBUG").is_some() {
                let plugin_id = stderr_worker
                    .upgrade()
                    .map(|worker| worker.plugin_id.clone())
                    .unwrap_or_default();
                tracing::info!(target: "plugins", "plugin `{plugin_id}` stderr (tail): {text}");
            }
        });

        let read_worker = Arc::downgrade(&worker);
        let read_shared = Arc::clone(&shared);
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut buffer: Vec<u8> = Vec::with_capacity(8 * 1024);
            loop {
                buffer.clear();
                // 有界读取，避免无换行输出引发 OOM；读错误时立即关闭连接并唤醒等待方。
                let mut oversized = false;
                match (&mut reader)
                    .take((SERVICE_LINE_MAX_BYTES + 1) as u64)
                    .read_until(b'\n', &mut buffer)
                    .await
                {
                    Ok(0) => break,
                    Ok(read) => {
                        if read > SERVICE_LINE_MAX_BYTES || buffer.len() > SERVICE_LINE_MAX_BYTES {
                            oversized = true;
                        }
                    }
                    Err(error) => {
                        if let Some(worker) = read_worker.upgrade() {
                            worker.close(
                                Some(Fault::Transport),
                                &format!("读取插件服务输出失败：{error}"),
                            );
                            let _ = worker.terminate().await;
                        }
                        return;
                    }
                }
                if buffer.is_empty() {
                    break;
                }
                let Some(worker) = read_worker.upgrade() else {
                    break;
                };
                if oversized {
                    worker.close(Some(Fault::Protocol), "插件服务消息超过 16 MiB");
                    let _ = worker.terminate().await;
                    return;
                }
                let line = trim_line(&buffer);
                if line.is_empty() {
                    continue;
                }
                let message: Value = match serde_json::from_slice(line) {
                    Ok(value) => value,
                    Err(error) => {
                        worker.close(
                            Some(Fault::Protocol),
                            &format!("插件服务输出不是有效 JSON：{error}"),
                        );
                        let _ = worker.terminate().await;
                        return;
                    }
                };
                let Some(object) = message.as_object() else {
                    worker.close(Some(Fault::Protocol), "插件服务消息必须是 JSON 对象");
                    worker.terminate().await;
                    return;
                };
                worker.handle_message(object, &read_shared);
            }
            if let Some(worker) = read_worker.upgrade() {
                if worker.close(Some(Fault::Exited), "插件服务意外退出") {
                    worker.terminate().await;
                }
            }
        });

        Ok(worker)
    }

    fn handle_message(
        self: &Arc<Self>,
        object: &serde_json::Map<String, Value>,
        shared: &Arc<PluginHostShared>,
    ) {
        if let Some(method) = object.get("method").and_then(Value::as_str) {
            let params = object.get("params").cloned().unwrap_or(Value::Null);
            let Some(id) = object.get("id").cloned() else {
                // 插件通知（无 id）目前只记录；真正的诊断请写 stderr。
                return;
            };
            if !(id.is_u64() || id.is_i64() || id.is_string()) {
                return;
            }
            if self.is_closed() || self.cancel.is_cancelled() {
                return;
            }
            let worker = Arc::clone(self);
            let shared = Arc::clone(shared);
            let method = method.to_string();
            let cancel = self.cancel.clone();
            let permits = Arc::clone(&self.host_call_permits);
            tokio::spawn(async move {
                let _permit = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return,
                    permit = permits.acquire_owned() => match permit {
                        Ok(permit) => permit,
                        Err(_) => return,
                    },
                };
                if worker.is_closed() || cancel.is_cancelled() {
                    return;
                }
                // 在分派宿主操作前检查启动该进程的清单，直接使用 JSON-RPC 也遵循同一规则。
                if !manifest::allows(worker.permissions.as_deref(), &method) {
                    let message = format!(
                        "未声明宿主权限：{}",
                        method.chars().take(128).collect::<String>()
                    );
                    let response = json!({
                        "jsonrpc": "2.0", "id": id,
                        "error": {"code": -32003, "message": message}
                    });
                    let _ = worker.send_value(response).await;
                    return;
                }
                let result = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return,
                    res = super::host::handle_host_call(&shared, &worker, &method, params) => res,
                };
                if worker.is_closed() || cancel.is_cancelled() {
                    return;
                }
                let response = match result {
                    Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
                    Err(error) => {
                        let message: String = error.chars().take(4096).collect();
                        json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32603, "message": message}})
                    }
                };
                let _ = worker.send_value(response).await;
            });
            return;
        }

        let Some(id) = object.get("id").and_then(Value::as_u64) else {
            return;
        };
        let outcome = if let Some(error) = object.get("error") {
            let code = error.get("code").and_then(Value::as_i64).unwrap_or(-32603);
            let message = error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("plugin service error")
                .chars()
                .take(4096)
                .collect::<String>();
            Err(format!("plugin error: {message} (code {code})"))
        } else if let Some(result) = object.get("result") {
            Ok(result.clone())
        } else {
            Err("plugin service response is missing `result` or `error`".to_string())
        };
        let sender = lock(&self.pending).remove(&id);
        if let Some(sender) = sender {
            let _ = sender.send(outcome);
        }
    }

    pub(crate) async fn request(
        self: &Arc<Self>,
        method: &str,
        params: Value,
        timeout: Duration,
        cancel: Option<&CancellationToken>,
    ) -> Result<Value, String> {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err("插件请求已取消".into());
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = oneshot::channel();
        {
            let mut pending = lock(&self.pending);
            if self.is_closed() {
                return Err("插件服务已停止".into());
            }
            pending.insert(id, sender);
        }
        let activity = Activity::begin(Arc::clone(&self.health));
        let mut pending = PendingRequest {
            worker: self,
            id,
            reason: None,
        };
        self.send_value(json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params}))
            .await?;
        pending.reason = Some("cancelled");
        let cancelled = async {
            match cancel {
                Some(token) => token.cancelled().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            biased;
            _ = cancelled => Err("插件请求已取消".into()),
            reply = receiver => {
                let result = reply.map_err(|_| "插件服务连接已关闭".to_string())?;
                if result.is_err() && !self.is_closed() {
                    activity.failed(Fault::Request);
                }
                result
            },
            _ = tokio::time::sleep(timeout) => {
                pending.reason = Some("timeout");
                activity.failed(Fault::Timeout);
                Err(format!("插件请求 `{method}` 超时"))
            }
        }
    }

    /// 不走全局事件广播，配置只交给本插件，通知失败不撤销已完成的保存。
    pub(super) async fn notify_config(&self, values: &Value) {
        let params = json!({"event":"config/changed", "payload":{"config": values}});
        if let Err(error) = self.notify("event/notify", params).await {
            tracing::debug!(target: "plugins", "插件 `{}` 配置变更通知失败：{error}", self.plugin_id);
        }
    }

    pub(crate) async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        // 开发目录可能在筛选订阅者与启动服务之间完成重建，以实际启动时的清单为准。
        if !manifest::allows(self.permissions.as_deref(), method) {
            return Ok(());
        }
        if self.closed.load(Ordering::SeqCst) {
            return Err("plugin service is not running".to_string());
        }
        let message = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        self.send_value(message).await
    }

    async fn send_value(&self, value: Value) -> Result<(), String> {
        let mut line = serde_json::to_vec(&value)
            .map_err(|error| format!("failed to encode plugin service message: {error}"))?;
        if line.len() + 1 > SERVICE_LINE_MAX_BYTES {
            return Err(format!(
                "plugin service message exceeds {SERVICE_LINE_MAX_BYTES} bytes"
            ));
        }
        line.push(b'\n');
        let mut guard = self.stdin.lock().await;
        // 持有完整帧的写端；写入途中任务若被丢弃，关闭管道，不再把下一帧拼到半行后。
        let mut stdin = guard.take().ok_or("插件服务输入已关闭")?;
        let write = async {
            stdin.write_all(&line).await?;
            stdin.flush().await
        };
        let error = match tokio::time::timeout(WRITE_TIMEOUT, write).await {
            Ok(Ok(())) => {
                if !self.is_closed() {
                    *guard = Some(stdin);
                }
                return Ok(());
            }
            Ok(Err(error)) => format!("写入插件服务失败：{error}"),
            Err(_) => "写入插件服务超时".to_string(),
        };
        drop(guard);
        drop(stdin);
        if self.close(Some(Fault::Transport), &error) {
            self.terminate().await;
        }
        Err(error)
    }

    /// 同一个进程只结算一次；主动停用不算故障，后续 EOF 也不再记一次崩溃。
    fn close(&self, fault: Option<Fault>, reason: &str) -> bool {
        {
            let mut health = lock(&self.health);
            if self.closed.swap(true, Ordering::SeqCst) {
                return false;
            }
            health.stopped(fault);
        }
        self.cancel.cancel();
        if let Ok(mut stdin) = self.stdin.try_lock() {
            stdin.take();
        }
        for (_, sender) in lock(&self.pending).drain() {
            let _ = sender.send(Err(reason.to_string()));
        }
        true
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// 禁用/卸载运行在阻塞线程，先让 SDK 收到 EOF 并执行 deactivate，再清理卡住的进程。
    pub(super) fn terminate_blocking(&self) {
        self.close(None, "插件服务已停止");
        let Ok(mut child) = self.child.try_lock() else {
            return;
        };
        let deadline = Instant::now() + STOP_GRACE;
        while matches!(child.try_wait(), Ok(None)) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        let Some(pid) = child.id() else { return };
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            let _ = std::process::Command::new("taskkill")
                .args(["/T", "/F", "/PID", &pid.to_string()])
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        #[cfg(unix)]
        {
            // SAFETY: 只终止本运行时创建的进程组。
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
        let _ = child.start_kill();
    }

    pub(super) async fn terminate(&self) {
        let graceful = self.close(None, "插件服务已停止");
        let mut child = self.child.lock().await;
        if graceful
            && matches!(
                tokio::time::timeout(STOP_GRACE, child.wait()).await,
                Ok(Ok(_))
            )
        {
            return;
        }
        runtime::terminate(&mut child).await;
    }
}

impl Drop for ServiceWorker {
    fn drop(&mut self) {
        self.close(None, "插件服务已停止");
    }
}

fn trim_line(bytes: &[u8]) -> &[u8] {
    let mut slice = bytes;
    if slice.ends_with(b"\n") {
        slice = &slice[..slice.len() - 1];
    }
    if slice.ends_with(b"\r") {
        slice = &slice[..slice.len() - 1];
    }
    slice
}
