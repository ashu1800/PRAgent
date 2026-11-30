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
        if !cwd.is_dir() {
            return Err(AppError::Terminal(format!(
                "Working directory does not exist: {}",
                cwd.display()
            )));
        }
        let shell = resolve_interactive_shell(shell_override);
        let mut command = CommandBuilder::new(&shell.0);
        command.cwd(cwd);
        self.spawn_command(command, shell.1, cols, rows, on_data)
    }

    pub(crate) fn spawn_command(
        &self,
        mut command: CommandBuilder,
        name: String,
        cols: u16,
        rows: u16,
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

        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");

        let child = pair
            .slave
            .spawn_command(command)
            .map_err(|e| AppError::Terminal(format!("Failed to spawn terminal {name}: {e}")))?;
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
        let id_for_waiter = id.clone();
        // Shared state between the reader thread and the exit-poller below.
        let reader_done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let exit_sent = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let waiter_inst = Arc::downgrade(&instance);
        let on_data_waiter = on_data.clone();
        let reader_done_for_waiter = Arc::clone(&reader_done);
        let exit_sent_for_waiter = Arc::clone(&exit_sent);
        let instances_for_waiter = Arc::clone(&instances_arc);

        // Windows ConPTY never delivers EOF on the master pipe while a descendant still holds
        // the console handle, so the blocking reader below would spin forever. Poll the child
        // instead; once it has exited, release the instance (closing master+writer) and emit Exit.
        std::thread::spawn(move || {
            loop {
                if reader_done_for_waiter.load(std::sync::atomic::Ordering::Relaxed) {
                    return;
                }
                let Some(inst) = waiter_inst.upgrade() else {
                    return; // killed or already removed from the map
                };
                let status = inst
                    .child
                    .lock()
                    .ok()
                    .and_then(|mut c| c.try_wait().ok().flatten());
                drop(inst);
                if let Some(status) = status {
                    exit_sent_for_waiter.store(true, std::sync::atomic::Ordering::Relaxed);
                    drop(instances_for_waiter.remove(&id_for_waiter));
                    let _ = on_data_waiter.send(TerminalEvent::Exit {
                        exit_code: Some(status.exit_code()),
                    });
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(500));
            }
        });

        let exit_sent_for_reader = Arc::clone(&exit_sent);
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            let mut utf8_pending: Vec<u8> = Vec::new();
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if exit_sent_for_reader.load(std::sync::atomic::Ordering::Relaxed) {
                            break; // shell already exited; the poller owns teardown now
                        }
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
            reader_done.store(true, std::sync::atomic::Ordering::Relaxed);
            if exit_sent.load(std::sync::atomic::Ordering::Relaxed) {
                return; // the poller already removed the instance and emitted Exit
            }
            if !utf8_pending.is_empty() {
                let tail = drain_valid_utf8_prefix(&mut utf8_pending, true);
                if !tail.is_empty() {
                    let _ = on_data.send(TerminalEvent::Data { chunk: tail });
                }
            }
            let exit_code = instances_arc
                .remove(&id_for_thread)
                .and_then(|(_, removed_inst)| {
                    removed_inst
                        .child
                        .lock()
                        .ok()
                        .and_then(|mut c| c.wait().ok())
                        .map(|s| s.exit_code())
                });
            // Re-check after the remove: the poller sets the flag *before* it removes the
            // instance, so seeing it true here means it already emitted Exit (no duplicate).
            if exit_sent.load(std::sync::atomic::Ordering::Relaxed) {
                return;
            }
            let _ = on_data.send(TerminalEvent::Exit { exit_code });
        });

        Ok((id, name))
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
        let trimmed = p.trim();
        if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("auto") {
            let resolved = detect_shell(Some(trimmed));
            return (resolved.program, resolved.display_name);
        }
    }
    #[cfg(windows)]
    {
        let resolved = crate::tools::bash::detect_interactive_windows_shell();
        (resolved.program, resolved.display_name)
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
