use std::process::Stdio;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde_json::json;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::tools::{
    format_display_path, truncate_utf8_prefix, truncate_utf8_suffix, AgentTool, ToolContext,
    ToolExecutionOutput, MAX_TOOL_BYTES, MAX_TOOL_LINES,
};

const MAX_IN_MEMORY_BYTES: usize = 10 * 1024 * 1024; // 10MB cap
const MAX_STREAM_BYTES: usize = 2 * 1024 * 1024; // live UI stream cap
const DEFAULT_TIMEOUT_SECS: u64 = 300;
/// Default cap for a single output line before it is folded with an ellipsis marker.
const DEFAULT_MAX_LINE_CHARS: usize = 2000;
/// Hard cap for `max_line_chars` so a caller cannot disable folding entirely.
const MAX_LINE_CHARS_LIMIT: usize = 20_000;
/// How long to keep draining stdout/stderr after a timeout/abort before giving up.
const DRAIN_GRACE: Duration = Duration::from_millis(1500);
use super::jobs::{BackgroundJob, JobCompletion, JobOutput, JobOutputSink, JobStatus};

pub fn bash_logs_dir() -> std::path::PathBuf {
    std::env::temp_dir().join("pragent-bash-logs")
}

// ---------------------------------------------------------------------------
// Background jobs
// ---------------------------------------------------------------------------

fn is_valid_job_id(raw: &str) -> bool {
    raw.strip_prefix("bash-").is_some_and(|rest| {
        (rest.len() == 32 && rest.bytes().all(|byte| byte.is_ascii_hexdigit()))
            || ((1..=27).contains(&rest.len()) && rest.bytes().all(|byte| byte.is_ascii_digit()))
    })
}

pub struct BashTool;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellFlavor {
    PowerShell,
    Posix,
    Cmd,
}

#[derive(Debug, Clone)]
pub struct ResolvedShell {
    pub program: String,
    pub flavor: ShellFlavor,
    pub display_name: String,
}

impl ResolvedShell {
    /// Windows PowerShell 5.1 (`powershell.exe`), as opposed to PowerShell 7 (`pwsh`).
    pub fn is_windows_powershell(&self) -> bool {
        self.flavor == ShellFlavor::PowerShell
            && matches!(
                shell_basename(&self.program).as_str(),
                "powershell" | "powershell.exe"
            )
    }
}

/// Lowercased file name of a shell path, splitting on both `/` and `\` so Windows paths
/// are handled the same on every host platform.
fn shell_basename(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    lower.rsplit(['/', '\\']).next().unwrap_or("").to_string()
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellOption {
    pub id: String,
    pub label: String,
    pub program: String,
    pub installed: bool,
    pub is_default: bool,
}

fn infer_custom_shell_flavor(raw: &str) -> ShellFlavor {
    let base = shell_basename(raw);
    let base = base.as_str();
    if base.contains("pwsh") || base.contains("powershell") {
        ShellFlavor::PowerShell
    } else if base == "cmd" || base == "cmd.exe" {
        ShellFlavor::Cmd
    } else {
        ShellFlavor::Posix
    }
}

#[cfg(windows)]
fn first_existing_path(candidates: &[String]) -> Option<String> {
    candidates
        .iter()
        .find(|p| !p.is_empty() && std::path::Path::new(p).is_file())
        .cloned()
}

#[cfg(windows)]
fn find_pwsh_program() -> Option<String> {
    let mut candidates = vec![
        r"C:\Program Files\PowerShell\7\pwsh.exe".to_string(),
        r"C:\Program Files\PowerShell\7-preview\pwsh.exe".to_string(),
    ];
    for env_key in ["ProgramFiles", "ProgramW6432"] {
        if let Ok(base) = std::env::var(env_key) {
            candidates.push(format!(r"{base}\PowerShell\7\pwsh.exe"));
            candidates.push(format!(r"{base}\PowerShell\7-preview\pwsh.exe"));
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        candidates.push(format!(r"{local}\Microsoft\WindowsApps\pwsh.exe"));
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        candidates.push(format!(r"{profile}\.dotnet\tools\pwsh.exe"));
    }
    first_existing_path(&candidates).or_else(|| where_resolve("pwsh.exe"))
}

#[cfg(windows)]
fn find_git_bash_program() -> Option<String> {
    let mut candidates = vec![
        r"C:\Program Files\Git\bin\bash.exe".to_string(),
        r"C:\Program Files (x86)\Git\bin\bash.exe".to_string(),
    ];
    if let Ok(pf) = std::env::var("ProgramFiles") {
        candidates.push(format!(r"{pf}\Git\bin\bash.exe"));
    }
    if let Ok(pf86) = std::env::var("ProgramFiles(x86)") {
        candidates.push(format!(r"{pf86}\Git\bin\bash.exe"));
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        candidates.push(format!(r"{local}\Programs\Git\bin\bash.exe"));
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        candidates.push(format!(r"{profile}\scoop\apps\git\current\bin\bash.exe"));
    }
    if let Some(found) = first_existing_path(&candidates) {
        return Some(found);
    }
    if let Some(git_exe) = where_resolve("git.exe") {
        let git_path = std::path::Path::new(&git_exe);
        if let Some(root) = git_path.parent().and_then(|p| p.parent()) {
            let derived = root.join("bin").join("bash.exe");
            if derived.is_file() {
                return Some(derived.to_string_lossy().to_string());
            }
            let usr_derived = root.join("usr").join("bin").join("bash.exe");
            if usr_derived.is_file() {
                return Some(usr_derived.to_string_lossy().to_string());
            }
        }
    }
    None
}

#[cfg(windows)]
fn find_win_powershell_program() -> (String, bool) {
    let mut candidates = Vec::new();
    if let Ok(root) = std::env::var("SystemRoot") {
        candidates.push(format!(
            r"{root}\System32\WindowsPowerShell\v1.0\powershell.exe"
        ));
    }
    candidates.push(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe".to_string());
    if let Some(path) = first_existing_path(&candidates).or_else(|| where_resolve("powershell.exe"))
    {
        (path, true)
    } else {
        ("powershell.exe".to_string(), false)
    }
}

#[cfg(windows)]
fn find_cmd_program() -> (String, bool) {
    let mut candidates = Vec::new();
    if let Ok(comspec) = std::env::var("ComSpec") {
        candidates.push(comspec);
    }
    if let Ok(root) = std::env::var("SystemRoot") {
        candidates.push(format!(r"{root}\System32\cmd.exe"));
    }
    candidates.push(r"C:\Windows\System32\cmd.exe".to_string());
    if let Some(path) = first_existing_path(&candidates).or_else(|| where_resolve("cmd.exe")) {
        (path, true)
    } else {
        ("cmd.exe".to_string(), false)
    }
}

#[cfg(any(windows, test))]
fn select_windows_default_from(
    git_bash: Option<String>,
    pwsh: Option<String>,
    win_powershell: String,
) -> ResolvedShell {
    // Windows default priority: Git Bash (installed) -> PowerShell 7 (installed) -> Windows PowerShell.
    // Git Bash stays first for compatibility with the Unix-style commands agents emit.
    if let Some(program) = git_bash {
        return ResolvedShell {
            program,
            flavor: ShellFlavor::Posix,
            display_name: "Git Bash".to_string(),
        };
    }
    if let Some(program) = pwsh {
        return ResolvedShell {
            program,
            flavor: ShellFlavor::PowerShell,
            display_name: "PowerShell 7 (pwsh)".to_string(),
        };
    }
    ResolvedShell {
        program: win_powershell,
        flavor: ShellFlavor::PowerShell,
        display_name: "Windows PowerShell".to_string(),
    }
}

/// Default shell for the interactive terminal on Windows: keeps preferring PowerShell
/// (pwsh, then Windows PowerShell) even though the agent default prefers Git Bash.
#[cfg(windows)]
pub fn detect_interactive_windows_shell() -> ResolvedShell {
    match find_pwsh_program() {
        Some(program) => ResolvedShell {
            program,
            flavor: ShellFlavor::PowerShell,
            display_name: "PowerShell 7 (pwsh)".to_string(),
        },
        None => {
            let (program, _) = find_win_powershell_program();
            ResolvedShell {
                program,
                flavor: ShellFlavor::PowerShell,
                display_name: "Windows PowerShell".to_string(),
            }
        }
    }
}

/// Probing spawns `where.exe` on Windows, so the result is computed once per process.
fn detect_default_shell() -> ResolvedShell {
    static DEFAULT_SHELL: std::sync::OnceLock<ResolvedShell> = std::sync::OnceLock::new();
    DEFAULT_SHELL.get_or_init(probe_default_shell).clone()
}

fn probe_default_shell() -> ResolvedShell {
    #[cfg(windows)]
    {
        let git_bash = find_git_bash_program();
        let pwsh = if git_bash.is_none() {
            find_pwsh_program()
        } else {
            None
        };
        let (win_ps, _) = find_win_powershell_program();
        select_windows_default_from(git_bash, pwsh, win_ps)
    }

    #[cfg(not(windows))]
    {
        if std::path::Path::new("/bin/bash").exists() {
            ResolvedShell {
                program: "/bin/bash".to_string(),
                flavor: ShellFlavor::Posix,
                display_name: "bash".to_string(),
            }
        } else {
            ResolvedShell {
                program: "/bin/sh".to_string(),
                flavor: ShellFlavor::Posix,
                display_name: "sh".to_string(),
            }
        }
    }
}

fn resolve_preset_shell(key: &str) -> Option<ResolvedShell> {
    match key {
        "pwsh" | "pwsh.exe" | "powershell 7" | "powershell7" | "powershell-7" => {
            #[cfg(windows)]
            let program = find_pwsh_program().unwrap_or_else(|| "pwsh.exe".to_string());
            #[cfg(not(windows))]
            let program = "pwsh".to_string();
            Some(ResolvedShell {
                program,
                flavor: ShellFlavor::PowerShell,
                display_name: "PowerShell 7 (pwsh)".to_string(),
            })
        }
        "git-bash" | "gitbash" | "git bash" => {
            #[cfg(windows)]
            let program = find_git_bash_program()
                .unwrap_or_else(|| r"C:\Program Files\Git\bin\bash.exe".to_string());
            #[cfg(not(windows))]
            let program = "/bin/bash".to_string();
            Some(ResolvedShell {
                program,
                flavor: ShellFlavor::Posix,
                display_name: "Git Bash".to_string(),
            })
        }
        "powershell" | "powershell.exe" | "win-powershell" | "windows powershell" => {
            #[cfg(windows)]
            let (program, _) = find_win_powershell_program();
            #[cfg(not(windows))]
            let program = "powershell".to_string();
            Some(ResolvedShell {
                program,
                flavor: ShellFlavor::PowerShell,
                display_name: "Windows PowerShell".to_string(),
            })
        }
        "cmd" | "cmd.exe" | "command prompt" => {
            #[cfg(windows)]
            let (program, _) = find_cmd_program();
            #[cfg(not(windows))]
            let program = "sh".to_string();
            #[cfg(windows)]
            let flavor = ShellFlavor::Cmd;
            #[cfg(not(windows))]
            let flavor = ShellFlavor::Posix;
            Some(ResolvedShell {
                program,
                flavor,
                display_name: if flavor == ShellFlavor::Cmd {
                    "Command Prompt (cmd.exe)".to_string()
                } else {
                    "sh".to_string()
                },
            })
        }
        "bash" | "zsh" | "sh" | "fish" => Some(ResolvedShell {
            program: key.to_string(),
            flavor: ShellFlavor::Posix,
            display_name: key.to_string(),
        }),
        _ => None,
    }
}

pub fn detect_shell(override_path: Option<&str>) -> ResolvedShell {
    if let Some(custom) = override_path {
        let trimmed = custom.trim();
        if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("auto") {
            let lower = trimmed.to_ascii_lowercase();
            if let Some(preset) = resolve_preset_shell(&lower) {
                return preset;
            }
            let flavor = infer_custom_shell_flavor(trimmed);
            return ResolvedShell {
                program: trimmed.to_string(),
                flavor,
                display_name: trimmed.to_string(),
            };
        }
    }

    detect_default_shell()
}

pub fn detect_available_shells() -> Vec<ShellOption> {
    #[cfg(windows)]
    {
        let pwsh = find_pwsh_program();
        let git_bash = find_git_bash_program();
        let (win_ps, win_ps_installed) = find_win_powershell_program();
        let (cmd_path, cmd_installed) = find_cmd_program();
        let default_id = if git_bash.is_some() {
            "git-bash"
        } else if pwsh.is_some() {
            "pwsh"
        } else {
            "powershell"
        };

        vec![
            ShellOption {
                id: "pwsh".to_string(),
                label: "PowerShell 7 (pwsh)".to_string(),
                program: pwsh.clone().unwrap_or_else(|| "pwsh.exe".to_string()),
                installed: pwsh.is_some(),
                is_default: default_id == "pwsh",
            },
            ShellOption {
                id: "git-bash".to_string(),
                label: "Git Bash".to_string(),
                program: git_bash
                    .clone()
                    .unwrap_or_else(|| r"C:\Program Files\Git\bin\bash.exe".to_string()),
                installed: git_bash.is_some(),
                is_default: default_id == "git-bash",
            },
            ShellOption {
                id: "powershell".to_string(),
                label: "Windows PowerShell".to_string(),
                program: win_ps,
                installed: win_ps_installed,
                is_default: default_id == "powershell",
            },
            ShellOption {
                id: "cmd".to_string(),
                label: "Command Prompt (cmd.exe)".to_string(),
                program: cmd_path,
                installed: cmd_installed,
                is_default: false,
            },
        ]
    }

    #[cfg(not(windows))]
    {
        let has_bash = std::path::Path::new("/bin/bash").exists();
        let has_zsh = std::path::Path::new("/bin/zsh").exists()
            || std::path::Path::new("/usr/bin/zsh").exists();
        let has_sh = std::path::Path::new("/bin/sh").exists();
        let mut list = vec![ShellOption {
            id: "bash".to_string(),
            label: "bash (/bin/bash)".to_string(),
            program: "/bin/bash".to_string(),
            installed: has_bash,
            is_default: has_bash,
        }];
        if has_zsh {
            let zsh_path = if std::path::Path::new("/bin/zsh").exists() {
                "/bin/zsh"
            } else {
                "/usr/bin/zsh"
            };
            list.push(ShellOption {
                id: "zsh".to_string(),
                label: "zsh".to_string(),
                program: zsh_path.to_string(),
                installed: true,
                is_default: false,
            });
        }
        list.push(ShellOption {
            id: "sh".to_string(),
            label: "sh (/bin/sh)".to_string(),
            program: "/bin/sh".to_string(),
            installed: has_sh,
            is_default: !has_bash,
        });
        list
    }
}

#[cfg(windows)]
fn where_resolve(exe: &str) -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let out = std::process::Command::new("where.exe")
        .arg(exe)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    stdout
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && std::path::Path::new(line).is_file())
        .map(ToString::to_string)
}

pub(crate) enum BashRequest<'a> {
    Command(&'a str),
    Job(&'a str),
}

// Share dispatch validation with the repeated-failure tracker.
pub(crate) fn parse_request(args: &serde_json::Value) -> Result<BashRequest<'_>, String> {
    for key in ["description", "command", "cwd", "job_id"] {
        if args
            .get(key)
            .is_some_and(|value| !value.is_null() && !value.is_string())
        {
            return Err(format!("Invalid parameter `{key}`: expected a string."));
        }
    }
    for key in ["run_in_background", "notify_on_complete", "kill"] {
        if args
            .get(key)
            .is_some_and(|value| !value.is_null() && !value.is_boolean())
        {
            return Err(format!("Invalid parameter `{key}`: expected a boolean."));
        }
    }
    for (key, min, max) in [
        ("timeout", 1, 86400),
        ("max_line_chars", 100, MAX_LINE_CHARS_LIMIT as u64),
        ("wait_secs", 0, 3600),
    ] {
        if let Some(value) = args.get(key).filter(|value| !value.is_null()) {
            if value.as_u64().is_none_or(|n| n < min || n > max) {
                let message = if key == "timeout" {
                    "Invalid parameter `timeout`: expected an integer number of seconds between 1 and 86400 (default 300); do not use milliseconds or fractions.".to_string()
                } else {
                    format!(
                        "Invalid parameter `{key}`: expected an integer between {min} and {max}."
                    )
                };
                return Err(message);
            }
        }
    }

    // Older clients send an empty id, wait_secs=0 and kill=false on ordinary
    // launches. Treat those defaults as omitted. A nonempty id, even invalid
    // or expired, must never fall through to process creation.
    if let Some(id) = args
        .get("job_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        if !is_valid_job_id(id) {
            return Err("Invalid `job_id`. Use the ID returned when starting the job, or omit `job_id` to run a new command.".into());
        }
        return Ok(BashRequest::Job(id));
    }
    if args.get("kill").and_then(|v| v.as_bool()) == Some(true)
        || args
            .get("wait_secs")
            .and_then(|v| v.as_u64())
            .is_some_and(|n| n > 0)
    {
        return Err("Supply `job_id` to wait for or stop a job.".into());
    }
    args.get("command")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(BashRequest::Command)
        .ok_or_else(|| {
            "Missing required parameter: command (or `job_id` to poll a background job).".into()
        })
}

#[async_trait]
impl AgentTool for BashTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "bash".to_string(),
            description: "Execute a shell command in a fresh shell with no stdin. Always provide a concise `description` summarizing what the command does (shown as the display title in the UI until expanded). For `timeout`, pass an integer number of seconds from 1 to 86400 (default 300); do not pass milliseconds or fractions. Fast commands complete directly; foreground commands exceeding the short auto-background threshold automatically move into a background job that keeps this turn alive and resumes you on completion. Pass `run_in_background: true` to start a long command detached: the turn can end (or you can keep working) and you are called back with its result when it finishes; pass `notify_on_complete: false` for a pure fire-and-forget daemon that never wakes you. Pass `job_id` (`wait_secs` / `kill: true`) to inspect or stop a job.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "description": { "type": "string", "description": "Short, human-readable title/summary of what this command does (e.g., \"Check git status\", \"Run unit tests\"). Displayed in the UI instead of the raw command until the details are expanded." },
                    "command": { "type": "string", "minLength": 1, "pattern": "\\S", "description": "Non-empty shell command to execute. Omit `job_id` when starting a command." },
                    "timeout": { "type": "integer", "minimum": 1, "maximum": 86400, "description": "Optional timeout as a whole number of seconds from 1 to 86400 (default 300); do not use milliseconds or fractions. Applies to both foreground commands and background jobs." },
                    "cwd": { "type": "string", "description": "Optional working directory for this command (absolute, or relative to the workspace root). Defaults to the workspace root." },
                    "max_line_chars": { "type": "integer", "minimum": 100, "maximum": 20000, "description": "Fold any output line longer than this many characters (default 2000). The middle of the line is replaced with an ellipsis marker." },
                    "run_in_background": { "type": "boolean", "description": "Start the command detached from the call's lifetime and return its `job_id` immediately without blocking. Use this (not `&`/`nohup`) for servers, watchers, and long builds. By default the completion wakes you with a fresh turn so you can react to the result." },
                    "notify_on_complete": { "type": "boolean", "description": "Only with `run_in_background`: whether to be called back when the job finishes (default true). Set false for servers/watchers that run until you stop them, so a later shutdown does not wake the conversation." },
                    "job_id": { "type": "string", "minLength": 1, "pattern": "\\S", "description": "Background job ID to inspect or stop. Omit `command` when polling. Any accompanying command is ignored." },
                    "kill": { "type": "boolean", "description": "With `job_id`: terminate a running background job (and its entire process tree) and return its final status and output tail. Idempotent if the job has already finished." },
                    "wait_secs": { "type": "integer", "minimum": 0, "maximum": 3600, "description": "With `job_id` (and without `kill`): wait up to this many seconds for the job to finish before returning its current status and output tail. 0 (default) returns immediately." }
                },
                "anyOf": [
                    { "required": ["command"] },
                    { "required": ["job_id"] }
                ]
            }),
        }
    }

    async fn execute(
        &self,
        args: serde_json::Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        let command_str = match parse_request(&args) {
            Err(message) => return Ok(bash_err(&message)),
            Ok(BashRequest::Command(command)) => command,
            Ok(BashRequest::Job(raw_job)) => {
                let kill = args.get("kill").and_then(|v| v.as_bool()).unwrap_or(false);
                let wait_secs = args.get("wait_secs").and_then(|v| v.as_u64()).unwrap_or(0);
                let Some(job) = ctx.jobs.as_ref().and_then(|scope| scope.find(raw_job)) else {
                    return Ok(bash_err(
                        "Unknown background job in this session or current process.",
                    ));
                };
                let mut result = handle_job_query(&job, kill, wait_secs, cancel).await?;
                if args
                    .get("command")
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| !s.trim().is_empty())
                {
                    if let Some(ToolResultContentPart::Text { text }) = result.content.first_mut() {
                        text.push_str(
                            "\n[Handled `job_id` only. The accompanying command was ignored.]",
                        );
                    }
                }
                return Ok(result);
            }
        };
        let timeout_secs = args
            .get("timeout")
            .and_then(|value| value.as_u64())
            .unwrap_or(DEFAULT_TIMEOUT_SECS);
        let max_line_chars = args
            .get("max_line_chars")
            .and_then(|v| v.as_u64())
            .map(|n| n as usize)
            .unwrap_or(DEFAULT_MAX_LINE_CHARS);
        let run_in_background = args
            .get("run_in_background")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        // Background jobs call the model back on completion unless it explicitly opts out
        // (typical for servers/watchers that only stop when the session ends).
        let notify_on_complete = args
            .get("notify_on_complete")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }

        let cwd = match args.get("cwd").and_then(|v| v.as_str()).map(str::trim) {
            None | Some("") => ctx.cwd.clone(),
            Some(raw) => {
                let candidate = crate::tools::resolve_tool_path(&ctx.cwd, raw);
                match std::fs::canonicalize(&candidate) {
                    Ok(c) if c.is_dir() => c,
                    Ok(_) => {
                        return Ok(bash_err(&format!(
                            "`cwd` is not a directory: {}",
                            format_display_path(&candidate)
                        )))
                    }
                    Err(e) => {
                        return Ok(bash_err(&format!(
                            "`cwd` does not exist: {} ({e})",
                            format_display_path(&candidate)
                        )))
                    }
                }
            }
        };

        let shell = detect_shell(ctx.shell_path_override.as_deref());
        let mut cmd = build_shell_invocation(&shell, command_str);

        // PowerShell/Posix merge stderr into stdout with `2>&1` so one pipe keeps
        // ordering. `cmd.exe` redirection only binds to the last command in a
        // compound line, so it would drop earlier stderr; capture its real stderr
        // pipe instead and let the multiplexed reader merge both streams.
        cmd.current_dir(&cwd);
        cmd.kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        cmd.env("PYTHONIOENCODING", "utf-8").env("PYTHONUTF8", "1");

        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        #[cfg(unix)]
        {
            cmd.process_group(0);
        }

        if run_in_background {
            let Some(scope) = &ctx.jobs else {
                return Ok(bash_err("Background jobs require a managed session."));
            };
            let output = Arc::new(Mutex::new(JobOutput::default()));
            // 显式后台作业从第一条输出就写完整日志，重启后才能接回日志尾部。
            cleanup_old_bash_logs();
            let full_log_path =
                bash_logs_dir().join(format!("pi-bash-{}.log", uuid::Uuid::new_v4()));
            let (job, mut child) = scope.launch(
                command_str,
                &cwd,
                JobOutputSink {
                    output: Arc::clone(&output),
                    full_log_path: Some(full_log_path.clone()),
                },
                cancel.child_token(),
                notify_on_complete,
                || Ok(cmd.spawn()?),
            )?;
            let tree = TreeKill::for_child(&child);
            let (chunk_tx, mut chunk_rx) = mpsc::channel(32);
            let reader =
                spawn_multiplexed_reader(child.stdout.take(), child.stderr.take(), chunk_tx);
            let writer = tokio::spawn(async move {
                use std::io::Write;
                if let Some(parent) = full_log_path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let mut log_file = open_log_file(&full_log_path).ok();
                while let Some((_, chunk)) = chunk_rx.recv().await {
                    if let Some(file) = &mut log_file {
                        let _ = file.write_all(&chunk);
                    }
                    output
                        .lock()
                        .unwrap_or_else(|err| err.into_inner())
                        .push(&chunk);
                }
                if let Some(file) = log_file.as_mut() {
                    let _ = file.flush();
                }
            });
            let job_id = job.id.clone();
            tokio::spawn(async move {
                let outcome = run_to_completion(
                    &mut child,
                    writer,
                    reader,
                    job.cancel.clone(),
                    timeout_secs,
                    tree,
                    shell.flavor,
                )
                .await;
                let (status, exit_code, signal, error) = finish_outcome_to_status(outcome);
                job.finish(JobCompletion {
                    finished_at: Instant::now(),
                    status,
                    exit_code,
                    signal,
                    error,
                })
                .await;
            });
            let cwd_display = format_display_path(&cwd);
            return Ok(ToolExecutionOutput {
                content: vec![ToolResultContentPart::Text {
                    text: format!(
                        "Started background job {job_id} in {cwd_display}.\n{}\nPoll it with bash(job_id=\"{job_id}\"); add wait_secs=<n> to wait or kill=true to stop it.\nTimeout: {timeout_secs}s.",
                        if notify_on_complete {
                            "You will be called back with its result when it finishes; keep working or end the turn."
                        } else {
                            "It will not wake you; poll it if you need the result."
                        }
                    ),
                }],
                is_error: false,
                details: Some(json!({ "jobId": job_id, "background": true, "daemon": true, "notifyOnComplete": notify_on_complete, "cwd": cwd_display, "status": "started" })),
            });
        }

        let log_dir = bash_logs_dir();
        let full_log_path = log_dir.join(format!("pi-bash-{}.log", uuid::Uuid::new_v4()));

        let started_at = Instant::now();
        let mut child = cmd.spawn()?;
        let tree_kill = TreeKill::for_child(&child);

        // ---- ordered interleaving of stdout/stderr ------------------------
        // ONE task polls both pipes with `select!` and forwards chunks to the
        // writer in the order `read()` returned them. With two independent
        // reader tasks the scheduling between "bytes arrived" and "chunk sent"
        // is a race, which is what made stderr drift behind stdout.
        let (chunk_tx, mut chunk_rx) = mpsc::channel::<(&'static str, Vec<u8>)>(32);

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let mut reader_handle = spawn_multiplexed_reader(stdout, stderr, chunk_tx);

        let buffer = Arc::new(Mutex::new(Vec::<u8>::new()));
        let job_output = Arc::new(Mutex::new(JobOutput::default()));
        let total_output_bytes = Arc::new(AtomicUsize::new(0));

        let mut writer = Some(tokio::spawn({
            let buffer = Arc::clone(&buffer);
            let job_output = Arc::clone(&job_output);
            let tx = ctx.output_tx.clone();
            let total = total_output_bytes.clone();
            let log_dir = log_dir.clone();
            let log_path = full_log_path.clone();
            let mut log_file: Option<std::fs::File> = None;
            async move {
                use std::io::Write;
                // 两个管道可能交错到达，不能串用未解完的 UTF-8 字节。预算按实际发送字节共享。
                let mut stdout = encoding_rs::UTF_8.new_decoder_without_bom_handling();
                let mut stderr = encoding_rs::UTF_8.new_decoder_without_bom_handling();
                let mut remaining = MAX_STREAM_BYTES;
                while let Some((kind, slice)) = chunk_rx.recv().await {
                    let prev_total = total.fetch_add(slice.len(), Ordering::Relaxed);
                    let new_total = prev_total + slice.len();
                    {
                        let mut guard = buffer.lock().unwrap_or_else(|e| e.into_inner());
                        guard.extend_from_slice(&slice);
                        // 仅当输出超过 MAX_TOOL_BYTES (50 KB) 时才按需创建磁盘日志文件，
                        // 避免绝大多数短命令触发创建临时文件与 sync_all 开销。
                        if log_file.is_none() && new_total > MAX_TOOL_BYTES {
                            cleanup_old_bash_logs();
                            if std::fs::create_dir_all(&log_dir).is_ok() {
                                if let Ok(mut f) = open_log_file(&log_path) {
                                    let _ = f.write_all(&guard);
                                    log_file = Some(f);
                                }
                            }
                        } else if let Some(ref mut f) = log_file {
                            let _ = f.write_all(&slice);
                        }
                        // 始终保留开头；到达上限时批量淘汰中间部分，不为每个管道块搬移整份缓冲。
                        if guard.len() > MAX_IN_MEMORY_BYTES {
                            let tail = guard.len() - MAX_IN_MEMORY_BYTES / 2;
                            guard.drain(MAX_TOOL_BYTES..tail);
                        }
                    }
                    {
                        let mut out_guard = job_output.lock().unwrap_or_else(|e| e.into_inner());
                        out_guard.push(&slice);
                    }
                    let decoder = if kind == "stdout" {
                        &mut stdout
                    } else {
                        &mut stderr
                    };
                    emit_stream_chunk(&tx, &mut remaining, kind, &slice, decoder);
                }
                emit_stream_chunk(&tx, &mut remaining, "stdout", &[], &mut stdout);
                emit_stream_chunk(&tx, &mut remaining, "stderr", &[], &mut stderr);
            }
        }));

        let auto_bg_secs = ctx
            .jobs
            .as_ref()
            .map(|scope| scope.auto_background_secs)
            .unwrap_or(0);
        let outcome = if auto_bg_secs > 0 && timeout_secs > auto_bg_secs {
            let early = tokio::select! {
                _ = cancel.cancelled() => {
                    cleanup_tree(&tree_kill, &mut child, true).await;
                    drain_reader(reader_handle.take()).await;
                    drain_reader(writer.take()).await;
                    return Err(AppError::Aborted);
                }
                status = child.wait() => {
                    cleanup_tree(&tree_kill, &mut child, status.is_err()).await;
                    drain_reader(reader_handle.take()).await;
                    drain_reader(writer.take()).await;
                    let (exit_code, signal) = normalize_process_exit(shell.flavor, status?);
                    Some(RunOutcome { timed_out: false, aborted: false, exit_code, signal })
                }
                _ = tokio::time::sleep(Duration::from_secs(auto_bg_secs)) => None,
            };
            match early {
                Some(outcome) => outcome,
                None => {
                    let scope = ctx.jobs.as_ref().expect("checked jobs scope");
                    let bg_writer = writer.take().expect("writer still present");
                    let bg_reader = reader_handle.take();
                    if let Ok((job, ())) = scope.launch_auto_promoted(
                        command_str,
                        &cwd,
                        started_at,
                        Arc::clone(&job_output),
                        Some(full_log_path.clone()),
                        cancel.child_token(),
                        || Ok(()),
                    ) {
                        let job_id = job.id.clone();
                        let remaining_secs = timeout_secs.saturating_sub(auto_bg_secs).max(1);
                        let bg_log_path = full_log_path.clone();
                        let bg_total = Arc::clone(&total_output_bytes);
                        tokio::spawn(async move {
                            let outcome = run_to_completion(
                                &mut child,
                                bg_writer,
                                bg_reader,
                                job.cancel.clone(),
                                remaining_secs,
                                tree_kill,
                                shell.flavor,
                            )
                            .await;
                            if bg_total.load(Ordering::Relaxed) <= MAX_TOOL_BYTES {
                                let _ = std::fs::remove_file(&bg_log_path);
                            }
                            let (status, exit_code, signal, error) =
                                finish_outcome_to_status(outcome);
                            job.finish(JobCompletion {
                                finished_at: Instant::now(),
                                status,
                                exit_code,
                                signal,
                                error,
                            })
                            .await;
                        });
                        let preview_raw = {
                            let guard = buffer.lock().unwrap_or_else(|e| e.into_inner());
                            decode_shell_tail(&guard, 4096, false).replace("\r\n", "\n")
                        };
                        let cwd_display = format_display_path(&cwd);
                        // Short commands have no spill file at promotion time.
                        let log_display = full_log_path
                            .is_file()
                            .then(|| format_display_path(&full_log_path));
                        let mut text = format!(
                            "Command exceeded {auto_bg_secs}s foreground threshold and continues as background job {job_id} in {cwd_display} (overall timeout: {timeout_secs}s).\n\
                            You do NOT need to poll this job: continue other independent work or end your turn, and PRAgent will automatically wake you with its exit code and final output when it completes."
                        );
                        if let Some(path) = &log_display {
                            text.push_str(&format!("\nFull log: {path}"));
                        }
                        if !preview_raw.trim().is_empty() {
                            text.push_str("\n\nOutput so far:\n");
                            text.push_str(preview_raw.trim_end());
                        }
                        return Ok(ToolExecutionOutput {
                            content: vec![ToolResultContentPart::Text { text }],
                            is_error: false,
                            details: Some(json!({
                                "jobId": job_id,
                                "background": true,
                                "autoPromoted": true,
                                "foregroundThresholdSecs": auto_bg_secs,
                                "cwd": cwd_display,
                                "status": "started",
                                "fullOutputPath": log_display,
                            })),
                        });
                    }
                    run_to_completion(
                        &mut child,
                        bg_writer,
                        bg_reader,
                        cancel,
                        timeout_secs.saturating_sub(auto_bg_secs).max(1),
                        tree_kill,
                        shell.flavor,
                    )
                    .await?
                }
            }
        } else {
            run_to_completion(
                &mut child,
                writer.take().expect("writer present"),
                reader_handle.take(),
                cancel,
                timeout_secs,
                tree_kill,
                shell.flavor,
            )
            .await?
        };

        let total_bytes = total_output_bytes.load(Ordering::Relaxed);
        let raw = std::mem::take(&mut *buffer.lock().unwrap_or_else(|e| e.into_inner()));
        let mut full_text = if total_bytes > raw.len() {
            // 缓冲区中段已淘汰；分别解码两端，不能拼成看似连续的一行。
            let (head, tail) = raw.split_at(MAX_TOOL_BYTES);
            let head = match std::str::from_utf8(head) {
                Err(e) if e.error_len().is_none() => &head[..e.valid_up_to()],
                _ => head,
            };
            let mut text = decode_shell_output(head);
            text.push_str("\n... [middle of output omitted] ...\n");
            text.push_str(&decode_shell_tail(tail, tail.len(), true));
            text
        } else {
            decode_shell_output(&raw)
        };
        drop(raw);
        if full_text.contains("\r\n") {
            full_text = full_text.replace("\r\n", "\n");
        }
        let (mut output_text, truncated, full_path) =
            tail_truncate_and_spill(&full_text, total_bytes, &full_log_path, max_line_chars)?;

        append_outcome_notes(&mut output_text, &outcome, timeout_secs);
        let is_error = outcome.aborted
            || outcome.timed_out
            || outcome.exit_code.map(|c| c != 0).unwrap_or(true);
        if output_text.trim().is_empty() {
            output_text = "(no output)".to_string();
        }

        let duration_ms = started_at.elapsed().as_millis() as u64;
        Ok(ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text { text: output_text }],
            is_error,
            details: Some(json!({
                "truncated": truncated,
                "fullOutputPath": full_path,
                "exitCode": outcome.exit_code,
                "signal": outcome.signal,
                "durationMs": duration_ms,
                "timedOut": outcome.timed_out,
                "aborted": outcome.aborted,
                "cwd": format_display_path(&cwd),
            })),
        })
    }
}

fn open_log_file(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    use std::io::Write;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path)?;
    file.flush()?;
    Ok(file)
}

/// Polls stdout and stderr from a single task so chunks are forwarded in the
/// exact order they were read, with no cross-task scheduling race.
fn spawn_multiplexed_reader<S1, S2>(
    stdout: Option<S1>,
    stderr: Option<S2>,
    tx: mpsc::Sender<(&'static str, Vec<u8>)>,
) -> Option<tokio::task::JoinHandle<()>>
where
    S1: tokio::io::AsyncRead + Unpin + Send + 'static,
    S2: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    if stdout.is_none() && stderr.is_none() {
        return None;
    }
    let mut stdout = stdout.map(Box::pin);
    let mut stderr = stderr.map(Box::pin);
    Some(tokio::spawn(async move {
        let mut out_buf = [0u8; 4096];
        let mut err_buf = [0u8; 4096];
        let mut out_open = stdout.is_some();
        let mut err_open = stderr.is_some();
        while out_open || err_open {
            tokio::select! {
                // Branches are disabled once their pipe hits EOF, so a closed
                // stream never busy-loops.
                r = async {
                    match stdout.as_mut() {
                        Some(s) => s.as_mut().read(&mut out_buf).await,
                        None => Ok(0),
                    }
                }, if out_open => {
                    match r {
                        Ok(0) | Err(_) => out_open = false,
                        Ok(n) => {
                            if tx.send(("stdout", out_buf[..n].to_vec())).await.is_err() {
                                break;
                            }
                        }
                    }
                }
                r = async {
                    match stderr.as_mut() {
                        Some(s) => s.as_mut().read(&mut err_buf).await,
                        None => Ok(0),
                    }
                }, if err_open => {
                    match r {
                        Ok(0) | Err(_) => err_open = false,
                        Ok(n) => {
                            if tx.send(("stderr", err_buf[..n].to_vec())).await.is_err() {
                                break;
                            }
                        }
                    }
                }
                else => break,
            }
        }
    }))
}

fn build_shell_invocation(shell: &ResolvedShell, command_str: &str) -> Command {
    let mut cmd = Command::new(&shell.program);
    sanitize_child_env(&mut cmd);
    match shell.flavor {
        ShellFlavor::PowerShell => {
            // `2>&1` inside PowerShell merges native stderr into the success
            // stream so ordering is preserved on a single pipe. Newlines around
            // the body ensure trailing `#` comments cannot swallow the closing `}`.
            let mut wrapped = format!(
                "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; & {{\n{command_str}\n}} 2>&1"
            );
            // 脚本块合并输出会吞掉外部程序的失败状态。只对单条直接测试返回原生退出码，
            // 避免复合命令误用前一条程序的退出码；未启动测试时不能报告成功。
            if crate::session::task_evidence::is_direct_test(command_str) {
                wrapped.push_str("\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }\nexit 1");
            }
            cmd.args(["-NoProfile", "-NonInteractive", "-Command", &wrapped]);
        }
        ShellFlavor::Cmd => {
            // Appending `2>&1` here changes compound commands and exit semantics.
            cmd.args(["/d", "/s", "/c", command_str]);
        }
        #[cfg(windows)]
        ShellFlavor::Posix
            if shell.display_name == "Git Bash"
                || shell
                    .program
                    .replace('\\', "/")
                    .to_ascii_lowercase()
                    .ends_with("/bin/bash.exe") =>
        {
            // Git Bash reparses Windows argv quoting, particularly consecutive
            // backslashes. Pass only a fixed bootstrap via -c. Quoted expansion
            // feeds the original script to Bash once and unsets the transport
            // variable before the user script runs or spawns any children.
            cmd.env("PRAGENT_BASH_SCRIPT", command_str);
            cmd.args([
                "-c",
                "eval \"unset PRAGENT_BASH_SCRIPT\n{\n${PRAGENT_BASH_SCRIPT:?Missing Bash script}\n}\" 2>&1",
            ]);
        }
        ShellFlavor::Posix => {
            cmd.arg("-c").arg(format!("{{\n{command_str}\n}} 2>&1"));
        }
    }
    cmd
}

struct RunOutcome {
    timed_out: bool,
    aborted: bool,
    exit_code: Option<i32>,
    signal: Option<i32>,
}

#[allow(clippy::too_many_arguments)]
fn finish_outcome_to_status(
    outcome: AppResult<RunOutcome>,
) -> (JobStatus, Option<i32>, Option<i32>, Option<String>) {
    match outcome {
        Ok(outcome) => {
            let status = if outcome.aborted {
                JobStatus::Cancelled
            } else if outcome.timed_out {
                JobStatus::TimedOut
            } else if outcome.exit_code == Some(0) {
                JobStatus::Succeeded
            } else {
                JobStatus::Failed
            };
            (status, outcome.exit_code, outcome.signal, None)
        }
        Err(err) => (JobStatus::Failed, None, None, Some(err.to_string())),
    }
}

async fn run_to_completion(
    child: &mut tokio::process::Child,
    writer: tokio::task::JoinHandle<()>,
    reader_handle: Option<tokio::task::JoinHandle<()>>,
    cancel: CancellationToken,
    timeout_secs: u64,
    tree_kill: Option<TreeKill>,
    shell_flavor: ShellFlavor,
) -> AppResult<RunOutcome> {
    let mut timed_out = false;
    let mut aborted = false;

    let exit_status = tokio::select! {
        _ = cancel.cancelled() => {
            aborted = true;
            cleanup_tree(&tree_kill, child, true).await;
            Ok(None)
        }
        _ = tokio::time::sleep(Duration::from_secs(timeout_secs)) => {
            timed_out = true;
            cleanup_tree(&tree_kill, child, true).await;
            Ok(None)
        }
        status = child.wait() => {
            cleanup_tree(&tree_kill, child, status.is_err()).await;
            status.map(Some)
        },
    };

    // The process is gone (or was killed), but its pipes may still hold data the
    // reader has not flushed yet. Drain it before touching the buffer so a
    // timeout/abort still returns everything that was produced.
    drain_reader(reader_handle).await;
    // `writer` exits once both readers have dropped their sender.
    drain_reader(Some(writer)).await;

    let (exit_code, signal) = exit_status?
        .map(|s| normalize_process_exit(shell_flavor, s))
        .unwrap_or((None, None));

    Ok(RunOutcome {
        timed_out,
        aborted,
        exit_code,
        signal,
    })
}

async fn drain_reader(reader_handle: Option<tokio::task::JoinHandle<()>>) {
    if let Some(h) = reader_handle {
        let abort_handle = h.abort_handle();
        if tokio::time::timeout(DRAIN_GRACE, h).await.is_err() {
            abort_handle.abort();
        }
    }
}

fn append_outcome_notes(out: &mut String, outcome: &RunOutcome, timeout_secs: u64) {
    if outcome.aborted {
        out.push_str("\n\n[Command aborted by user]");
    } else if outcome.timed_out {
        out.push_str(&format!(
            "\n\n[Command timed out after {timeout_secs} seconds; partial output above is everything produced before the limit.]"
        ));
    }
    if let Some(sig) = outcome.signal {
        let code = outcome.exit_code.unwrap_or(128 + sig);
        let label = signal_name(sig)
            .map(|name| format!("{name} (signal {sig})"))
            .unwrap_or_else(|| format!("signal {sig}"));
        out.push_str(&format!(
            "\n\nCommand killed by {label}; exited with code {code}"
        ));
    } else if let Some(code) = outcome.exit_code {
        if code != 0 {
            out.push_str(&format!("\n\nCommand exited with code {code}"));
        }
    }
}

fn bash_err(msg: &str) -> ToolExecutionOutput {
    ToolExecutionOutput::error(msg)
}

async fn handle_job_query(
    job: &BackgroundJob,
    kill: bool,
    wait_secs: u64,
    caller_cancel: CancellationToken,
) -> AppResult<ToolExecutionOutput> {
    if caller_cancel.is_cancelled() {
        return Err(AppError::Aborted);
    }
    let already_finished = job.is_finished();
    if kill && !already_finished {
        job.cancel.cancel();
    }
    let wait_secs = if kill {
        wait_secs.clamp(2, 30)
    } else {
        wait_secs
    };
    if wait_secs > 0 && !already_finished {
        tokio::select! {
            _ = caller_cancel.cancelled() => return Err(AppError::Aborted),
            _ = job.wait(Duration::from_secs(wait_secs)) => {}
        }
    }
    let snapshot = job.snapshot();
    // 依据已捕获的 snapshot 状态抑制唤醒，避免 snapshot 与 finish() 竞态吞掉完成通知。
    if !matches!(
        snapshot.summary.status,
        JobStatus::Running | JobStatus::Stopping
    ) {
        job.suppress_wake();
    }
    let status = snapshot.summary.status;
    let elapsed_ms = snapshot.summary.elapsed_ms;
    let exit_code = snapshot.summary.exit_code;
    let signal = snapshot.signal;
    let status_label = match status {
        JobStatus::Running => "running",
        JobStatus::Stopping => "stopping",
        JobStatus::Cancelled => "cancelled",
        JobStatus::TimedOut => "timed_out",
        _ => "finished",
    };
    let exit_display = exit_code.map_or("-".to_string(), |code| code.to_string());
    let stop_note = if !kill {
        ""
    } else if already_finished
        || matches!(
            status,
            JobStatus::Succeeded | JobStatus::Failed | JobStatus::TimedOut
        )
    {
        " (already finished; nothing to stop)"
    } else if status == JobStatus::Stopping {
        " (stop requested; waiting for process cleanup)"
    } else {
        " (stopped)"
    };
    let mut text = format!("[job {}] status={status_label} elapsed={elapsed_ms}ms exit_code={exit_display}{stop_note}\n$ {}\n\n{}", job.id, job.command,
        if snapshot.output.trim().is_empty() { "(no output)" } else { &snapshot.output });
    let log_path = job.available_log_path();
    if snapshot.output_truncated {
        if let Some(path) = &log_path {
            text.push_str(&format!(
                "\n\n[Only recent output is shown. Full log: {path}]"
            ));
        } else {
            text.push_str("\n\n[Only recent output is retained.]");
        }
    }
    if let Some(error) = snapshot.error {
        text.push_str(&format!("\n\n{error}"));
    }
    Ok(ToolExecutionOutput {
        content: vec![ToolResultContentPart::Text { text }],
        is_error: !kill
            && matches!(
                status,
                JobStatus::Failed | JobStatus::TimedOut | JobStatus::Cancelled
            ),
        details: Some(json!({
            "jobId": job.id,
            "truncated": snapshot.output_truncated,
            "fullOutputPath": log_path,
            "status": status_label,
            "exitCode": exit_code,
            "signal": signal,
            "elapsedMs": elapsed_ms,
            "cancelled": status == JobStatus::Cancelled,
            "timedOut": status == JobStatus::TimedOut,
            "killed": kill && !already_finished && matches!(status, JobStatus::Stopping | JobStatus::Cancelled),
            "alreadyFinished": kill && (already_finished || matches!(status, JobStatus::Succeeded | JobStatus::Failed | JobStatus::TimedOut)),
        })),
    })
}

fn cleanup_old_bash_logs() {
    const TTL: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);
    // ponytail: process-wide hourly throttle; a busy machine re-scans %TEMP% at most once per hour.
    const MIN_INTERVAL_SECS: u64 = 3600;
    static LAST_CLEANUP: AtomicU64 = AtomicU64::new(0);
    let now = std::time::SystemTime::now();
    let now_secs = now
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let prev = LAST_CLEANUP.fetch_max(now_secs, Ordering::Relaxed);
    if prev != 0 && now_secs.saturating_sub(prev) < MIN_INTERVAL_SECS {
        return;
    }
    for dir in [bash_logs_dir(), std::env::temp_dir()] {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !name.starts_with("pi-bash-") || !name.ends_with(".log") {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            let Ok(modified) = meta.modified() else {
                continue;
            };
            if now.duration_since(modified).unwrap_or_default() > TTL {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

fn emit_stream_chunk(
    tx: &Option<mpsc::UnboundedSender<(String, String)>>,
    remaining: &mut usize,
    stream: &str,
    slice: &[u8],
    decoder: &mut encoding_rs::Decoder,
) {
    let Some(sender) = tx else { return };
    if *remaining == 0 {
        return;
    }
    // 读取块最多 4096 字节；空块表示管道结束，冲刷残留字节。
    let mut text = String::with_capacity(decoder.max_utf8_buffer_length(slice.len()).unwrap());
    let (_, consumed, _) = decoder.decode_to_string(slice, &mut text, slice.is_empty());
    debug_assert_eq!(consumed, slice.len());
    if text.len() > *remaining {
        text.truncate(truncate_utf8_prefix(&text, *remaining).len());
        *remaining = 0;
    } else {
        *remaining -= text.len();
    }
    if !text.is_empty() {
        let _ = sender.send((stream.to_string(), text));
    }
}

#[cfg(windows)]
pub(crate) mod win_job {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    /// Owns a Windows Job Object. `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` means
    /// dropping the last `Arc<Job>` kills every process still in the job, so a
    /// crashed or cancelled run can never leak `sleep.exe`/`node.exe` orphans.
    /// This is the only reliable tree-kill for MSYS2 (Git Bash) children, whose
    /// `ParentProcessId` chain is broken and therefore invisible to `taskkill /T`.
    pub struct Job(HANDLE);
    impl std::fmt::Debug for Job {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.debug_struct("Job").finish_non_exhaustive()
        }
    }
    // HANDLE is an opaque kernel id, safe to move across threads.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Job {
        pub fn new() -> Option<Self> {
            // SAFETY: plain Win32 calls; every failure path returns null/0.
            unsafe {
                let handle: HANDLE = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                // HANDLE is a raw isize in windows-sys; 0 == INVALID/NULL handle.
                if handle == 0 {
                    return None;
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    CloseHandle(handle);
                    return None;
                }
                Some(Job(handle))
            }
        }

        /// Puts an already-spawned process (by pid) into this job. Returns false
        /// when the process could not be opened or assigned (e.g. already exited).
        pub fn assign(&self, pid: u32) -> bool {
            // SAFETY: OpenProcess yields a handle we own and close right away.
            unsafe {
                let proc: HANDLE = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                if proc == 0 {
                    return false;
                }
                let ok = AssignProcessToJobObject(self.0, proc);
                CloseHandle(proc);
                ok != 0
            }
        }

        pub fn terminate(&self) {
            // SAFETY: self.0 is valid for the lifetime of self.
            unsafe {
                TerminateJobObject(self.0, 1);
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: we own the handle and this runs exactly once.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

/// Handle to the process tree of one `bash` invocation. On Windows this is a
/// Job Object (kills MSYS2 children too); elsewhere the process group is used.
#[derive(Clone, Debug)]
enum TreeKill {
    #[cfg(windows)]
    Job(Arc<win_job::Job>),
    Pid(u32),
}

impl TreeKill {
    #[cfg(windows)]
    fn for_child(child: &tokio::process::Child) -> Option<Self> {
        let pid = child.id()?;
        let job = win_job::Job::new()?;
        if !job.assign(pid) {
            // Could not put it in a job (very short-lived process or no rights);
            // fall back to pid-based kill so we still try something.
            return Some(TreeKill::Pid(pid));
        }
        Some(TreeKill::Job(Arc::new(job)))
    }

    #[cfg(not(windows))]
    fn for_child(child: &tokio::process::Child) -> Option<Self> {
        child.id().map(TreeKill::Pid)
    }
}

async fn cleanup_tree(
    tree: &Option<TreeKill>,
    child: &mut tokio::process::Child,
    child_may_run: bool,
) {
    match tree {
        #[cfg(windows)]
        Some(TreeKill::Job(job)) => job.terminate(),
        #[cfg(windows)]
        Some(TreeKill::Pid(pid)) if child_may_run => kill_process_tree(Some(*pid), child).await,
        #[cfg(unix)]
        Some(TreeKill::Pid(pid)) if child_may_run => kill_process_tree(Some(*pid), child).await,
        _ => {}
    }
    if child_may_run {
        let _ = child.kill().await;
    }
}

async fn kill_process_tree(pid: Option<u32>, child: &mut tokio::process::Child) {
    if let Some(p) = pid {
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            let _ = Command::new("taskkill")
                .args(["/F", "/T", "/PID", &p.to_string()])
                .creation_flags(CREATE_NO_WINDOW)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await;
        }
        #[cfg(unix)]
        {
            // 直接调用 libc::kill，避免 fork/exec 外部 kill 命令以及依赖 PATH。
            if let Ok(pgid) = i32::try_from(p) {
                if pgid > 0 {
                    unsafe {
                        libc::kill(-pgid, libc::SIGKILL);
                    }
                }
            }
        }
    }
    let _ = child.kill().await;
}

/// Folds a single line that exceeds `max_chars` (shared helper in `tools::fold_long_line`).
#[cfg(test)]
fn fold_long_line(line: &str, max_chars: usize) -> String {
    crate::tools::fold_long_line(line, max_chars)
}

fn is_sensitive_env_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    const EXACT_SENSITIVE: &[&str] = &[
        "SSH_DSH_TOKEN",
        "SSH_MCP_APIKEY",
        "ANTIGRAVITY_CSRF_TOKEN",
        "ROUTERCODE_API_KEY",
        "VISION_API_KEY",
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "DEEPSEEK_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "OPENROUTER_API_KEY",
        "GROQ_API_KEY",
        "MISTRAL_API_KEY",
        "COHERE_API_KEY",
        "XAI_API_KEY",
        "TOGETHER_API_KEY",
        "AZURE_OPENAI_API_KEY",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "GITHUB_TOKEN",
        "GH_TOKEN",
        "GITLAB_TOKEN",
        "NPM_TOKEN",
    ];
    if EXACT_SENSITIVE.contains(&upper.as_str()) {
        return true;
    }
    if upper.starts_with("SSH_DSH_")
        || upper.starts_with("SSH_MCP_")
        || upper.starts_with("ANTIGRAVITY_")
        || upper.starts_with("PRAGENT_")
    {
        return true;
    }
    const SENSITIVE_SUFFIXES: &[&str] = &[
        "_TOKEN",
        "_API_KEY",
        "_APIKEY",
        "_SECRET",
        "_SECRET_KEY",
        "_PASSWORD",
        "_PASSWD",
        "_PRIVATE_KEY",
        "_ACCESS_KEY",
        "_CLIENT_SECRET",
    ];
    SENSITIVE_SUFFIXES.iter().any(|suf| upper.ends_with(suf))
}

/// Strips host/API/MCP secret environment variables from spawned `bash` shells so
/// shell commands and subagents cannot inspect credentials from the parent process env.
pub(crate) fn sanitize_child_env(cmd: &mut Command) {
    for (k, _) in std::env::vars_os() {
        let key_str = k.to_string_lossy();
        if is_sensitive_env_key(&key_str) {
            cmd.env_remove(&k);
        }
    }
}

fn signal_name(sig: i32) -> Option<&'static str> {
    match sig {
        1 => Some("SIGHUP"),
        2 => Some("SIGINT"),
        3 => Some("SIGQUIT"),
        6 => Some("SIGABRT"),
        9 => Some("SIGKILL"),
        13 => Some("SIGPIPE"),
        14 => Some("SIGALRM"),
        15 => Some("SIGTERM"),
        _ => None,
    }
}

fn normalize_process_exit(
    #[allow(unused_variables)] shell_flavor: ShellFlavor,
    status: std::process::ExitStatus,
) -> (Option<i32>, Option<i32>) {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(code) = status.code() {
            return (Some(code), None);
        }
        if let Some(sig) = status.signal() {
            return (Some(128 + sig), Some(sig));
        }
        (None, None)
    }
    #[cfg(not(unix))]
    {
        if let Some(code) = status.code() {
            // MSYS2 / Git Bash propagates POSIX waitpid status `(sig << 8)` when the
            // top-level shell itself exits by signal (e.g. `kill -TERM $$` -> 3840).
            if shell_flavor == ShellFlavor::Posix
                && code >= 256
                && code % 256 == 0
                && (1..=64).contains(&(code / 256))
            {
                let sig = code / 256;
                return (Some(128 + sig), Some(sig));
            }
            return (Some(code), None);
        }
        (None, None)
    }
}

#[cfg(windows)]
fn decode_win32_codepage(bytes: &[u8], codepage: u32) -> Option<String> {
    use windows_sys::Win32::Globalization::{MultiByteToWideChar, MB_ERR_INVALID_CHARS};
    if bytes.is_empty() {
        return Some(String::new());
    }
    let Ok(in_len) = i32::try_from(bytes.len()) else {
        return None;
    };
    // SAFETY: valid slice pointer and length passed to Win32 MultiByteToWideChar.
    unsafe {
        let needed = MultiByteToWideChar(
            codepage,
            MB_ERR_INVALID_CHARS,
            bytes.as_ptr(),
            in_len,
            std::ptr::null_mut(),
            0,
        );
        if needed <= 0 {
            return None;
        }
        let mut wide = vec![0u16; needed as usize];
        let written = MultiByteToWideChar(
            codepage,
            MB_ERR_INVALID_CHARS,
            bytes.as_ptr(),
            in_len,
            wide.as_mut_ptr(),
            needed,
        );
        if written <= 0 {
            return None;
        }
        String::from_utf16(&wide[..written as usize]).ok()
    }
}

/// Decodes shell output bytes to UTF-8 while recovering Windows OEM/ACP (e.g. CP936 GBK)
/// lines emitted by native Windows utilities such as `cmd` or unconfigured PowerShell.
pub(crate) fn decode_shell_output(bytes: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    let mut out = String::with_capacity(bytes.len());
    for (idx, chunk) in bytes.split(|&b| b == b'\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        if let Ok(s) = std::str::from_utf8(chunk) {
            out.push_str(s);
            continue;
        }
        #[cfg(windows)]
        {
            use windows_sys::Win32::Globalization::{CP_ACP, CP_OEMCP};
            if let Some(decoded) = decode_win32_codepage(chunk, CP_OEMCP)
                .or_else(|| decode_win32_codepage(chunk, CP_ACP))
            {
                out.push_str(&decoded);
                continue;
            }
        }
        out.push_str(&String::from_utf8_lossy(chunk));
    }
    out
}

// 仅在确实截过开头且余下字节为 UTF-8 时，跳过起始处不完整的字符。
pub(super) fn decode_shell_tail(bytes: &[u8], limit: usize, truncated: bool) -> String {
    let start = bytes.len().saturating_sub(limit);
    let tail = &bytes[start..];
    if start > 0 || truncated {
        let skip = tail
            .iter()
            .take(3)
            .take_while(|&&b| b & 0xc0 == 0x80)
            .count();
        if let Ok(s) = std::str::from_utf8(&tail[skip..]) {
            return s.to_owned();
        }
    }
    decode_shell_output(tail)
}

fn truncate_output_preview(full_text: &str, max_line_chars: usize) -> (String, usize, usize, bool) {
    // 末尾换行不单独占一行，否则截取尾部时可能只保留换行，丢掉真正的末行。
    let (body, suffix) = full_text
        .strip_suffix('\n')
        .map_or((full_text, ""), |s| (s, "\n"));
    let byte_cap = MAX_TOOL_BYTES - suffix.len();
    let total_lines = body.matches('\n').count() + 1;
    if total_lines <= MAX_TOOL_LINES {
        if full_text.len() <= MAX_TOOL_BYTES
            && !full_text
                .split('\n')
                .any(|line| line.chars().count() > max_line_chars)
        {
            return (full_text.to_string(), total_lines, full_text.len(), false);
        }
        let mut folded = String::new();
        for (idx, line) in body.split('\n').enumerate() {
            if idx > 0 {
                folded.push('\n');
            }
            folded.push_str(&crate::tools::fold_long_line(line, max_line_chars));
            if folded.len() > byte_cap {
                break;
            }
        }
        if folded.len() <= byte_cap {
            folded.push_str(suffix);
            let len = folded.len();
            return (folded, total_lines, len, true);
        }
    }

    // 保留头部（约 20% 字节）与尾部，确保早期报错和最终失败都可见。
    // 直接迭代源字符串而不为每行建索引：输出可能包含数百万条短行，全部收集进 Vec 纯属额外开销。
    let head_line_cap = MAX_TOOL_LINES / 4;
    let head_budget = if total_lines == 1 {
        byte_cap
    } else {
        byte_cap / 5
    };
    let mut head_lines: Vec<String> = Vec::new();
    let mut head_bytes = 0usize;
    for raw in body.split('\n').take(head_line_cap) {
        let folded = crate::tools::fold_long_line(raw, max_line_chars);
        let line = if folded.len() > head_budget {
            // 宽字符按字符数折叠后仍可能超出字节预算，单行命令也要保留末尾报错。
            let marker = " …[truncated]… ";
            let half = (head_budget - marker.len()) / 2;
            format!(
                "{}{marker}{}",
                truncate_utf8_prefix(&folded, half),
                truncate_utf8_suffix(&folded, half)
            )
        } else {
            folded
        };
        let add = line.len() + usize::from(!head_lines.is_empty());
        if head_bytes + add > head_budget && !head_lines.is_empty() {
            break;
        }
        head_bytes += add;
        head_lines.push(line);
    }

    let tail_line_cap = MAX_TOOL_LINES - head_lines.len();
    let tail_byte_cap = byte_cap.saturating_sub(head_bytes + 64);
    let remaining_after_head = total_lines.saturating_sub(head_lines.len());
    let mut tail_rev: Vec<String> = Vec::new();
    let mut tail_bytes = 0usize;
    for raw in body
        .split('\n')
        .rev()
        .take(tail_line_cap.min(remaining_after_head))
    {
        let folded = crate::tools::fold_long_line(raw, max_line_chars);
        let line = if tail_rev.is_empty() && folded.len() > tail_byte_cap {
            truncate_utf8_suffix(&folded, tail_byte_cap).to_string()
        } else {
            folded
        };
        let add = line.len() + usize::from(!tail_rev.is_empty());
        if tail_bytes + add > tail_byte_cap && !tail_rev.is_empty() {
            break;
        }
        tail_bytes += add;
        tail_rev.push(line);
    }
    tail_rev.reverse();

    let omitted_lines = total_lines.saturating_sub(head_lines.len() + tail_rev.len());
    let head_join = head_lines.join("\n");
    let tail_join = tail_rev.join("\n");
    let mut rendered = String::new();
    if !head_lines.is_empty() && !tail_rev.is_empty() {
        rendered.push_str(&head_join);
        if omitted_lines > 0 {
            rendered.push_str(&format!(
                "\n\n... [truncated {omitted_lines} middle lines] ...\n\n"
            ));
        } else {
            rendered.push('\n');
        }
        rendered.push_str(&tail_join);
    } else if !tail_rev.is_empty() {
        rendered = tail_join;
    } else {
        rendered = head_join;
    }
    rendered.push_str(suffix);
    let kept_lines = head_lines.len() + tail_rev.len();
    let kept_bytes = rendered.len();
    (rendered, kept_lines, kept_bytes, true)
}

/// Returns `(text, truncated, full_output_path)`.
#[allow(clippy::too_many_arguments)]
fn tail_truncate_and_spill(
    full_text: &str,
    total_bytes: usize,
    full_log_path: &std::path::Path,
    max_line_chars: usize,
) -> AppResult<(String, bool, Option<String>)> {
    let (kept, kept_lines, kept_bytes, trimmed) =
        truncate_output_preview(full_text, max_line_chars);
    if !trimmed && total_bytes <= MAX_TOOL_BYTES {
        if full_log_path.exists() {
            let _ = std::fs::remove_file(full_log_path);
        }
        return Ok((kept, false, None));
    }

    if !full_log_path.exists() {
        use std::io::Write;
        if let Some(parent) = full_log_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut f = open_log_file(full_log_path)?;
        f.write_all(full_text.as_bytes())?;
    }

    let temp_str = format_display_path(full_log_path);
    let result = format!(
        "{kept}\n\n[Output truncated: showing {kept_lines} head+tail lines ({kept_bytes} bytes); full output ({total_bytes} bytes) saved to: {temp_str}]"
    );
    Ok((result, true, Some(temp_str)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_default_prefers_git_bash_then_pwsh_then_powershell() {
        let win_ps = r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe".to_string();

        // 1. Both Git Bash and pwsh installed -> Git Bash wins
        let res1 = select_windows_default_from(
            Some(r"C:\Program Files\Git\bin\bash.exe".to_string()),
            Some(r"C:\Program Files\PowerShell\7\pwsh.exe".to_string()),
            win_ps.clone(),
        );
        assert_eq!(res1.display_name, "Git Bash");
        assert_eq!(res1.flavor, ShellFlavor::Posix);

        // 2. Git Bash missing, pwsh installed -> PowerShell 7 wins
        let res2 = select_windows_default_from(
            None,
            Some(r"C:\Program Files\PowerShell\7\pwsh.exe".to_string()),
            win_ps.clone(),
        );
        assert_eq!(res2.display_name, "PowerShell 7 (pwsh)");
        assert_eq!(res2.flavor, ShellFlavor::PowerShell);

        // 3. Neither pwsh nor Git Bash installed -> Windows PowerShell fallback
        let res3 = select_windows_default_from(None, None, win_ps.clone());
        assert_eq!(res3.display_name, "Windows PowerShell");
        assert_eq!(res3.program, win_ps);
        assert_eq!(res3.flavor, ShellFlavor::PowerShell);
    }

    #[test]
    fn custom_overrides_and_presets_resolve_proper_flavors() {
        let pwsh = detect_shell(Some("pwsh"));
        assert_eq!(pwsh.display_name, "PowerShell 7 (pwsh)");
        assert_eq!(pwsh.flavor, ShellFlavor::PowerShell);

        let git_bash = detect_shell(Some("git-bash"));
        assert_eq!(git_bash.display_name, "Git Bash");
        assert_eq!(git_bash.flavor, ShellFlavor::Posix);

        let win_ps = detect_shell(Some("powershell"));
        assert_eq!(win_ps.display_name, "Windows PowerShell");
        assert_eq!(win_ps.flavor, ShellFlavor::PowerShell);

        let custom_cmd = detect_shell(Some(r"C:\Windows\System32\cmd.exe"));
        assert_eq!(custom_cmd.flavor, ShellFlavor::Cmd);

        let custom_zsh = detect_shell(Some("/usr/local/bin/zsh"));
        assert_eq!(custom_zsh.flavor, ShellFlavor::Posix);
        assert_eq!(custom_zsh.program, "/usr/local/bin/zsh");

        let custom_win_ps = detect_shell(Some(
            r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
        ));
        assert_eq!(custom_win_ps.flavor, ShellFlavor::PowerShell);
        assert!(custom_win_ps.is_windows_powershell());
        assert!(!pwsh.is_windows_powershell());
    }

    #[test]
    fn fold_long_line_keeps_short_lines_intact() {
        assert_eq!(fold_long_line("hello", 2000), "hello");
        assert_eq!(fold_long_line("", 2000), "");
    }

    #[test]
    fn fold_long_line_folds_middle_and_reports_dropped_chars() {
        let line = "a".repeat(5000);
        let folded = fold_long_line(&line, 2000);
        assert!(folded.contains("…[3000 chars folded]…"), "{folded}");
        assert!(folded.starts_with(&"a".repeat(1000)));
        assert!(folded.ends_with(&"a".repeat(1000)));
        // Head + marker + tail must be far shorter than the original.
        assert!(folded.len() < 2200, "folded len = {}", folded.len());
    }

    #[test]
    fn fold_long_line_respects_char_boundaries() {
        // 3000 CJK chars (3 bytes each). Folding must not split a code point.
        let line = "中".repeat(3000);
        let folded = fold_long_line(&line, 2000);
        assert!(folded.contains("…[1000 chars folded]…"));
        assert!(folded.chars().count() < 2100);
    }

    #[test]
    fn spill_folds_long_single_line_even_when_under_byte_cap() {
        // One line of 50k chars is under MAX_TOOL_BYTES? No — 50k bytes > 50KB cap,
        // so use a line that is long by char count but the whole output is small
        // enough that only the fold rule triggers truncation.
        let long_line = "x".repeat(3000);
        let text = format!("start\n{long_line}\nend");
        assert!(text.len() < MAX_TOOL_BYTES);
        let dir = std::env::temp_dir().join(format!("pragent-bash-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("x.log");
        std::fs::write(&log, b"").unwrap();
        let (out, truncated, path) =
            tail_truncate_and_spill(&text, text.len(), &log, 1000).unwrap();
        assert!(truncated);
        assert!(path.is_some());
        assert!(out.contains("…[2000 chars folded]…"), "{out}");
        assert!(out.starts_with("start\nxxx"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stream_preserves_utf8_across_pipe_reads() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let tx = Some(tx);
        let mut remaining = MAX_STREAM_BYTES;
        let mut decoder = encoding_rs::UTF_8.new_decoder_without_bom_handling();
        for part in "开始 🌱 完成".as_bytes().chunks(2) {
            emit_stream_chunk(&tx, &mut remaining, "stdout", part, &mut decoder);
        }
        emit_stream_chunk(&tx, &mut remaining, "stdout", &[], &mut decoder);
        let mut actual = String::new();
        while let Ok((_, chunk)) = rx.try_recv() {
            actual.push_str(&chunk);
        }
        assert_eq!(actual, "开始 🌱 完成");
    }

    #[test]
    fn stream_budget_never_splits_a_character() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let tx = Some(tx);
        let mut remaining = 5;
        let mut decoder = encoding_rs::UTF_8.new_decoder_without_bom_handling();
        emit_stream_chunk(
            &tx,
            &mut remaining,
            "stderr",
            "中文".as_bytes(),
            &mut decoder,
        );
        emit_stream_chunk(&tx, &mut remaining, "stderr", b"later", &mut decoder);
        assert_eq!(rx.try_recv().unwrap(), ("stderr".into(), "中".into()));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn single_wide_line_keeps_final_error_with_or_without_newline() {
        for suffix in ["", "\n"] {
            let text = format!("HEAD{}FINAL_ERROR{suffix}", "界".repeat(20_001));
            let (out, _, bytes, truncated) = truncate_output_preview(&text, MAX_LINE_CHARS_LIMIT);
            assert!(truncated && bytes <= MAX_TOOL_BYTES);
            assert!(out.starts_with("HEAD") && out.ends_with(&format!("FINAL_ERROR{suffix}")));
        }
    }

    #[test]
    fn truncate_preview_keeps_head_when_head_and_tail_cover_all_lines() {
        let first = format!("HEAD_START{}", "中".repeat(20_001));
        let second = format!("{}TAIL_END", "中".repeat(20_001));
        let text = format!("{first}\n{second}");
        let (out, kept_lines, kept_bytes, truncated) = truncate_output_preview(&text, 20_000);
        assert!(truncated);
        assert_eq!(kept_lines, 2);
        assert_eq!(kept_bytes, out.len());
        assert!(
            out.len() <= MAX_TOOL_BYTES,
            "preview too large: {}",
            out.len()
        );
        assert!(
            out.contains("HEAD_START"),
            "head lost: {}",
            preview_head(&out)
        );
        assert!(out.contains("TAIL_END"), "tail lost");
    }

    #[test]
    fn truncate_preview_caps_folded_utf8_lines_within_byte_budget() {
        let first = format!("FIRST_HEAD{}", "中".repeat(20_001));
        let middle = "文".repeat(20_001);
        let last = format!("{}LAST_TAIL", "中".repeat(20_001));
        let text = format!("{first}\n{middle}\n{last}");
        let (out, kept_lines, kept_bytes, truncated) = truncate_output_preview(&text, 20_000);
        assert!(truncated);
        assert_eq!(kept_lines, 2);
        assert_eq!(kept_bytes, out.len());
        assert!(
            out.len() <= MAX_TOOL_BYTES,
            "preview too large: {}",
            out.len()
        );
        assert!(
            out.contains("FIRST_HEAD"),
            "head lost: {}",
            preview_head(&out)
        );
        assert!(out.contains("LAST_TAIL"), "tail lost");
        assert!(
            out.contains("truncated 1 middle lines"),
            "{}",
            preview_head(&out)
        );
    }

    fn preview_head(s: &str) -> String {
        s.chars().take(80).collect()
    }

    #[test]
    fn truncate_preview_handles_many_short_lines() {
        let text = (0..100_000)
            .map(|i| format!("line-{i}"))
            .collect::<Vec<_>>()
            .join("\n");
        let (out, kept_lines, kept_bytes, truncated) = truncate_output_preview(&text, 2000);
        assert!(truncated);
        assert_eq!(kept_bytes, out.len());
        assert!(kept_lines <= MAX_TOOL_LINES);
        assert!(
            out.len() <= MAX_TOOL_BYTES,
            "preview too large: {}",
            out.len()
        );
        assert!(out.contains("line-0\n"), "head lost");
        assert!(out.contains("\nline-99999"), "tail lost");
        assert!(out.contains("98000 middle lines"), "{}", preview_head(&out));
    }

    #[test]
    fn job_id_validation() {
        assert!(is_valid_job_id("bash-1"));
        assert!(is_valid_job_id("bash-99999"));
        assert!(!is_valid_job_id(""));
        assert!(!is_valid_job_id("bash-"));
        assert!(!is_valid_job_id("bash-abc"));
        assert!(!is_valid_job_id("job-1"));
        assert!(!is_valid_job_id("bash-1; rm -rf /"));
    }

    #[test]
    fn sensitive_env_key_detection() {
        assert!(is_sensitive_env_key("SSH_DSH_TOKEN"));
        assert!(is_sensitive_env_key("SSH_MCP_APIKEY"));
        assert!(is_sensitive_env_key("ANTIGRAVITY_CSRF_TOKEN"));
        assert!(is_sensitive_env_key("OPENAI_API_KEY"));
        assert!(is_sensitive_env_key("CUSTOM_SERVICE_SECRET"));
        assert!(!is_sensitive_env_key("PATH"));
        assert!(!is_sensitive_env_key("HOME"));
        assert!(!is_sensitive_env_key("USERPROFILE"));
        assert!(!is_sensitive_env_key("SSH_AUTH_SOCK"));
    }

    #[cfg(windows)]
    #[test]
    fn win32_cp936_decodes_chinese_bytes_and_keeps_utf8() {
        // "中文测试" encoded in CP936 (GBK)
        let gbk = [0xD6u8, 0xD0, 0xCE, 0xC4, 0xB2, 0xE2, 0xCA, 0xD4];
        assert_eq!(
            decode_win32_codepage(&gbk, 936).as_deref(),
            Some("中文测试")
        );
        assert_eq!(decode_shell_output("UTF8中文\n".as_bytes()), "UTF8中文\n");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn powershell_preserves_direct_test_exit_codes() {
        if where_resolve("node.exe").is_none() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("pragent-ps-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("fail.mjs"), "throw Error('测试失败');").unwrap();
        std::fs::write(dir.join("pass.mjs"), "export {};").unwrap();
        let (win_ps, installed) = find_win_powershell_program();
        for program in [installed.then_some(win_ps), find_pwsh_program()]
            .into_iter()
            .flatten()
        {
            let ctx = ToolContext {
                cwd: dir.clone(),
                shell_path_override: Some(program),
                ..Default::default()
            };
            for (file, code) in [("fail.mjs", 1), ("pass.mjs", 0)] {
                let out = BashTool
                    .execute(
                        json!({"command":format!("node --test {file}")}),
                        &ctx,
                        CancellationToken::new(),
                    )
                    .await
                    .unwrap();
                assert_eq!(out.details.unwrap()["exitCode"], code, "{file}");
                assert_eq!(out.is_error, code != 0);
            }
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cmd_invocation_keeps_the_command_verbatim() {
        let shell = ResolvedShell {
            program: r"C:\Windows\System32\cmd.exe".to_string(),
            flavor: ShellFlavor::Cmd,
            display_name: "Command Prompt (cmd.exe)".to_string(),
        };
        let command = "echo out & echo err 1>&2 & exit /b 7";
        let cmd = build_shell_invocation(&shell, command);
        let argv = cmd.as_std().get_args().collect::<Vec<_>>();
        assert_eq!(argv, ["/d", "/s", "/c", command]);
    }

    #[cfg(windows)]
    #[test]
    fn wsl_launcher_keeps_argv_instead_of_relying_on_windows_env_imports() {
        let shell = detect_shell(Some(r"C:\Windows\System32\bash.exe"));
        let command = build_shell_invocation(&shell, "printf hello");
        let mut args = command.as_std().get_args();
        assert_eq!(args.next().unwrap(), "-c");
        assert!(args
            .next()
            .unwrap()
            .to_string_lossy()
            .contains("printf hello"));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn cmd_captures_stderr_from_every_compound_segment_and_keeps_exit_code() {
        let (program, installed) = find_cmd_program();
        if !installed {
            return;
        }
        let dir = std::env::temp_dir().join(format!("pragent-bash-cmd-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            shell_path_override: Some(program),
            ..Default::default()
        };
        let out = BashTool
            .execute(
                json!({
                    "command": "echo out1 & echo err1 1>&2 & echo out2 & exit /b 7"
                }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        let crate::llm::ToolResultContentPart::Text { text } = &out.content[0] else {
            panic!("expected text output");
        };
        assert!(text.contains("out1"), "{text}");
        assert!(
            text.contains("err1"),
            "stderr from the first segment was lost: {text}"
        );
        assert!(text.contains("out2"), "{text}");
        assert_eq!(
            out.details.as_ref().and_then(|d| d["exitCode"].as_i64()),
            Some(7)
        );
        assert!(out.is_error);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn bash_definition_requires_one_execution_mode() {
        let schema = BashTool.definition().parameters;
        assert_eq!(
            schema["anyOf"],
            json!([
                { "required": ["command"] },
                { "required": ["job_id"] }
            ])
        );
        assert_eq!(schema["properties"]["command"]["pattern"], "\\S");
        assert_eq!(schema["properties"]["job_id"]["pattern"], "\\S");
        let timeout = &schema["properties"]["timeout"];
        assert_eq!(timeout["type"], "integer");
        assert_eq!(timeout["minimum"], 1);
        assert_eq!(timeout["maximum"], 86400);
        assert!(timeout["description"]
            .as_str()
            .unwrap()
            .contains("whole number of seconds"));
    }

    #[test]
    fn bash_definition_exposes_description_before_command() {
        let def = BashTool.definition();
        let props = def.parameters["properties"].as_object().unwrap();
        assert!(props.get("description").is_some());
        assert!(props.get("command").is_some());
    }
}
