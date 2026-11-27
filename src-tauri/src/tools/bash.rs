use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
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

#[derive(Debug, Clone)]
pub struct ResolvedShell {
    pub program: String,
    pub is_powershell: bool,
    pub display_name: String,
}

pub fn detect_shell(override_path: Option<&str>) -> ResolvedShell {
    if let Some(custom) = override_path {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let lower = trimmed.to_ascii_lowercase();
            let is_ps = lower.contains("pwsh") || lower.contains("powershell");
            return ResolvedShell {
                program: trimmed.to_string(),
                is_powershell: is_ps,
                display_name: trimmed.to_string(),
            };
        }
    }

    #[cfg(windows)]
    {
        // Prefer Git Bash if installed for high compatibility with Unix-style agent commands
        let candidates = [
            r"C:\Program Files\Git\bin\bash.exe",
            r"C:\Program Files (x86)\Git\bin\bash.exe",
        ];
        for cand in candidates {
            if std::path::Path::new(cand).exists() {
                return ResolvedShell {
                    program: cand.to_string(),
                    is_powershell: false,
                    display_name: "Git Bash".to_string(),
                };
            }
        }
        if which_exists("pwsh.exe") {
            return ResolvedShell {
                program: "pwsh.exe".to_string(),
                is_powershell: true,
                display_name: "PowerShell 7 (pwsh)".to_string(),
            };
        }
        ResolvedShell {
            program: "powershell.exe".to_string(),
            is_powershell: true,
            display_name: "Windows PowerShell".to_string(),
        }
    }

    #[cfg(not(windows))]
    {
        if std::path::Path::new("/bin/bash").exists() {
            ResolvedShell {
                program: "/bin/bash".to_string(),
                is_powershell: false,
                display_name: "bash".to_string(),
            }
        } else {
            ResolvedShell {
                program: "/bin/sh".to_string(),
                is_powershell: false,
                display_name: "sh".to_string(),
            }
        }
    }
}

#[cfg(windows)]
fn which_exists(exe: &str) -> bool {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    std::process::Command::new("where.exe")
        .arg(exe)
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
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

        if shell.is_powershell {
            let wrapped = format!(
                "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; {command_str}"
            );
            cmd.args(["-NoProfile", "-NonInteractive", "-Command", &wrapped]);
        } else {
            cmd.args(["-c", command_str]);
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
    let now = std::time::SystemTime::now();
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
            let _ = Command::new("taskkill")
                .args(["/F", "/T", "/PID", &p.to_string()])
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
