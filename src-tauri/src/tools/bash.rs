use std::process::Stdio;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::json;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::error::AppResult;
use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::tools::{
    truncate_utf8_prefix, truncate_utf8_suffix, AgentTool, ToolContext, ToolExecutionOutput,
    MAX_TOOL_BYTES, MAX_TOOL_LINES,
};

const MAX_IN_MEMORY_BYTES: usize = 10 * 1024 * 1024; // 10MB cap
const MAX_STREAM_BYTES: usize = 2 * 1024 * 1024; // live UI stream cap
const DEFAULT_TIMEOUT_SECS: u64 = 300;

pub fn bash_logs_dir() -> std::path::PathBuf {
    std::env::temp_dir().join("pragent-bash-logs")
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

#[async_trait]
impl AgentTool for BashTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "bash".to_string(),
            description: "Execute a shell command in the workspace directory. Output is tail-truncated to 2000 lines or 50KB (full output is saved to a temp file if truncated).".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "command": { "type": "string", "description": "Shell command to execute" },
                    "timeout": { "type": "integer", "minimum": 1, "description": "Optional timeout in seconds (defaults to 300)" }
                },
                "required": ["command"]
            }),
        }
    }

    async fn execute(
        &self,
        args: serde_json::Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        let command_str = args
            .get("command")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if command_str.is_empty() {
            return Ok(ToolExecutionOutput {
                content: vec![ToolResultContentPart::Text {
                    text: "Missing required parameter: command".to_string(),
                }],
                is_error: true,
                details: None,
            });
        }
        cleanup_old_bash_logs();

        let timeout_secs = args
            .get("timeout")
            .and_then(|v| v.as_u64())
            .map(|n| n.max(1))
            .unwrap_or(DEFAULT_TIMEOUT_SECS);
        let shell = detect_shell(ctx.shell_path_override.as_deref());

        let mut cmd = Command::new(&shell.program);
        cmd.current_dir(&ctx.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        #[cfg(unix)]
        {
            cmd.process_group(0);
        }

        match shell.flavor {
            ShellFlavor::PowerShell => {
                let wrapped = format!(
                    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; {command_str}"
                );
                cmd.args(["-NoProfile", "-NonInteractive", "-Command", &wrapped]);
            }
            ShellFlavor::Cmd => {
                // cmd.exe does not understand MSVC-style `\"` escaping, so pass the command
                // verbatim; with `/s` cmd strips exactly the outer pair of quotes.
                cmd.args(["/d", "/s", "/c"]);
                #[cfg(windows)]
                cmd.raw_arg(format!("\"{command_str}\""));
                #[cfg(not(windows))]
                cmd.arg(command_str);
            }
            ShellFlavor::Posix => {
                cmd.args(["-c", command_str]);
            }
        }

        let mut child = cmd.spawn()?;
        let pid = child.id();

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let buffer = Arc::new(Mutex::new(Vec::<u8>::new()));
        let stream_budget = Arc::new(AtomicUsize::new(0));
        let total_output_bytes = Arc::new(AtomicUsize::new(0));
        let log_dir = bash_logs_dir();
        let _ = std::fs::create_dir_all(&log_dir);
        let full_log_path = log_dir.join(format!("pi-bash-{}.log", uuid::Uuid::new_v4()));
        let full_log_file = Arc::new(Mutex::new({
            use std::io::Write;
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = opts.open(&full_log_path)?;
            let _ = file.flush();
            file
        }));

        let out_handle = stdout.map(|mut s| {
            let buf = Arc::clone(&buffer);
            let tx = ctx.output_tx.clone();
            let budget = Arc::clone(&stream_budget);
            let total = Arc::clone(&total_output_bytes);
            let log_file = Arc::clone(&full_log_file);
            tokio::spawn(async move {
                let mut tmp = [0u8; 4096];
                while let Ok(n) = s.read(&mut tmp).await {
                    if n == 0 {
                        break;
                    }
                    let slice = &tmp[..n];
                    total.fetch_add(n, Ordering::Relaxed);
                    if let Ok(mut f) = log_file.lock() {
                        use std::io::Write;
                        let _ = f.write_all(slice);
                    }
                    {
                        let mut guard = buf.lock().unwrap_or_else(|e| e.into_inner());
                        guard.extend_from_slice(slice);
                        // Trim only past 2x cap: amortized O(1) per byte instead of a 10MB memmove per read.
                        if guard.len() > 2 * MAX_IN_MEMORY_BYTES {
                            let excess = guard.len() - MAX_IN_MEMORY_BYTES;
                            guard.drain(..excess);
                        }
                    }
                    emit_stream_chunk(&tx, &budget, "stdout", slice);
                }
            })
        });

        let err_handle = stderr.map(|mut s| {
            let buf = Arc::clone(&buffer);
            let tx = ctx.output_tx.clone();
            let budget = Arc::clone(&stream_budget);
            let total = Arc::clone(&total_output_bytes);
            let log_file = Arc::clone(&full_log_file);
            tokio::spawn(async move {
                let mut tmp = [0u8; 4096];
                while let Ok(n) = s.read(&mut tmp).await {
                    if n == 0 {
                        break;
                    }
                    let slice = &tmp[..n];
                    total.fetch_add(n, Ordering::Relaxed);
                    if let Ok(mut f) = log_file.lock() {
                        use std::io::Write;
                        let _ = f.write_all(slice);
                    }
                    {
                        let mut guard = buf.lock().unwrap_or_else(|e| e.into_inner());
                        guard.extend_from_slice(slice);
                        // Trim only past 2x cap: amortized O(1) per byte instead of a 10MB memmove per read.
                        if guard.len() > 2 * MAX_IN_MEMORY_BYTES {
                            let excess = guard.len() - MAX_IN_MEMORY_BYTES;
                            guard.drain(..excess);
                        }
                    }
                    emit_stream_chunk(&tx, &budget, "stderr", slice);
                }
            })
        });

        let mut timed_out = false;
        let mut aborted = false;

        let exit_status = tokio::select! {
            _ = cancel.cancelled() => {
                aborted = true;
                kill_process_tree(pid, &mut child).await;
                None
            }
            _ = tokio::time::sleep(Duration::from_secs(timeout_secs)) => {
                timed_out = true;
                kill_process_tree(pid, &mut child).await;
                None
            }
            status = child.wait() => Some(status?),
        };

        if let Some(h) = out_handle {
            let abort_handle = h.abort_handle();
            if tokio::time::timeout(Duration::from_millis(500), h)
                .await
                .is_err()
            {
                abort_handle.abort();
            }
        }
        if let Some(h) = err_handle {
            let abort_handle = h.abort_handle();
            if tokio::time::timeout(Duration::from_millis(500), h)
                .await
                .is_err()
            {
                abort_handle.abort();
            }
        }
        if let Ok(f) = full_log_file.lock() {
            let _ = f.sync_all();
        }
        drop(full_log_file);

        let raw_bytes = {
            let guard = buffer.lock().unwrap_or_else(|e| e.into_inner());
            guard[guard.len().saturating_sub(MAX_IN_MEMORY_BYTES)..].to_vec()
        };
        let full_text = String::from_utf8_lossy(&raw_bytes).replace("\r\n", "\n");
        let total_bytes = total_output_bytes.load(Ordering::Relaxed);
        let (mut output_text, truncated, full_path) =
            tail_truncate_and_spill(&full_text, total_bytes, &full_log_path)?;

        if aborted {
            output_text.push_str("\n\n[Command aborted by user]");
        } else if timed_out {
            output_text.push_str(&format!(
                "\n\n[Command timed out after {} seconds]",
                timeout_secs
            ));
        }

        let exit_code = exit_status.and_then(|s| s.code());
        let is_error = aborted || timed_out || exit_code.map(|c| c != 0).unwrap_or(true);

        if let Some(code) = exit_code {
            if code != 0 {
                output_text.push_str(&format!("\n\nCommand exited with code {code}"));
            }
        }
        if output_text.trim().is_empty() {
            output_text = "(no output)".to_string();
        }

        Ok(ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text { text: output_text }],
            is_error,
            details: Some(json!({
                "truncated": truncated,
                "fullOutputPath": full_path,
                "exitCode": exit_code
            })),
        })
    }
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
    budget: &AtomicUsize,
    stream: &str,
    slice: &[u8],
) {
    let Some(sender) = tx else { return };
    let prev = budget.fetch_add(slice.len(), Ordering::Relaxed);
    if prev >= MAX_STREAM_BYTES {
        return;
    }
    let allowed = (MAX_STREAM_BYTES - prev).min(slice.len());
    let raw = String::from_utf8_lossy(&slice[..allowed]);
    let text = truncate_utf8_prefix(&raw, allowed);
    if !text.is_empty() {
        let _ = sender.send((stream.to_string(), text.to_string()));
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
            let _ = Command::new("kill")
                .args(["-9", &format!("-{p}")])
                .status()
                .await;
        }
    }
    let _ = child.kill().await;
}

fn tail_truncate_and_spill(
    full_text: &str,
    total_bytes: usize,
    full_log_path: &std::path::Path,
) -> AppResult<(String, bool, Option<String>)> {
    let lines: Vec<&str> = full_text.split('\n').collect();
    let total_lines = lines.len();

    if total_bytes <= MAX_TOOL_BYTES && total_lines <= MAX_TOOL_LINES {
        let _ = std::fs::remove_file(full_log_path);
        return Ok((full_text.to_string(), false, None));
    }

    // Keep last MAX_TOOL_LINES lines, then cap to last MAX_TOOL_BYTES
    let start_line = total_lines.saturating_sub(MAX_TOOL_LINES);
    let tail_lines_str = lines[start_line..].join("\n");
    let kept = truncate_utf8_suffix(&tail_lines_str, MAX_TOOL_BYTES).to_string();
    let kept_lines = kept.split('\n').count();
    let kept_bytes = kept.len();
    let temp_str = full_log_path.to_string_lossy().to_string();

    let result = format!(
        "{kept}\n\n[Output truncated: showing last {kept_lines} lines ({kept_bytes} bytes); full output ({total_bytes} bytes) saved to: {temp_str}]"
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
}
