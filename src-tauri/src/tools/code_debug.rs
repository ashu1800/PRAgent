//! 本机 Python 单次断点调试：通过 debugpy 的真实 DAP stdio 运行工作区内脚本，
//! 命中指定断点后只读取有限调用栈与栈顶帧局部变量，随后立即终止整棵调试进程树。
use std::collections::VecDeque;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio_util::sync::CancellationToken;

use super::{AgentTool, ToolContext, ToolExecutionOutput};
use crate::config::{paths::PiPaths, project_trust::ProjectTrust};
use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::workspace::{ensure_within_workspace, format_display_path};

pub(crate) const NAME: &str = "code_debug";

const DEBUG_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_FRAMES: usize = 12;
const MAX_LOCALS: usize = 50;
const MAX_NAME_BYTES: usize = 120;
const MAX_TYPE_BYTES: usize = 80;
const MAX_VALUE_BYTES: usize = 240;
const MAX_OUTPUT_TAIL_BYTES: usize = 1024;
const MAX_DAP_MESSAGE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    path: String,
    line: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DebugOutput {
    status: &'static str,
    reason: &'static str,
    path: String,
    line: u32,
    column: u32,
    frames: Vec<DebugFrame>,
    frames_truncated: bool,
    locals: Vec<DebugLocal>,
    locals_truncated: bool,
}

#[derive(Serialize)]
struct DebugFrame {
    function: String,
    path: Option<String>,
    line: u32,
    column: u32,
}

#[derive(Serialize)]
struct DebugLocal {
    name: String,
    #[serde(rename = "type")]
    kind: String,
    value: String,
}

pub(crate) struct CodeDebugTool(pub PiPaths);

/// 工作区相对的 .py 路径；解析后仍须位于工作区内且不跨入嵌套 Git 仓库。
fn relative(path: &str) -> AppResult<String> {
    let file = Path::new(path);
    if path.trim().is_empty()
        || file
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(AppError::InvalidArg(
            "请提供工作区内的相对路径，不允许越界或 ..。".into(),
        ));
    }
    if file.extension().and_then(|extension| extension.to_str()) != Some("py") {
        return Err(AppError::InvalidArg(
            "调试仅支持工作区内的 .py Python 脚本。".into(),
        ));
    }
    Ok(path.replace(std::path::MAIN_SEPARATOR, "/"))
}

/// 只从工作区外的 PATH 目录解析本机 Python。
fn find_python(project: &Path) -> Option<PathBuf> {
    use crate::workspace::path_program;
    #[cfg(unix)]
    if let Some(python) = path_program("python3", project) {
        return Some(python);
    }
    path_program("python", project)
}

/// PRAGENT_DEBUGPY 必须显式指向工作区外已安装的 debugpy 包目录本身。
fn debugpy_dir(project: &Path) -> AppResult<PathBuf> {
    let raw = std::env::var_os("PRAGENT_DEBUGPY").ok_or_else(|| {
        AppError::Tool(
            "未配置 PRAGENT_DEBUGPY。请将环境变量指向工作区外已安装的本机 debugpy 包目录绝对路径（例如 VS Code 扩展 ms-python.debugpy-*/bundled/libs/debugpy）；不会自动安装或联网下载。".into(),
        )
    })?;
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err(AppError::Tool("PRAGENT_DEBUGPY 必须是绝对路径。".into()));
    }
    let dir = path
        .canonicalize()
        .ok()
        .filter(|dir| dir.is_dir())
        .ok_or_else(|| AppError::Tool("PRAGENT_DEBUGPY 指向的 debugpy 目录不存在。".into()))?;
    if dir.starts_with(project) {
        return Err(AppError::Tool("PRAGENT_DEBUGPY 必须位于工作区外。".into()));
    }
    if !dir.join("adapter").join("__main__.py").is_file() || !dir.join("__init__.py").is_file() {
        return Err(AppError::Tool(
            "PRAGENT_DEBUGPY 应指向 debugpy 包目录本身（包含 __init__.py 与 adapter/__main__.py）。"
                .into(),
        ));
    }
    Ok(dir)
}

pub(crate) fn python_available(project: &Path) -> bool {
    find_python(project).is_some()
}

pub(crate) fn debugpy_available(project: &Path) -> bool {
    debugpy_dir(project).is_ok()
}

fn bounded(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let prefix = crate::tools::truncate_utf8_prefix(text, max_bytes);
    (format!("{prefix}…"), true)
}

fn workspace_relative(root: &Path, raw: &str) -> Option<String> {
    let file = Path::new(raw).canonicalize().ok()?;
    let relative = file.strip_prefix(root).ok()?;
    if relative.as_os_str().is_empty() {
        return None;
    }
    Some(
        relative
            .iter()
            .map(|part| part.to_str())
            .collect::<Option<Vec<_>>>()?
            .join("/"),
    )
}

fn dap_position(value: Option<u64>) -> u32 {
    value
        .and_then(|position| u32::try_from(position).ok())
        .filter(|position| *position > 0)
        .unwrap_or(1)
}

/// 子进程树隔离：Windows 使用与 bash 相同的 Job Object（关闭句柄即杀掉全部后代），
/// Unix 使用独立进程组；Drop 时同步兜底，异步清理还会等待子进程退出。
struct DebugProcess {
    child: Child,
    #[cfg(windows)]
    job: super::bash::win_job::Job,
    #[cfg(unix)]
    pgid: Option<i32>,
}

impl DebugProcess {
    fn new(child: Child) -> AppResult<Self> {
        // 此时还没有发送 launch，不能隔离进程树就停止适配器，不启动脚本。
        #[cfg(windows)]
        let job = super::bash::win_job::Job::new()
            .filter(|job| child.id().is_some_and(|pid| job.assign(pid)))
            .ok_or_else(|| AppError::Tool("无法隔离调试进程树，未运行脚本。".into()))?;
        #[cfg(unix)]
        let pgid = child.id().and_then(|pid| i32::try_from(pid).ok());
        Ok(Self {
            child,
            #[cfg(windows)]
            job,
            #[cfg(unix)]
            pgid,
        })
    }

    fn terminate(&mut self) {
        #[cfg(windows)]
        self.job.terminate();
        #[cfg(unix)]
        if let Some(pgid) = self.pgid.take().filter(|pgid| *pgid > 0) {
            // SAFETY: 向本工具刚创建的子进程组发送 SIGKILL，不会命中自身进程组。
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
            }
        }
    }

    async fn kill(&mut self) {
        self.terminate();
        let _ = self.child.kill().await;
    }
}

impl Drop for DebugProcess {
    fn drop(&mut self) {
        self.terminate();
    }
}

fn check_response(message: &Value) -> AppResult<()> {
    if message["type"].as_str() != Some("response") || message["success"].as_bool() == Some(true) {
        return Ok(());
    }
    let command = message["command"].as_str().unwrap_or("request");
    let detail = message["message"]
        .as_str()
        .filter(|text| !text.trim().is_empty())
        .or_else(|| message["body"]["error"]["format"].as_str())
        .unwrap_or("未知错误");
    Err(AppError::Tool(format!(
        "debugpy {command} 请求失败：{detail}"
    )))
}

struct DapClient {
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    seq: u64,
    events: VecDeque<Value>,
    output: String,
}

impl DapClient {
    async fn send(&mut self, command: &str, arguments: Value) -> AppResult<u64> {
        self.seq += 1;
        let seq = self.seq;
        let message = json!({
            "seq": seq,
            "type": "request",
            "command": command,
            "arguments": arguments
        });
        let body = serde_json::to_vec(&message)?;
        let header = format!("Content-Length: {}\r\n\r\n", body.len());
        self.stdin.write_all(header.as_bytes()).await?;
        self.stdin.write_all(&body).await?;
        self.stdin.flush().await?;
        Ok(seq)
    }

    async fn read_message(&mut self) -> AppResult<Value> {
        let mut content_length = None;
        loop {
            let mut line = Vec::new();
            if self.stdout.read_until(b'\n', &mut line).await? == 0 {
                return Err(AppError::Tool(
                    "debugpy 适配器已退出，未返回 DAP 响应。".into(),
                ));
            }
            let text = String::from_utf8_lossy(&line);
            let trimmed = text.trim_end_matches(['\r', '\n']);
            if trimmed.is_empty() {
                break;
            }
            if let Some((key, value)) = trimmed.split_once(':') {
                if key.trim().eq_ignore_ascii_case("content-length") {
                    content_length = value.trim().parse::<usize>().ok();
                }
            }
        }
        let length = content_length
            .filter(|length| *length <= MAX_DAP_MESSAGE_BYTES)
            .ok_or_else(|| AppError::Tool("debugpy 返回了无效或过大的 DAP 消息。".into()))?;
        let mut body = vec![0u8; length];
        self.stdout
            .read_exact(&mut body)
            .await
            .map_err(|error| AppError::Tool(format!("读取 debugpy 的 DAP 消息失败：{error}")))?;
        serde_json::from_slice(&body)
            .map_err(|error| AppError::Tool(format!("无法解析 debugpy 的 DAP 消息：{error}")))
    }

    async fn response(&mut self, seq: u64) -> AppResult<Value> {
        loop {
            let message = self.read_message().await?;
            check_response(&message)?;
            if message["type"].as_str() == Some("response")
                && message["request_seq"].as_u64() == Some(seq)
            {
                return Ok(message["body"].clone());
            }
            if message["type"] == "event" {
                match message["event"].as_str() {
                    Some("output") => self.record_output(&message),
                    Some("initialized" | "stopped" | "exited" | "terminated")
                        if self.events.len() < 8 =>
                    {
                        self.events.push_back(message)
                    }
                    _ => {}
                }
            }
        }
    }

    fn handle_event(&mut self, message: Value, names: &[&str]) -> Option<Value> {
        if message["event"]
            .as_str()
            .is_some_and(|name| names.contains(&name))
        {
            return Some(message);
        }
        if message["event"].as_str() == Some("output") {
            self.record_output(&message);
        }
        None
    }

    async fn next_event(&mut self, names: &[&str]) -> AppResult<Value> {
        loop {
            if let Some(message) = self.events.pop_front() {
                if let Some(event) = self.handle_event(message, names) {
                    return Ok(event);
                }
                continue;
            }
            let message = self.read_message().await?;
            check_response(&message)?;
            if message["type"].as_str() == Some("event") {
                if let Some(event) = self.handle_event(message, names) {
                    return Ok(event);
                }
            }
        }
    }

    fn record_output(&mut self, message: &Value) {
        let category = message["body"]["category"].as_str();
        let Some(text) = message["body"]["output"]
            .as_str()
            .filter(|_| matches!(category, Some("stdout" | "stderr")))
        else {
            return;
        };
        self.output.push_str(text);
        if self.output.len() > MAX_OUTPUT_TAIL_BYTES {
            let tail =
                crate::tools::truncate_utf8_suffix(&self.output, MAX_OUTPUT_TAIL_BYTES).to_string();
            self.output = tail;
        }
    }

    fn output_hint(&self) -> String {
        let output = self.output.trim();
        if output.is_empty() {
            String::new()
        } else {
            format!("\n程序输出：{output}")
        }
    }
}

async fn debug_at_breakpoint(
    client: &mut DapClient,
    root: &Path,
    relative_path: &str,
    file: &Path,
    python: &Path,
    line: u32,
) -> AppResult<DebugOutput> {
    let program = format_display_path(file);
    let init = client
        .send(
            "initialize",
            json!({
                "clientID": "pragent",
                "adapterID": "debugpy",
                "linesStartAt1": true,
                "columnsStartAt1": true,
                "pathFormat": "path"
            }),
        )
        .await?;
    client.response(init).await?;

    // launch 的全部字段由工具固定；不传用户参数、模块、内联代码或远程端点。
    client
        .send(
            "launch",
            json!({
                "name": "PRAgent code_debug",
                "type": "debugpy",
                "request": "launch",
                "program": program,
                "cwd": format_display_path(root),
                "python": [format_display_path(python)],
                "console": "internalConsole",
                "justMyCode": true,
                "stopOnEntry": false,
                "redirectOutput": true
            }),
        )
        .await?;
    client.next_event(&["initialized"]).await?;

    let breakpoints = client
        .send(
            "setBreakpoints",
            json!({
                "source": {"path": program},
                "breakpoints": [{"line": line}]
            }),
        )
        .await?;
    let response = client.response(breakpoints).await?;
    let breakpoint = response["breakpoints"]
        .as_array()
        .and_then(|items| items.first());
    let verified = breakpoint.and_then(|item| item["verified"].as_bool()) == Some(true);
    let resolved_line = breakpoint.and_then(|item| item["line"].as_u64());
    if !verified {
        return Err(AppError::Tool(format!(
            "第 {line} 行断点未生效，请确认该行是脚本中的可执行代码。"
        )));
    }
    if let Some(resolved) = resolved_line.filter(|resolved| *resolved != u64::from(line)) {
        return Err(AppError::Tool(format!(
            "第 {line} 行不是可执行代码，debugpy 会把断点对齐到第 {resolved} 行；请改用可执行行号。"
        )));
    }

    let done = client.send("configurationDone", json!({})).await?;
    client.response(done).await?;

    let stop = client
        .next_event(&["stopped", "exited", "terminated"])
        .await?;
    if stop["event"].as_str() != Some("stopped") {
        return Err(AppError::Tool(format!(
            "脚本在到达第 {line} 行断点前已结束，未命中任何断点。{}",
            client.output_hint()
        )));
    }
    let reason = stop["body"]["reason"].as_str().unwrap_or("unknown");
    if reason != "breakpoint" {
        return Err(AppError::Tool(format!(
            "脚本在第 {line} 行断点前暂停，暂停原因不是断点（{reason}）。{}",
            client.output_hint()
        )));
    }

    let thread_id = stop["body"]["threadId"].as_u64().unwrap_or(1);
    let trace = client
        .send(
            "stackTrace",
            json!({"threadId": thread_id, "startFrame": 0, "levels": MAX_FRAMES}),
        )
        .await?;
    let trace = client.response(trace).await?;
    let raw_frames = trace["stackFrames"].as_array().cloned().unwrap_or_default();
    if raw_frames.is_empty() {
        return Err(AppError::Tool("断点处没有可用的调用栈帧。".into()));
    }
    let total_frames = trace["totalFrames"]
        .as_u64()
        .unwrap_or(raw_frames.len() as u64);
    let frames_truncated = total_frames > raw_frames.len() as u64
        || (trace["totalFrames"].is_null() && raw_frames.len() >= MAX_FRAMES);
    let mut frames = Vec::with_capacity(raw_frames.len().min(MAX_FRAMES));
    for raw in raw_frames.iter().take(MAX_FRAMES) {
        let (function, _) = bounded(
            raw["name"].as_str().unwrap_or("<anonymous>"),
            MAX_NAME_BYTES,
        );
        frames.push(DebugFrame {
            function,
            path: raw["source"]["path"]
                .as_str()
                .and_then(|path| workspace_relative(root, path)),
            line: dap_position(raw["line"].as_u64()),
            column: dap_position(raw["column"].as_u64()),
        });
    }
    let top_path = frames[0].path.as_deref();
    if top_path != Some(relative_path) || raw_frames[0]["line"].as_u64() != Some(u64::from(line)) {
        return Err(AppError::Tool(
            "实际暂停位置与指定文件及断点不符，未读取局部变量。".into(),
        ));
    }
    let top_column = frames[0].column;

    let frame_id = raw_frames[0]["id"]
        .as_u64()
        .ok_or_else(|| AppError::Tool("调试栈顶帧缺少标识，无法读取局部变量。".into()))?;
    let scopes = client.send("scopes", json!({"frameId": frame_id})).await?;
    let scopes = client.response(scopes).await?;
    let locals_reference = scopes["scopes"]
        .as_array()
        .and_then(|scopes| {
            scopes.iter().find(|scope| {
                scope["presentationHint"].as_str() == Some("locals")
                    || scope["name"]
                        .as_str()
                        .is_some_and(|name| name.eq_ignore_ascii_case("locals"))
            })
        })
        .and_then(|scope| scope["variablesReference"].as_u64())
        .unwrap_or(0);
    let mut locals = Vec::new();
    let mut locals_truncated = false;
    if locals_reference > 0 {
        let variables = client
            .send("variables", json!({"variablesReference": locals_reference}))
            .await?;
        let variables = client.response(variables).await?;
        let raw_variables = variables["variables"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        for raw in &raw_variables {
            let Some(name) = raw["name"].as_str() else {
                continue;
            };
            let kind = raw["type"].as_str().unwrap_or_default();
            let value = raw["value"].as_str().unwrap_or_default();
            // debugpy 在模块级 Locals 中附带空值的伪变量容器，不是真实局部变量。
            if matches!(name, "special variables" | "function variables")
                && kind.is_empty()
                && value.is_empty()
            {
                continue;
            }
            if locals.len() >= MAX_LOCALS {
                locals_truncated = true;
                break;
            }
            let (name, cut) = bounded(name, MAX_NAME_BYTES);
            locals_truncated |= cut;
            let (kind, cut) = bounded(kind, MAX_TYPE_BYTES);
            locals_truncated |= cut;
            let (value, cut) = bounded(value, MAX_VALUE_BYTES);
            locals_truncated |= cut;
            locals.push(DebugLocal { name, kind, value });
        }
    }

    Ok(DebugOutput {
        status: "stopped",
        reason: "breakpoint",
        path: relative_path.to_owned(),
        line,
        column: top_column,
        frames,
        frames_truncated,
        locals,
        locals_truncated,
    })
}

impl CodeDebugTool {
    async fn run(
        &self,
        args: Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }
        if ctx.strict_workspace_reads || !ctx.allow_outside_workspace {
            return Err(AppError::Tool(
                "调试仅限本地完全权限主会话（会实际执行项目代码，非沙箱）。".into(),
            ));
        }
        let request: Request = serde_json::from_value(args).map_err(|error| {
            AppError::InvalidArg(format!("调试参数无效（仅支持 path 和 line）：{error}"))
        })?;
        if request.line == 0 {
            return Err(AppError::InvalidArg(
                "line 必须是从 1 开始的正整数。".into(),
            ));
        }
        let trust = ProjectTrust::inspect(&self.0, &ctx.cwd)?;
        let project = trust
            .trusted_root()
            .ok_or_else(|| AppError::Tool("项目未获信任，无法运行调试。".into()))?;
        let root = ensure_within_workspace(project, &ctx.cwd)?;
        let relative_path = relative(&request.path)?;
        let file = ensure_within_workspace(&root, &root.join(&relative_path))?;
        if !file.is_file() || file.extension().is_none_or(|ext| ext != "py") {
            return Err(AppError::NotFound(format!(
                "调试脚本不存在：{relative_path}"
            )));
        }
        if file
            .ancestors()
            .skip(1)
            .take_while(|dir| *dir != root.as_path())
            .any(|dir| dir.join(".git").exists())
        {
            return Err(AppError::Tool("调试不能跨入嵌套 Git 仓库。".into()));
        }
        let python = find_python(project).ok_or_else(|| {
            AppError::Tool("未找到工作区外的本机 Python，请检查 PATH 中的 python3/python。".into())
        })?;
        let debugpy = debugpy_dir(project)?;

        let mut command = Command::new(&python);
        command
            .arg(format_display_path(&debugpy.join("adapter")))
            .current_dir(&root)
            .env("PYTHONUNBUFFERED", "1")
            .env("PYTHONIOENCODING", "utf-8")
            .env("PYTHONDONTWRITEBYTECODE", "1")
            .env_remove("PYTHONPATH")
            .env_remove("PYTHONHOME")
            .env_remove("PYTHONSTARTUP")
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        super::bash::sanitize_child_env(&mut command);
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
            .map_err(|error| AppError::Tool(format!("无法启动本机 Python 调试适配器：{error}")))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| AppError::Tool("调试适配器 stdin 不可用。".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| AppError::Tool("调试适配器 stdout 不可用。".into()))?;
        let mut process = DebugProcess::new(child)?;
        let mut client = DapClient {
            stdin,
            stdout: BufReader::new(stdout),
            seq: 0,
            events: VecDeque::new(),
            output: String::new(),
        };
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(AppError::Aborted),
            result = tokio::time::timeout(
                DEBUG_TIMEOUT,
                debug_at_breakpoint(&mut client, &root, &relative_path, &file, &python, request.line),
            ) => result.unwrap_or_else(|_| {
                Err(AppError::Tool(format!(
                    "调试超过 {} 秒，已终止调试进程。",
                    DEBUG_TIMEOUT.as_secs()
                )))
            }),
        };
        // Unix 的 debugpy 启动器会给脚本单建进程组，先通知它终止脚本，再回收适配器。
        #[cfg(unix)]
        let _ = tokio::time::timeout(Duration::from_millis(500), async {
            let seq = client
                .send("disconnect", json!({"terminateDebuggee":true}))
                .await?;
            client.response(seq).await
        })
        .await;
        process.kill().await;
        let output = result?;
        let body = serde_json::to_value(&output)?;
        Ok(ToolExecutionOutput::json(&body, None))
    }
}

#[async_trait]
impl AgentTool for CodeDebugTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: NAME.into(),
            description: "本机 Python 单次断点调试：用本机 Python 实际执行工作区内的 .py 脚本（会运行项目代码，不是沙箱），到指定行断点后返回有限调用栈（最多 12 帧）与栈顶帧局部变量（最多 50 项），并立即终止调试进程。仅接受工作区相对 path 和从 1 开始的 line；不支持 attach、远程、脚本参数、求值或自定义命令。仅限完全权限主会话与已信任工作区；Python 需位于工作区外的 PATH，PRAGENT_DEBUGPY 必须指向工作区外本机 debugpy 包目录；不会自动安装或联网下载。".into(),
            parameters: json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["path", "line"],
                "properties": {
                    "path": {"type": "string", "description": "工作区内相对 .py 文件路径"},
                    "line": {"type": "integer", "minimum": 1, "description": "断点行号（从 1 开始）"}
                }
            }),
        }
    }

    async fn execute(
        &self,
        args: Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        match self.run(args, ctx, cancel).await {
            Err(AppError::Aborted) => Err(AppError::Aborted),
            Err(error) => Ok(ToolExecutionOutput::error(format!("调试失败：{error}"))),
            result => result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempWorkspace {
        root: PathBuf,
        workspace: PathBuf,
        paths: PiPaths,
    }

    impl TempWorkspace {
        fn new(files: &[(&str, &str)]) -> Self {
            let root = std::env::temp_dir().join(format!("pragent-debug-{}", uuid::Uuid::new_v4()));
            let workspace = root.join("workspace");
            std::fs::create_dir_all(&workspace).unwrap();
            for (path, text) in files {
                let target = workspace.join(path);
                if let Some(parent) = target.parent() {
                    std::fs::create_dir_all(parent).unwrap();
                }
                std::fs::write(target, text).unwrap();
            }
            let paths = PiPaths::resolve_with_dir(Some(&root.join("agent")));
            Self {
                root,
                workspace,
                paths,
            }
        }

        fn context(&self) -> ToolContext {
            ToolContext {
                cwd: self.workspace.clone(),
                allow_outside_workspace: true,
                ..Default::default()
            }
        }
    }

    impl Drop for TempWorkspace {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn output_text(output: &ToolExecutionOutput) -> &str {
        match output.content.first() {
            Some(crate::llm::ToolResultContentPart::Text { text }) => text.as_str(),
            _ => panic!("工具结果缺少文本内容"),
        }
    }

    #[tokio::test]
    async fn rejects_invalid_arguments_paths_and_permission_modes() {
        let fixture = TempWorkspace::new(&[
            ("app.py", "value = 1\n"),
            ("nested/app.py", "value = 1\n"),
            ("notes.txt", "value = 1\n"),
        ]);
        std::fs::create_dir_all(fixture.workspace.join("nested/.git")).unwrap();
        std::fs::write(fixture.root.join("outside.py"), "value = 1\n").unwrap();
        let tool = CodeDebugTool(fixture.paths.clone());
        let absolute = fixture
            .workspace
            .join("app.py")
            .to_string_lossy()
            .into_owned();
        let cases = vec![
            json!({"path": "app.py", "line": 1, "attach": true}),
            json!({"path": "app.py", "line": 1, "args": ["--flag"]}),
            json!({"path": "app.py", "line": 1, "evaluate": "1 + 1"}),
            json!({"path": "app.py", "line": 0}),
            json!({"path": "../outside.py", "line": 1}),
            json!({"path": "nested/app.py", "line": 1}),
            json!({"path": "notes.txt", "line": 1}),
            json!({"path": "missing.py", "line": 1}),
            json!({"path": absolute, "line": 1}),
        ];
        for args in cases {
            let output = tool
                .execute(args.clone(), &fixture.context(), CancellationToken::new())
                .await
                .unwrap();
            assert!(output.is_error, "应拒绝参数 {args}");
            assert!(output_text(&output).starts_with("调试失败："));
        }

        let denied = tool
            .execute(
                json!({"path": "app.py", "line": 1}),
                &ToolContext {
                    cwd: fixture.workspace.clone(),
                    ..Default::default()
                },
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(denied.is_error);
        assert!(output_text(&denied).contains("完全权限"));

        let strict = tool
            .execute(
                json!({"path": "app.py", "line": 1}),
                &ToolContext {
                    cwd: fixture.workspace.clone(),
                    allow_outside_workspace: true,
                    strict_workspace_reads: true,
                    ..Default::default()
                },
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(strict.is_error);

        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let aborted = tool
            .execute(
                json!({"path": "app.py", "line": 1}),
                &fixture.context(),
                cancelled,
            )
            .await;
        assert!(matches!(aborted, Err(AppError::Aborted)));
    }

    #[tokio::test]
    #[ignore = "需要通过 PRAGENT_DEBUGPY 指定工作区外的本机 debugpy"]
    async fn stops_at_breakpoint_and_reports_bounded_stack_and_locals() {
        let fixture = TempWorkspace::new(&[(
            "app.py",
            "def add(a, b):\n    total = a + b\n    return total\n\ndef unused():\n    hidden = 1\n\ntry:\n    print(add(2, 3))\nfinally:\n    from pathlib import Path\n    Path('after.txt').write_text('continued', encoding='utf-8')\n",
        )]);
        let tool = CodeDebugTool(fixture.paths.clone());
        let output = tool
            .execute(
                json!({"path": "app.py", "line": 3}),
                &fixture.context(),
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!output.is_error, "{}", output_text(&output));
        let data: Value = serde_json::from_str(output_text(&output)).unwrap();
        assert_eq!(data["status"], "stopped");
        assert_eq!(data["reason"], "breakpoint");
        assert_eq!(data["path"], "app.py");
        assert_eq!(data["line"], 3);
        assert_eq!(data["frames"][0]["function"], "add");
        assert_eq!(data["frames"][0]["path"], "app.py");
        assert_eq!(data["frames"][0]["line"], 3);
        assert_eq!(data["frames"][1]["function"], "<module>");
        assert_eq!(data["frames"][1]["line"], 9);
        assert_eq!(data["framesTruncated"], false);
        let locals = data["locals"].as_array().unwrap();
        for (name, kind, value) in [("a", "int", "2"), ("b", "int", "3"), ("total", "int", "5")] {
            let item = locals
                .iter()
                .find(|item| item.get("name").and_then(Value::as_str) == Some(name))
                .unwrap_or_else(|| panic!("缺少局部变量 {name}"));
            assert_eq!(item["type"].as_str(), Some(kind));
            assert_eq!(item["value"].as_str(), Some(value));
        }
        assert_eq!(data["localsTruncated"], false);
        assert!(output.details.is_none());
        // 断点命中后立即终止进程树，脚本的 finally 不应继续执行。
        assert!(!fixture.workspace.join("after.txt").exists());

        let missed = tool
            .execute(
                json!({"path": "app.py", "line": 6}),
                &fixture.context(),
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(missed.is_error);
        assert!(output_text(&missed).contains("未命中"));
    }
}
