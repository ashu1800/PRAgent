//! 每次调用启动一个全新的 Node.js（>=20）子进程，通过一行 JSON-RPC 2.0 通信。
//!
//! 这是一个“尽力而为”的进程边界，不是系统沙箱：插件脚本仍以当前用户权限运行。
//! 因此宿主只做有界启动、最小环境、超时/取消、输出上限与错误隔离，不直接代替插件
//! 执行任何特权动作。同一用户的其它进程仍可能在摘要校验后替换文件，这一点不做隐藏。

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStderr, ChildStdout, Command};
use tokio_util::sync::CancellationToken;

use super::store::BUNDLE_FILE_NAME;
use super::PluginInvokeResult;

/// 单次调用的总超时（含 Node 探测、启动、写入、读取与退出）。
pub(crate) const INVOKE_TIMEOUT: Duration = Duration::from_secs(30);
/// 读取 stdout 的上限；超过即视为失败并终止子进程。
pub(crate) const RESPONSE_MAX_BYTES: usize = 1024 * 1024;
/// 请求行上限：含可选配置快照在内的整个 JSON 行。
pub(crate) const REQUEST_LINE_MAX_BYTES: usize = 64 * 1024;
pub(crate) const ARGS_MAX_BYTES: usize = 16 * 1024;
pub(crate) const INPUTS_MAX_COUNT: usize = 64;
pub(crate) const INPUT_KEY_MAX_CHARS: usize = 64;
pub(crate) const INPUT_VALUE_MAX_BYTES: usize = 16 * 1024;
pub(crate) const INPUTS_TOTAL_MAX_BYTES: usize = 64 * 1024;
pub(crate) const MESSAGE_MAX_BYTES: usize = 64 * 1024;

const NODE_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const STDIN_WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const EXIT_GRACE: Duration = Duration::from_secs(2);
const KILL_WAIT: Duration = Duration::from_secs(3);
const STDERR_KEEP_BYTES: usize = 4 * 1024;
const PLUGIN_ERROR_MAX_BYTES: usize = 4 * 1024;

static NODE_CACHE: OnceLock<PathBuf> = OnceLock::new();

/// 校验来自前端的调用参数，避免把超大内容写进子进程或日志。
pub(crate) fn validate_invoke_inputs(
    command: &str,
    args: &str,
    inputs: &HashMap<String, String>,
) -> Result<(), String> {
    super::manifest::validate_contribution_id("command", command)?;
    if args.len() > ARGS_MAX_BYTES {
        return Err(format!("plugin args exceed {ARGS_MAX_BYTES} bytes"));
    }
    if inputs.len() > INPUTS_MAX_COUNT {
        return Err(format!("plugin inputs exceed {INPUTS_MAX_COUNT} entries"));
    }
    let mut total = 0usize;
    for (key, value) in inputs {
        if key.is_empty() || key.chars().count() > INPUT_KEY_MAX_CHARS {
            return Err(format!(
                "plugin input key must be 1..={INPUT_KEY_MAX_CHARS} characters"
            ));
        }
        if key.chars().any(|ch| ch.is_control() || ch == ':') {
            return Err("plugin input key contains unsupported characters".to_string());
        }
        if value.len() > INPUT_VALUE_MAX_BYTES {
            return Err(format!(
                "plugin input `{key}` exceeds {INPUT_VALUE_MAX_BYTES} bytes"
            ));
        }
        total = total.saturating_add(key.len()).saturating_add(value.len());
    }
    if total > INPUTS_TOTAL_MAX_BYTES {
        return Err(format!(
            "plugin inputs exceed {INPUTS_TOTAL_MAX_BYTES} bytes in total"
        ));
    }
    Ok(())
}

/// 调用已安装插件的 `command/run`。调用方负责启用状态与摘要校验。
pub(crate) async fn invoke(
    plugin_dir: &Path,
    command: &str,
    args: &str,
    inputs: &HashMap<String, String>,
    config: Option<Value>,
    cancel: &CancellationToken,
    development: bool,
) -> Result<PluginInvokeResult, String> {
    validate_invoke_inputs(command, args, inputs)?;
    let request = build_request(command, args, inputs, config)?;
    // 总预算从探测 Node 之前开始计算，探测本身也受取消控制。
    let deadline = Instant::now() + INVOKE_TIMEOUT;
    let node = tokio::select! {
        result = resolve_node_until(deadline) => result?,
        _ = cancel.cancelled() => return Err("plugin invocation was cancelled".to_string()),
    };
    run_node(&node, plugin_dir, &request, cancel, deadline, development).await
}

#[cfg(windows)]
pub(crate) fn path_for_node(path: &Path) -> PathBuf {
    // `Path::strip_prefix` compares components, and a verbatim drive prefix (`\\?\C:`)
    // is a single prefix component, so the verbatim marker must be stripped at string level.
    const VERBATIM_PREFIX: &str = r"\\?\";
    const VERBATIM_UNC_PREFIX: &str = r"\\?\UNC\";
    let raw = path.as_os_str().to_string_lossy();
    if let Some(rest) = raw.strip_prefix(VERBATIM_UNC_PREFIX) {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = raw.strip_prefix(VERBATIM_PREFIX) {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

#[cfg(not(windows))]
pub(crate) fn path_for_node(path: &Path) -> PathBuf {
    path.to_path_buf()
}

#[cfg(windows)]
#[test]
fn converts_windows_verbatim_paths_for_node() {
    assert_eq!(
        path_for_node(Path::new(r"\\?\C:\plugins\demo")),
        PathBuf::from(r"C:\plugins\demo")
    );
    assert_eq!(
        path_for_node(Path::new(r"\\?\UNC\server\share\demo")),
        PathBuf::from(r"\\server\share\demo")
    );
}

#[cfg(not(windows))]
#[test]
fn leaves_node_paths_unchanged_on_unix() {
    let path = Path::new("/tmp/plugin");
    assert_eq!(path_for_node(path), path);
}

fn build_request(
    command: &str,
    args: &str,
    inputs: &HashMap<String, String>,
    config: Option<Value>,
) -> Result<String, String> {
    let mut payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "command/run",
        "params": {
            "command": command,
            "args": args,
            "inputs": inputs,
        }
    });
    if let Some(config) = config {
        payload["params"]["config"] = config;
    }
    let mut line = serde_json::to_string(&payload)
        .map_err(|error| format!("failed to encode plugin request: {error}"))?;
    line.push('\n');
    if line.len() > REQUEST_LINE_MAX_BYTES {
        return Err(format!(
            "plugin request exceeds the {REQUEST_LINE_MAX_BYTES} byte limit"
        ));
    }
    Ok(line)
}

async fn run_node(
    node: &Path,
    plugin_dir: &Path,
    request: &str,
    cancel: &CancellationToken,
    deadline: Instant,
    development: bool,
) -> Result<PluginInvokeResult, String> {
    if cancel.is_cancelled() {
        return Err("plugin invocation was cancelled".to_string());
    }
    let plugin_dir = path_for_node(plugin_dir);
    let bundle = PathBuf::from(BUNDLE_FILE_NAME);
    let mut command = Command::new(node);
    command
        .arg("--")
        .arg(&bundle)
        .current_dir(&plugin_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    apply_minimal_env(&mut command, node);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        // 独立进程组：超时/取消时可以连同插件脚本拉起的后代一起结束。
        command.process_group(0);
    }

    let mut child = command
        .spawn()
        .map_err(|error| format!("failed to start Node.js plugin host: {error}"))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Node.js plugin stdin unavailable".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Node.js plugin stdout unavailable".to_string())?;
    let stderr_task = child
        .stderr
        .take()
        .map(|stderr| tokio::spawn(async move { drain_stderr(stderr).await }));

    // 写 stdin 与读 stdout 并发进行：插件可以先回错误再退出，不会被写入阻塞。
    // 二者共享同一个总预算；取消时 select 立即放弃写入并进入终止流程。
    let write_future = async move {
        let result =
            match tokio::time::timeout(STDIN_WRITE_TIMEOUT, stdin.write_all(request.as_bytes()))
                .await
            {
                Ok(Ok(())) => Ok(()),
                Ok(Err(error)) => Err(format!("failed to write plugin request: {error}")),
                Err(_) => Err("timed out writing plugin request".to_string()),
            };
        let _ = stdin.shutdown().await;
        drop(stdin);
        result
    };
    let read_future = read_stdout_bounded(stdout, RESPONSE_MAX_BYTES);
    let combined = async move { tokio::join!(write_future, read_future) };
    tokio::pin!(combined);

    enum Outcome {
        Response(Result<(), String>, Result<Vec<u8>, String>),
        Cancelled,
        TimedOut,
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    let outcome = tokio::select! {
        (write_result, read_result) = &mut combined => Outcome::Response(write_result, read_result),
        _ = cancel.cancelled() => Outcome::Cancelled,
        _ = tokio::time::sleep(remaining) => Outcome::TimedOut,
    };

    let result = match outcome {
        Outcome::Response(write_result, read_result) => {
            // stdout 已 EOF；给进程一个很短的退出窗口，避免脚本写完后继续驻留。
            // 退出宽限仍受同一个 deadline 约束。
            let grace = deadline
                .saturating_duration_since(Instant::now())
                .min(EXIT_GRACE);
            let exited = if read_result.is_err() || grace.is_zero() {
                false
            } else {
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => false,
                    result = tokio::time::timeout(grace, child.wait()) => matches!(result, Ok(Ok(_))),
                }
            };
            if !exited {
                terminate(&mut child).await;
            }
            match read_result {
                Ok(bytes) => match parse_response(&bytes) {
                    Ok(result) => Ok(result),
                    Err(error) => {
                        // 不把 stderr/Node stack 透出到 IPC：可能包含密钥或控制字符。
                        let mut message = error;
                        if let Some(write_error) = write_result.err() {
                            message.push_str(&format!("; {write_error}"));
                        }
                        Err(message)
                    }
                },
                Err(error) => {
                    let mut message = error;
                    if let Some(write_error) = write_result.err() {
                        message.push_str(&format!("; {write_error}"));
                    }
                    Err(message)
                }
            }
        }
        Outcome::Cancelled => {
            terminate(&mut child).await;
            Err("plugin invocation was cancelled".to_string())
        }
        Outcome::TimedOut => {
            terminate(&mut child).await;
            Err(format!(
                "plugin invocation timed out after {} seconds",
                INVOKE_TIMEOUT.as_secs()
            ))
        }
    };
    let stderr = collect_stderr(stderr_task).await;
    log_stderr_diagnostic(&stderr);
    if cancel.is_cancelled() {
        return Err("plugin invocation was cancelled".to_string());
    }
    match result {
        Ok(mut result) => {
            if development && !stderr.trim().is_empty() {
                result.debug_log = Some(sanitize_text(&tail_text(&stderr, STDERR_KEEP_BYTES)));
            }
            Ok(result)
        }
        Err(error) if development => Ok(debug_failure(&format!(
            "{error}\n{}",
            sanitize_text(&tail_text(&stderr, STDERR_KEEP_BYTES))
        ))),
        Err(error) => Err(error),
    }
}

pub(crate) fn debug_failure(error: &str) -> PluginInvokeResult {
    PluginInvokeResult {
        debug_error: Some(sanitize_text(&tail_text(error, PLUGIN_ERROR_MAX_BYTES))),
        ..Default::default()
    }
}

/// stderr 只作为本地诊断：默认丢弃，只有显式开启调试环境变量时才写入日志，
/// 且永不拼接进 Tauri IPC 错误消息。
fn log_stderr_diagnostic(stderr: &str) {
    if stderr.is_empty() || std::env::var_os("PRAGENT_PLUGIN_DEBUG").is_none() {
        return;
    }
    tracing::info!(target: "plugins", "plugin stderr (tail): {stderr}");
}

async fn read_stdout_bounded(mut stdout: ChildStdout, max: usize) -> Result<Vec<u8>, String> {
    let mut collected = Vec::with_capacity(8 * 1024);
    let mut chunk = [0u8; 8192];
    loop {
        let read = stdout
            .read(&mut chunk)
            .await
            .map_err(|error| format!("failed to read plugin stdout: {error}"))?;
        if read == 0 {
            return Ok(collected);
        }
        if collected.len().saturating_add(read) > max {
            return Err(format!("plugin stdout exceeds the {max} byte limit"));
        }
        collected.extend_from_slice(&chunk[..read]);
    }
}

async fn drain_stderr(mut stderr: ChildStderr) -> String {
    let mut collected = Vec::with_capacity(4 * 1024);
    let mut chunk = [0u8; 4096];
    loop {
        match stderr.read(&mut chunk).await {
            Ok(0) => break,
            Ok(read) => {
                // 保留最后一段诊断，并继续读空管道，避免子进程因 stderr 写满而阻塞。
                let discard = (collected.len() + read).saturating_sub(STDERR_KEEP_BYTES);
                collected.drain(..discard);
                collected.extend_from_slice(&chunk[..read]);
            }
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&collected).into_owned()
}

async fn collect_stderr(task: Option<tokio::task::JoinHandle<String>>) -> String {
    let Some(mut task) = task else {
        return String::new();
    };
    match tokio::time::timeout(Duration::from_secs(1), &mut task).await {
        Ok(Ok(text)) => text,
        Ok(Err(_)) => String::new(),
        Err(_) => {
            task.abort();
            String::new()
        }
    }
}

fn tail_text(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.trim().to_string();
    }
    let mut start = value.len() - max_bytes;
    while start < value.len() && !value.is_char_boundary(start) {
        start += 1;
    }
    format!("…{}", value[start..].trim())
}

pub(super) async fn terminate(child: &mut Child) {
    #[cfg(windows)]
    {
        // 现有 Windows Job 帮助函数位于 bash 工具内部且不可复用；这里做尽力而为的
        // `taskkill /T`，并在下面兜底 `start_kill`。极短命进程或权限不足时可能只剩
        // 直接子进程被杀，宿主不对此宣称强保证。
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
        // 与上面的 `process_group(0)` 配合，负 PID 表示整个进程组。
        if let Some(pid) = child.id() {
            // SAFETY: 只向本次创建的子进程组发送 SIGKILL，不触碰其他进程。
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
    }
    let _ = child.start_kill();
    let _ = tokio::time::timeout(KILL_WAIT, child.wait()).await;
}

fn parse_response(bytes: &[u8]) -> Result<PluginInvokeResult, String> {
    let text = std::str::from_utf8(bytes)
        .map_err(|error| format!("plugin stdout is not UTF-8: {error}"))?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let text = text
        .strip_suffix("\r\n")
        .or_else(|| text.strip_suffix('\n'))
        .unwrap_or(text);
    if text.contains(['\r', '\n']) {
        return Err("plugin response must contain exactly one JSON line".to_string());
    }
    if text.trim_matches([' ', '\t']).is_empty() {
        return Err("plugin produced an empty response".to_string());
    }
    let value: Value = serde_json::from_str(text)
        .map_err(|error| format!("plugin response is not valid JSON: {error}"))?;
    let object = value
        .as_object()
        .ok_or_else(|| "plugin response must be a JSON object".to_string())?;
    if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Err("plugin response is not JSON-RPC 2.0".to_string());
    }
    if object.get("id").and_then(Value::as_u64) != Some(1) {
        return Err("plugin response id does not match request id 1".to_string());
    }

    if let Some(error) = object.get("error") {
        if object.contains_key("result") {
            return Err("plugin response cannot contain both `result` and `error`".to_string());
        }
        let code = error
            .get("code")
            .and_then(Value::as_i64)
            .ok_or_else(|| "plugin response error must contain an integer `code`".to_string())?;
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .ok_or_else(|| "plugin response error must contain a string `message`".to_string())?;
        let message = sanitize_text(&tail_text(message, PLUGIN_ERROR_MAX_BYTES));
        return Err(format!("plugin error: {message} (code {code})"));
    }

    let result = object
        .get("result")
        .ok_or_else(|| "plugin response is missing `result`".to_string())?;
    let result = result
        .as_object()
        .ok_or_else(|| "plugin `result` must be an object".to_string())?;

    let message = optional_string(result.get("message"), "message")?;
    let prompt = optional_string(result.get("prompt"), "prompt")?;
    let data = result.get("data").cloned();
    Ok(PluginInvokeResult {
        message,
        prompt,
        data,
        debug_log: None,
        debug_error: None,
    })
}

fn optional_string(value: Option<&Value>, field: &str) -> Result<Option<String>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    let text = value
        .as_str()
        .ok_or_else(|| format!("plugin result `{field}` must be a string"))?;
    if text.len() > MESSAGE_MAX_BYTES {
        return Err(format!(
            "plugin result `{field}` exceeds {MESSAGE_MAX_BYTES} bytes"
        ));
    }
    Ok(Some(sanitize_text(text)))
}

/// 去掉 ANSI/控制字符，避免插件文本污染终端或界面；保留换行与制表符。
pub(crate) fn sanitize_text(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        if ch == '\n' || ch == '\t' || ch == '\r' {
            out.push(ch);
        } else if ch.is_control() {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    out.trim().to_string()
}

#[cfg(test)]
async fn resolve_node() -> Result<PathBuf, String> {
    resolve_node_until(Instant::now() + NODE_PROBE_TIMEOUT).await
}

pub(crate) async fn resolve_node_until(deadline: Instant) -> Result<PathBuf, String> {
    if let Some(path) = NODE_CACHE.get() {
        return Ok(path.clone());
    }
    let mut failures = Vec::new();
    for candidate in node_candidates() {
        if !candidate.is_file() {
            continue;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("timed out probing Node.js".to_string());
        }
        match probe_node_version(&candidate, remaining).await {
            Ok(()) => {
                let _ = NODE_CACHE.set(candidate.clone());
                return Ok(candidate);
            }
            Err(error) => failures.push(error),
        }
    }
    let detail = failures.last().cloned().unwrap_or_else(|| {
        "Node.js was not found in PATH or standard install locations".to_string()
    });
    Err(format!(
        "Node.js 20 or newer is required to run plugins: {detail}"
    ))
}

async fn probe_node_version(node: &Path, budget: Duration) -> Result<(), String> {
    let mut command = Command::new(node);
    command
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    apply_minimal_env(&mut command, node);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let budget = budget.min(NODE_PROBE_TIMEOUT);
    let output = match tokio::time::timeout(budget, command.output()).await {
        Ok(Ok(output)) => output,
        Ok(Err(error)) => {
            return Err(format!(
                "failed to run `{} --version`: {error}",
                node.display()
            ))
        }
        Err(_) => {
            return Err(format!(
                "`{} --version` timed out after {} seconds",
                node.display(),
                budget.as_secs().max(1)
            ))
        }
    };
    let raw = String::from_utf8_lossy(&output.stdout);
    let raw = raw.trim();
    let major = raw
        .strip_prefix('v')
        .and_then(|rest| rest.split('.').next())
        .and_then(|major| major.parse::<u32>().ok());
    match major {
        Some(major) if major >= 20 => Ok(()),
        Some(major) => Err(format!(
            "`{}` reports Node.js {major}; version 20 or newer is required",
            node.display()
        )),
        None => Err(format!(
            "`{}` did not report a recognizable version",
            node.display()
        )),
    }
}

fn node_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            #[cfg(windows)]
            {
                candidates.push(dir.join("node.exe"));
                candidates.push(dir.join("nodejs.exe"));
            }
            #[cfg(not(windows))]
            {
                candidates.push(dir.join("node"));
                candidates.push(dir.join("nodejs"));
            }
        }
    }
    #[cfg(windows)]
    {
        if let Some(program_files) = std::env::var_os("ProgramFiles") {
            candidates.push(PathBuf::from(program_files).join("nodejs").join("node.exe"));
        }
        if let Some(program_files) = std::env::var_os("ProgramFiles(x86)") {
            candidates.push(PathBuf::from(program_files).join("nodejs").join("node.exe"));
        }
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            candidates.push(
                PathBuf::from(local_app_data)
                    .join("Programs")
                    .join("nodejs")
                    .join("node.exe"),
            );
        }
    }
    #[cfg(not(windows))]
    {
        for path in [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/usr/bin/node",
        ] {
            candidates.push(PathBuf::from(path));
        }
    }
    let mut seen = std::collections::HashSet::new();
    candidates.retain(|path| seen.insert(path.clone()));
    candidates
}

pub(crate) fn apply_minimal_env(command: &mut Command, node: &Path) {
    // 不继承调用方的 NODE_OPTIONS / NODE_PATH 等变量：插件只能看到最小运行环境。
    command.env_clear();
    let mut path_entries = Vec::new();
    if let Some(parent) = node.parent() {
        path_entries.push(parent.to_path_buf());
    }
    #[cfg(windows)]
    {
        let system_root = std::env::var_os("SystemRoot")
            .or_else(|| std::env::var_os("WINDIR"))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        path_entries.push(system_root.join("System32"));
        path_entries.push(system_root.clone());
        command.env("SystemRoot", &system_root);
        command.env("WINDIR", &system_root);
    }
    #[cfg(not(windows))]
    {
        for path in ["/usr/local/bin", "/usr/bin", "/bin"] {
            path_entries.push(PathBuf::from(path));
        }
    }
    if let Ok(path) = std::env::join_paths(path_entries) {
        command.env("PATH", path);
    }
    let temp_dir = std::env::temp_dir();
    command.env("TEMP", &temp_dir);
    command.env("TMP", &temp_dir);
    #[cfg(not(windows))]
    command.env("TMPDIR", &temp_dir);
    if let Some(home) = dirs::home_dir() {
        command.env("HOME", &home);
        command.env("USERPROFILE", &home);
    }
    command.env("NO_COLOR", OsString::from("1"));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("pragent-node-{tag}-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_bundle(dir: &Path, script: &str) {
        let mut file = std::fs::File::create(dir.join(BUNDLE_FILE_NAME)).expect("create bundle");
        file.write_all(script.as_bytes()).expect("write bundle");
    }

    fn inputs() -> HashMap<String, String> {
        HashMap::from([("name".to_string(), "world".to_string())])
    }

    #[test]
    fn validates_input_bounds() {
        assert!(validate_invoke_inputs("run", "hello", &HashMap::new()).is_ok());
        assert!(validate_invoke_inputs("UPPER", "", &HashMap::new()).is_err());
        assert!(
            validate_invoke_inputs("run", &"x".repeat(ARGS_MAX_BYTES + 1), &HashMap::new())
                .is_err()
        );
        let mut too_many = HashMap::new();
        for index in 0..=INPUTS_MAX_COUNT {
            too_many.insert(format!("k{index}"), String::new());
        }
        assert!(validate_invoke_inputs("run", "", &too_many).is_err());
        let mut huge = HashMap::new();
        huge.insert("k".to_string(), "x".repeat(INPUT_VALUE_MAX_BYTES + 1));
        assert!(validate_invoke_inputs("run", "", &huge).is_err());
    }

    #[test]
    fn parses_success_and_error_responses() {
        let success =
            br#"{"jsonrpc":"2.0","id":1,"result":{"message":"ok","prompt":"p","data":{"a":1}}}"#;
        let parsed = parse_response(success).expect("parse success");
        assert_eq!(parsed.message.as_deref(), Some("ok"));
        assert_eq!(parsed.prompt.as_deref(), Some("p"));
        assert_eq!(parsed.data, Some(json!({"a": 1})));

        let empty = br#"{"jsonrpc":"2.0","id":1,"result":{}}"#;
        assert!(parse_response(empty).is_ok());

        let error = br#"{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"bad"}}"#;
        assert!(parse_response(error).is_err());
        assert!(parse_response(br#"{"jsonrpc":"2.0","id":2,"result":{}}"#).is_err());
        assert!(parse_response(br#"{"jsonrpc":"2.0","id":1,"result":[]}"#).is_err());
    }

    #[test]
    fn accepts_one_response_with_optional_lf_or_crlf() {
        let valid = r#"{"jsonrpc":"2.0","id":1,"result":{"message":"first\nsecond"}}"#;
        for suffix in ["", "\n", "\r\n"] {
            let response = parse_response(format!("{valid}{suffix}").as_bytes()).unwrap();
            assert_eq!(response.message.as_deref(), Some("first\nsecond"));
        }
    }

    #[test]
    fn rejects_multiline_and_ambiguous_responses() {
        let valid = r#"{"jsonrpc":"2.0","id":1,"result":{}}"#;
        for malformed in [
            format!("{valid}\n\n"),
            format!("{valid}\r"),
            format!("{valid}\n{valid}\n"),
            format!("{valid}\u{a0}\n"),
            "{\n\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}".into(),
            r#"{"jsonrpc":"2.0","id":"1","result":{}}"#.into(),
        ] {
            assert!(
                parse_response(malformed.as_bytes()).is_err(),
                "{malformed:?}"
            );
        }
        for malformed in [
            br#"{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":-32603,"message":"bad"}}"#
                .as_slice(),
            br#"{"jsonrpc":"2.0","id":1,"error":null}"#.as_slice(),
            br#"{"jsonrpc":"2.0","id":1,"error":{"message":"bad"}}"#.as_slice(),
        ] {
            assert!(parse_response(malformed)
                .unwrap_err()
                .starts_with("plugin response"));
        }
    }

    #[tokio::test]
    async fn invokes_a_fixture_bundle() {
        if resolve_node().await.is_err() {
            eprintln!("skipping Node integration test: Node.js 20+ not available");
            return;
        }
        let dir = TempDir::new("invoke");
        write_bundle(
            &dir.0,
            r#"
const request = await new Promise((resolve) => {
  let body = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { body += chunk; });
  process.stdin.on('end', () => resolve(JSON.parse(body)));
});
console.log(JSON.stringify({
  jsonrpc: '2.0',
  id: request.id,
  result: {
    message: `hello ${request.params.args} ${request.params.inputs.name}`,
    data: { command: request.params.command },
  },
}));
"#,
        );
        let result = invoke(
            &dir.0,
            "greet",
            "hi",
            &inputs(),
            None,
            &CancellationToken::new(),
            false,
        )
        .await
        .expect("invoke fixture");
        assert_eq!(result.message.as_deref(), Some("hello hi world"));
        assert_eq!(result.data, Some(json!({"command": "greet"})));
    }

    #[tokio::test]
    async fn cancellation_terminates_a_hanging_bundle() {
        if resolve_node().await.is_err() {
            eprintln!("skipping Node integration test: Node.js 20+ not available");
            return;
        }
        let dir = TempDir::new("cancel");
        write_bundle(
            &dir.0,
            r#"
process.stdin.resume();
setInterval(() => {}, 1000);
"#,
        );
        let cancel = CancellationToken::new();
        let token = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            token.cancel();
        });
        let started = Instant::now();
        let error = invoke(&dir.0, "run", "", &HashMap::new(), None, &cancel, false)
            .await
            .expect_err("hanging plugin must be cancelled");
        assert!(error.contains("cancelled"), "unexpected error: {error}");
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[tokio::test]
    async fn rejects_oversized_response() {
        if resolve_node().await.is_err() {
            eprintln!("skipping Node integration test: Node.js 20+ not available");
            return;
        }
        let dir = TempDir::new("oversize");
        write_bundle(
            &dir.0,
            r#"
import { writeSync } from 'node:fs';
// 必须真正消费 stdin，否则 Node 可能带着未决 await 直接退出。
for await (const _chunk of process.stdin) { /* drain */ }
// 同步写入避免 Windows 上 process.stdout.write 后立即自然退出造成截断。
writeSync(1, 'x'.repeat(2 * 1024 * 1024));
"#,
        );
        let error = invoke(
            &dir.0,
            "run",
            "",
            &HashMap::new(),
            None,
            &CancellationToken::new(),
            false,
        )
        .await
        .expect_err("oversized stdout must fail");
        assert!(error.contains("exceeds"), "unexpected error: {error}");
    }
}
