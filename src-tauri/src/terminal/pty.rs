use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};

use dashmap::DashMap;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;

use crate::error::{AppError, AppResult};
use crate::tools::bash::detect_shell;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TerminalEvent {
    Data {
        chunk: String,
    },
    Exit {
        #[serde(rename = "exitCode")]
        exit_code: Option<u32>,
    },
}

pub struct PtyInstance {
    pub master: Mutex<Box<dyn MasterPty + Send>>,
    pub writer: Mutex<Box<dyn Write + Send>>,
    pub child: Mutex<Box<dyn portable_pty::Child + Send + Sync>>,
}

pub struct TerminalManager {
    instances: Arc<DashMap<String, Arc<PtyInstance>>>,
}

impl TerminalManager {
    pub fn new() -> Self {
        Self {
            instances: Arc::new(DashMap::new()),
        }
    }

    pub fn spawn(
        &self,
        cwd: &Path,
        cols: u16,
        rows: u16,
        shell_override: Option<&str>,
        on_data: Channel<TerminalEvent>,
    ) -> AppResult<(String, String)> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: rows.max(4),
                cols: cols.max(10),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| AppError::Terminal(format!("Failed to open PTY: {e}")))?;

        let shell = resolve_interactive_shell(shell_override);
        let mut cmd = CommandBuilder::new(&shell.0);
        cmd.cwd(cwd);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| AppError::Terminal(format!("Failed to spawn shell {}: {e}", shell.0)))?;
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| AppError::Terminal(format!("Failed to clone PTY reader: {e}")))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| AppError::Terminal(format!("Failed to take PTY writer: {e}")))?;

        let id = uuid::Uuid::new_v4().to_string();
        let instance = Arc::new(PtyInstance {
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            child: Mutex::new(child),
        });
        self.instances.insert(id.clone(), Arc::clone(&instance));

        let instances_arc = Arc::clone(&self.instances);
        let id_for_thread = id.clone();
        let inst_weak = Arc::downgrade(&instance);
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            let mut utf8_pending: Vec<u8> = Vec::new();
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        utf8_pending.extend_from_slice(&buf[..n]);
                        let chunk = drain_valid_utf8_prefix(&mut utf8_pending, false);
                        if !chunk.is_empty() && on_data.send(TerminalEvent::Data { chunk }).is_err()
                        {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            if !utf8_pending.is_empty() {
                let tail = drain_valid_utf8_prefix(&mut utf8_pending, true);
                if !tail.is_empty() {
                    let _ = on_data.send(TerminalEvent::Data { chunk: tail });
                }
            }
            let exit_code = if let Some((_, removed_inst)) = instances_arc.remove(&id_for_thread) {
                removed_inst
                    .child
                    .lock()
                    .ok()
                    .and_then(|mut c| c.wait().ok())
                    .map(|s| s.exit_code())
            } else {
                inst_weak.upgrade().and_then(|inst| {
                    inst.child
                        .lock()
                        .ok()
                        .and_then(|mut c| c.try_wait().ok().flatten())
                        .map(|s| s.exit_code())
                })
            };
            let _ = on_data.send(TerminalEvent::Exit { exit_code });
        });

        Ok((id, shell.1))
    }

    pub fn write(&self, terminal_id: &str, data: &str) -> AppResult<()> {
        let inst = self
            .instances
            .get(terminal_id)
            .ok_or_else(|| AppError::NotFound(format!("Terminal not found: {terminal_id}")))?;
        let mut writer = inst
            .writer
            .lock()
            .map_err(|_| AppError::Terminal("PTY writer lock poisoned".to_string()))?;
        writer.write_all(data.as_bytes())?;
        writer.flush()?;
        Ok(())
    }

    pub fn resize(&self, terminal_id: &str, cols: u16, rows: u16) -> AppResult<()> {
        let inst = self
            .instances
            .get(terminal_id)
            .ok_or_else(|| AppError::NotFound(format!("Terminal not found: {terminal_id}")))?;
        let master = inst
            .master
            .lock()
            .map_err(|_| AppError::Terminal("PTY master lock poisoned".to_string()))?;
        master
            .resize(PtySize {
                rows: rows.max(4),
                cols: cols.max(10),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| AppError::Terminal(format!("Resize failed: {e}")))?;
        Ok(())
    }

    pub fn kill(&self, terminal_id: &str) -> AppResult<()> {
        if let Some((_, inst)) = self.instances.remove(terminal_id) {
            if let Ok(mut child) = inst.child.lock() {
                if let Some(pid) = child.process_id() {
                    #[cfg(windows)]
                    {
                        use std::os::windows::process::CommandExt;
                        const CREATE_NO_WINDOW: u32 = 0x08000000;
                        let _ = std::process::Command::new("taskkill")
                            .args(["/F", "/T", "/PID", &pid.to_string()])
                            .creation_flags(CREATE_NO_WINDOW)
                            .stdout(std::process::Stdio::null())
                            .stderr(std::process::Stdio::null())
                            .status();
                    }
                    #[cfg(unix)]
                    {
                        // portable-pty creates the shell as its own process-group leader;
                        // negative pid kills the shell and its children (npm, node, etc.).
                        let _ = std::process::Command::new("kill")
                            .args(["-9", &format!("-{pid}")])
                            .status();
                    }
                }
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        Ok(())
    }

    pub fn kill_all(&self) {
        let keys: Vec<String> = self.instances.iter().map(|e| e.key().clone()).collect();
        for k in keys {
            let _ = self.kill(&k);
        }
    }
}

fn drain_valid_utf8_prefix(buf: &mut Vec<u8>, flush_all: bool) -> String {
    if buf.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    loop {
        match std::str::from_utf8(buf) {
            Ok(s) => {
                out.push_str(s);
                buf.clear();
                break;
            }
            Err(e) => {
                let valid_up_to = e.valid_up_to();
                if valid_up_to > 0 {
                    out.push_str(&String::from_utf8_lossy(&buf[..valid_up_to]));
                    buf.drain(..valid_up_to);
                }
                match e.error_len() {
                    Some(bad_len) => {
                        out.push('\u{FFFD}');
                        let drain_n = bad_len.min(buf.len());
                        buf.drain(..drain_n);
                    }
                    None => {
                        if flush_all && !buf.is_empty() {
                            out.push('\u{FFFD}');
                            buf.clear();
                        }
                        break;
                    }
                }
            }
        }
    }
    out
}

impl Default for TerminalManager {
    fn default() -> Self {
        Self::new()
    }
}

fn resolve_interactive_shell(override_path: Option<&str>) -> (String, String) {
    if let Some(p) = override_path {
        if !p.trim().is_empty() {
            return (p.trim().to_string(), p.trim().to_string());
        }
    }
    #[cfg(windows)]
    {
        let resolved = detect_shell(None);
        if resolved.is_powershell {
            return (resolved.program, resolved.display_name);
        }
        // In interactive terminal on Windows, prefer pwsh/powershell unless user overrode
        #[allow(unused_imports)]
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        if std::process::Command::new("where.exe")
            .arg("pwsh.exe")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
        {
            return ("pwsh.exe".to_string(), "PowerShell 7".to_string());
        }
        ("powershell.exe".to_string(), "PowerShell".to_string())
    }
    #[cfg(not(windows))]
    {
        let sh = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string());
        let name = Path::new(&sh)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("shell")
            .to_string();
        (sh, name)
    }
}
