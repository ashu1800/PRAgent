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
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use super::runtime;
use super::PluginHostShared;

/// 服务协议单行上限。会话消息等加载到插件时可能明显大于一次性命令响应。
pub(crate) const SERVICE_LINE_MAX_BYTES: usize = 16 * 1024 * 1024;
pub(crate) const SERVICE_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const STDERR_KEEP_BYTES: usize = 4 * 1024;
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const KILL_WAIT: Duration = Duration::from_secs(3);
const MAX_CONCURRENT_HOST_CALLS: usize = 8;

pub(crate) struct ServiceWorker {
    plugin_id: String,
    pub(crate) digest: String,
    pub(crate) development: bool,
    child: tokio::sync::Mutex<Child>,
    pid: u32,
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    next_id: AtomicU64,
    closed: AtomicBool,
    cancel: CancellationToken,
    host_call_permits: Arc<tokio::sync::Semaphore>,
}

impl ServiceWorker {
    pub(crate) async fn spawn(
        node: &Path,
        directory: &Path,
        plugin_id: &str,
        digest: &str,
        development: bool,
        shared: Arc<PluginHostShared>,
    ) -> Result<Arc<Self>, String> {
        let plugin_dir = runtime::path_for_node(directory);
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

        let worker = Arc::new(Self {
            plugin_id: plugin_id.to_string(),
            digest: digest.to_string(),
            development,
            pid: child.id().unwrap_or(0),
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
                // 有界读取，避免无换行输出引发 OOM；读错误时立即 fail_closed 唤醒所有等待方。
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
                            worker.fail_closed(&format!(
                                "plugin service stdout read failed: {error}"
                            ));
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
                    worker.fail_closed(&format!(
                        "plugin service line exceeds {SERVICE_LINE_MAX_BYTES} bytes"
                    ));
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
                        worker
                            .fail_closed(&format!("plugin service produced invalid JSON: {error}"));
                        let _ = worker.terminate().await;
                        return;
                    }
                };
                worker.handle_message(message, &read_shared);
            }
            if let Some(worker) = read_worker.upgrade() {
                worker.fail_closed("plugin service exited");
            }
        });

        Ok(worker)
    }

    fn handle_message(self: &Arc<Self>, message: Value, shared: &Arc<PluginHostShared>) {
        let Some(object) = message.as_object() else {
            self.fail_closed("plugin service message must be a JSON object");
            return;
        };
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
            let plugin_id = self.plugin_id.clone();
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
                let result = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return,
                    res = super::host::handle_host_call(&shared, &plugin_id, &method, params) => res,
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
        let sender = self
            .pending
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&id);
        if let Some(sender) = sender {
            let _ = sender.send(outcome);
        }
    }

    pub(crate) async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        cancel: Option<&CancellationToken>,
    ) -> Result<Value, String> {
        if self.closed.load(Ordering::SeqCst) {
            return Err("plugin service is not running".to_string());
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (sender, receiver) = oneshot::channel();
        self.pending
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(id, sender);
        let message = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        if let Err(error) = self.send_value(message).await {
            self.remove_pending(id);
            return Err(error);
        }

        let wait = async {
            match receiver.await {
                Ok(outcome) => outcome,
                Err(_) => Err("plugin service connection closed".to_string()),
            }
        };
        let result = if let Some(cancel) = cancel {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => Err("plugin request was cancelled".to_string()),
                outcome = tokio::time::timeout(timeout, wait) => match outcome {
                    Ok(result) => result,
                    Err(_) => Err(format!("plugin request `{method}` timed out")),
                },
            }
        } else {
            match tokio::time::timeout(timeout, wait).await {
                Ok(result) => result,
                Err(_) => Err(format!("plugin request `{method}` timed out")),
            }
        };
        if result.is_err() {
            self.remove_pending(id);
        }
        result
    }

    pub(crate) async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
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
        let Some(stdin) = guard.as_mut() else {
            return Err("plugin service stdin is closed".to_string());
        };
        match tokio::time::timeout(WRITE_TIMEOUT, stdin.write_all(&line)).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                return Err(format!("failed to write plugin service request: {error}"))
            }
            Err(_) => return Err("timed out writing plugin service request".to_string()),
        }
        match tokio::time::timeout(WRITE_TIMEOUT, stdin.flush()).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(error)) => Err(format!("failed to flush plugin service request: {error}")),
            Err(_) => Err("timed out flushing plugin service request".to_string()),
        }
    }

    fn remove_pending(&self, id: u64) {
        self.pending
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&id);
    }

    fn fail_closed(&self, reason: &str) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.cancel.cancel();
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        for (_, sender) in pending.drain() {
            let _ = sender.send(Err(reason.to_string()));
        }
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// 同步终止服务进程树，供禁用/卸载在删除插件目录前调用。
    pub(crate) fn terminate_blocking(&self, reason: &str) {
        self.fail_closed(reason);
        if self.pid == 0 {
            return;
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            let _ = std::process::Command::new("taskkill")
                .args(["/T", "/F", "/PID", &self.pid.to_string()])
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
                libc::kill(-(self.pid as i32), libc::SIGKILL);
            }
        }
    }

    pub(crate) async fn terminate(&self) {
        self.fail_closed("plugin service stopped");
        // 先尝试非阻塞释放 stdin，避免被挂起的 send_value 阻塞 5-10s 才杀死卡死子进程。
        if let Ok(mut stdin) = self.stdin.try_lock() {
            stdin.take();
        }
        let mut child = self.child.lock().await;
        #[cfg(windows)]
        {
            if let Some(pid) = child.id() {
                const CREATE_NO_WINDOW: u32 = 0x08000000;
                let mut killer = Command::new("taskkill");
                killer
                    .args(["/T", "/F", "/PID", &pid.to_string()])
                    .creation_flags(CREATE_NO_WINDOW)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .kill_on_drop(true);
                let _ = tokio::time::timeout(KILL_WAIT, killer.status()).await;
            }
        }
        #[cfg(unix)]
        {
            if let Some(pid) = child.id() {
                // SAFETY: 只终止本运行时创建的进程组。
                unsafe {
                    libc::kill(-(pid as i32), libc::SIGKILL);
                }
            }
        }
        let _ = child.start_kill();
        let _ = tokio::time::timeout(KILL_WAIT, child.wait()).await;
    }
}

impl Drop for ServiceWorker {
    fn drop(&mut self) {
        self.fail_closed("plugin service stopped");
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
