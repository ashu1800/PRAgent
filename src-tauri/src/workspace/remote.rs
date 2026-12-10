use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};

const MAX_LINE_BYTES: u64 = 4 * 1024 * 1024;
const RPC_TIMEOUT: Duration = Duration::from_secs(20);
const AGENT_TIMEOUT: Duration = Duration::from_secs(300);

const REMOTE_SHELL: &str =
    "test \"$(pwd -P)\" = \"$1\" || exit 125; exec /bin/bash --noprofile --norc -i";

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WslWorkspace {
    distribution: String,
    cwd: String,
    executable: String,
}

impl WslWorkspace {
    fn validate(&self) -> AppResult<()> {
        if self.distribution.is_empty()
            || self.distribution.len() > 128
            || !self.distribution.as_bytes()[0].is_ascii_alphanumeric()
            || !self
                .distribution
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        {
            return Err(AppError::InvalidArg("Invalid WSL distribution name".into()));
        }
        for (path, allow_root) in [(&self.cwd, true), (&self.executable, false)] {
            if !valid_linux_absolute(path, allow_root) {
                return Err(AppError::InvalidArg(
                    "Use a canonical absolute Linux path inside the WSL distribution".into(),
                ));
            }
        }
        Ok(())
    }

    fn base_args(&self) -> [&str; 5] {
        [
            "--distribution",
            &self.distribution,
            "--cd",
            &self.cwd,
            "--exec",
        ]
    }

    pub async fn connect(&self) -> AppResult<WorkspaceRpc> {
        self.validate()?;
        let mut command = Command::new(wsl_program()?);
        command.args(self.base_args()).args([
            self.executable.as_str(),
            "workspace-rpc",
            "--cwd",
            &self.cwd,
        ]);
        WorkspaceRpc::connect_restricted(command, &self.cwd).await
    }

    pub fn terminal(&self) -> AppResult<portable_pty::CommandBuilder> {
        self.validate()?;
        let mut command = portable_pty::CommandBuilder::new(wsl_program()?);
        command.args(self.base_args());
        command.args([
            "/bin/sh",
            "-c",
            REMOTE_SHELL,
            "pragent-wsl-terminal",
            &self.cwd,
        ]);
        Ok(command)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SshWorkspace {
    host: String,
    user: String,
    port: u16,
    host_key: String,
    cwd: String,
    executable: String,
}

#[derive(Clone)]
pub struct PinnedSshWorkspace {
    program: PathBuf,
    arguments: Vec<String>,
    cwd: String,
    executable: String,
    _pin_directory: Arc<super::git::TempDir>,
}

impl SshWorkspace {
    pub fn pin(self) -> AppResult<PinnedSshWorkspace> {
        let valid_host = self.host.len() <= 253
            && (self.host.parse::<std::net::IpAddr>().is_ok()
                || self.host.split('.').all(|label| {
                    !label.is_empty()
                        && label.len() <= 63
                        && label.as_bytes()[0].is_ascii_alphanumeric()
                        && label.as_bytes()[label.len() - 1].is_ascii_alphanumeric()
                        && label
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                }));
        let valid_user = !self.user.is_empty()
            && self.user.len() <= 64
            && self.user.as_bytes()[0] != b'-'
            && self
                .user
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'));
        let mut parts = self.host_key.split_ascii_whitespace();
        let algorithm = parts.next();
        let key = parts.next().unwrap_or_default();
        let expected_header = b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20";
        let valid_key = algorithm == Some("ssh-ed25519")
            && key.len() == 68
            && STANDARD.decode(key).is_ok_and(|bytes| {
                bytes.len() == expected_header.len() + 32 && bytes.starts_with(expected_header)
            });
        if !valid_host
            || !valid_user
            || self.port == 0
            || !valid_key
            || self.host_key.len() > 4096
            || self.host_key.chars().any(char::is_control)
            || !valid_linux_absolute(&self.cwd, true)
            || !valid_linux_absolute(&self.executable, false)
        {
            return Err(AppError::InvalidArg("Expected an SSH host, user, port, verified Ed25519 host public key, and absolute Linux paths".into()));
        }
        let program = ssh_program()?;
        let pin_directory = Arc::new(super::git::TempDir::new()?);
        let path = pin_directory.0.join("known_hosts");
        let path_arg = super::format_display_path(&path).replace('\\', "/");
        if path_arg
            .chars()
            .any(|character| character.is_control() || matches!(character, '"' | '%' | '$' | '~'))
        {
            return Err(AppError::Config(
                "The temporary SSH pin path cannot be passed safely to OpenSSH".into(),
            ));
        }
        use std::io::Write;
        let mut pin = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        writeln!(pin, "pragent-pinned ssh-ed25519 {key}")?;
        let mut arguments = vec!["-F".into(), "none".into()];
        for option in [
            "BatchMode=yes",
            "StrictHostKeyChecking=yes",
            "HostKeyAlias=pragent-pinned",
            "HostKeyAlgorithms=ssh-ed25519",
            "GlobalKnownHostsFile=none",
            "UpdateHostKeys=no",
            "ClearAllForwardings=yes",
            "ForwardAgent=no",
            "ForwardX11=no",
            "PermitLocalCommand=no",
            "PreferredAuthentications=publickey",
            "GSSAPIAuthentication=no",
            "ConnectTimeout=10",
            "ServerAliveInterval=5",
            "ServerAliveCountMax=2",
        ] {
            arguments.extend(["-o".into(), option.into()]);
        }
        arguments.extend([
            "-o".into(),
            format!("UserKnownHostsFile=\"{path_arg}\""),
            "-l".into(),
            self.user,
            "-p".into(),
            self.port.to_string(),
            "--".into(),
            self.host,
        ]);
        Ok(PinnedSshWorkspace {
            program,
            arguments,
            cwd: self.cwd,
            executable: self.executable,
            _pin_directory: pin_directory,
        })
    }
}

impl PinnedSshWorkspace {
    pub async fn connect(&self) -> AppResult<WorkspaceRpc> {
        let mut command = Command::new(&self.program);
        command.arg("-T").args(&self.arguments).arg(format!(
            "cd {} && test \"$(pwd -P)\" = {} && exec {} workspace-rpc --cwd {}",
            shell_literal(&self.cwd),
            shell_literal(&self.cwd),
            shell_literal(&self.executable),
            shell_literal(&self.cwd),
        ));
        WorkspaceRpc::connect_restricted(command, &self.cwd).await
    }

    pub fn terminal(&self) -> portable_pty::CommandBuilder {
        let mut command = portable_pty::CommandBuilder::new(&self.program);
        command.arg("-tt");
        command.args(&self.arguments);
        command.arg(format!(
            "cd {} && exec /bin/sh -c {} pragent-ssh-terminal {}",
            shell_literal(&self.cwd),
            shell_literal(REMOTE_SHELL),
            shell_literal(&self.cwd),
        ));
        command
    }
}

fn shell_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

fn ssh_program() -> AppResult<PathBuf> {
    let candidates = if cfg!(windows) {
        std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .filter(|root| root.is_absolute())
            .map(|root| root.join("System32/OpenSSH/ssh.exe"))
            .into_iter()
            .collect::<Vec<_>>()
    } else {
        vec![
            PathBuf::from("/usr/bin/ssh"),
            PathBuf::from("/usr/local/bin/ssh"),
        ]
    };
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| AppError::Config("The system OpenSSH client is not installed".into()))
}

fn wsl_program() -> AppResult<PathBuf> {
    if !cfg!(target_os = "windows") {
        return Err(AppError::Config("WSL is only available on Windows".into()));
    }
    let path = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .filter(|root| root.is_absolute())
        .ok_or_else(|| AppError::Config("Could not locate the Windows system directory".into()))?
        .join(Path::new("System32").join("wsl.exe"));
    if !path.is_file() {
        return Err(AppError::Config("WSL is not installed".into()));
    }
    Ok(path)
}

fn valid_linux_absolute(path: &str, allow_root: bool) -> bool {
    if path == "/" {
        return allow_root;
    }
    path.len() <= 4096
        && !path.chars().any(char::is_control)
        && !path.contains('\\')
        && !path.starts_with("/mnt/")
        && path != "/mnt"
        && path.strip_prefix('/').is_some_and(|rest| {
            rest.split('/')
                .all(|component| !matches!(component, "" | "." | ".."))
        })
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceInfo {
    pub workspace_protocol: u32,
    pub cwd: String,
    pub os: String,
    pub arch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_mode: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum WorkspaceQuery {
    Tree { path: Option<String> },
    Preview { path: String },
    GitStatus,
}

impl WorkspaceQuery {
    fn request(self) -> (&'static str, Value) {
        match self {
            Self::Tree { path } => ("workspace_tree", json!({"path": path})),
            Self::Preview { path } => ("workspace_preview", json!({"path": path})),
            Self::GitStatus => ("workspace_git_status", json!({})),
        }
    }
}

pub struct WorkspaceRpc {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    identity: Option<RemoteWorkspaceInfo>,
}

#[derive(Default)]
pub struct RemoteWorkspaceManager {
    active: Mutex<Option<ActiveWorkspace>>,
    connecting: Mutex<()>,
}

struct ActiveWorkspace {
    id: String,
    target: RemoteTarget,
    connection: Arc<Mutex<WorkspaceRpc>>,
    cancel: CancellationToken,
    prompt: Option<CancellationToken>,
}

#[derive(Clone)]
enum RemoteTarget {
    Wsl(WslWorkspace),
    Ssh(PinnedSshWorkspace),
}

impl Drop for ActiveWorkspace {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceConnection {
    connection_id: String,
    identity: RemoteWorkspaceInfo,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum WorkspaceAgentEvent {
    Text { delta: String },
    Inspect { tool: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceAgentStatus {
    Completed,
    Aborted,
    Error,
}

impl RemoteWorkspaceManager {
    pub async fn connect_wsl(&self, target: WslWorkspace) -> AppResult<RemoteWorkspaceConnection> {
        let _connecting = self.connecting.lock().await;
        let connection = target.connect().await?;
        self.activate(RemoteTarget::Wsl(target), connection).await
    }

    pub async fn connect_ssh(&self, target: SshWorkspace) -> AppResult<RemoteWorkspaceConnection> {
        let _connecting = self.connecting.lock().await;
        let target = target.pin()?;
        let connection = target.connect().await?;
        self.activate(RemoteTarget::Ssh(target), connection).await
    }

    async fn activate(
        &self,
        target: RemoteTarget,
        connection: WorkspaceRpc,
    ) -> AppResult<RemoteWorkspaceConnection> {
        let mut active = self.active.lock().await;
        let identity = connection.identity()?.clone();
        let connection_id = uuid::Uuid::new_v4().to_string();
        *active = Some(ActiveWorkspace {
            id: connection_id.clone(),
            target,
            connection: Arc::new(Mutex::new(connection)),
            cancel: CancellationToken::new(),
            prompt: None,
        });
        Ok(RemoteWorkspaceConnection {
            connection_id,
            identity,
        })
    }

    pub async fn query(&self, id: &str, query: WorkspaceQuery) -> AppResult<Value> {
        let (connection, cancel) = self
            .active
            .lock()
            .await
            .as_ref()
            .filter(|active| active.id == id)
            .map(|active| (Arc::clone(&active.connection), active.cancel.clone()))
            .ok_or_else(connection_lost)?;
        let (result, connected) = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(connection_lost()),
            result = async {
                let mut connection = connection.lock().await;
                let result = connection.query(query).await;
                (result, connection.is_connected())
            } => result,
        };
        if !connected {
            self.disconnect(id).await;
            return Err(connection_lost());
        }
        if cancel.is_cancelled() {
            return Err(connection_lost());
        }
        result
    }

    pub async fn disconnect(&self, id: &str) {
        let mut active = self.active.lock().await;
        if active.as_ref().is_some_and(|active| active.id == id) {
            active.take();
        }
    }

    pub async fn prompt(
        &self,
        id: &str,
        message: String,
        mut emit: impl FnMut(WorkspaceAgentEvent) -> AppResult<()>,
    ) -> AppResult<WorkspaceAgentStatus> {
        if message.trim().is_empty() || message.len() > 32_768 {
            return Err(AppError::InvalidArg(
                "Enter a prompt of at most 32 KiB".into(),
            ));
        }
        let (connection, lifetime, stop) = {
            let mut active = self.active.lock().await;
            let active = active
                .as_mut()
                .filter(|active| active.id == id)
                .ok_or_else(connection_lost)?;
            if active.prompt.is_some() {
                return Err(AppError::InvalidArg(
                    "A remote prompt is already running".into(),
                ));
            }
            let stop = CancellationToken::new();
            active.prompt = Some(stop.clone());
            (Arc::clone(&active.connection), active.cancel.clone(), stop)
        };
        let (result, connected) = tokio::select! {
            biased;
            _ = lifetime.cancelled() => return Err(connection_lost()),
            result = async {
                let mut connection = connection.lock().await;
                let result = connection.prompt(&message, &stop, &mut emit).await;
                (result, connection.is_connected())
            } => result,
        };
        let mut active = self.active.lock().await;
        if active.as_ref().is_some_and(|active| active.id == id) {
            if connected {
                if let Some(active) = active.as_mut() {
                    active.prompt = None;
                }
            } else {
                active.take();
            }
        }
        if lifetime.is_cancelled() && connected {
            return Err(connection_lost());
        }
        result
    }

    pub async fn stop_prompt(&self, id: &str) -> AppResult<()> {
        let active = self.active.lock().await;
        let active = active
            .as_ref()
            .filter(|active| active.id == id)
            .ok_or_else(connection_lost)?;
        if let Some(stop) = &active.prompt {
            stop.cancel();
        }
        Ok(())
    }

    pub async fn terminal_command(
        &self,
        id: &str,
    ) -> AppResult<(
        portable_pty::CommandBuilder,
        String,
        CancellationToken,
        impl Send + 'static,
    )> {
        let (target, cancel, connection) = self
            .active
            .lock()
            .await
            .as_ref()
            .filter(|active| active.id == id)
            .map(|active| {
                (
                    active.target.clone(),
                    active.cancel.clone(),
                    Arc::clone(&active.connection),
                )
            })
            .ok_or_else(connection_lost)?;
        let mut connection = connection.lock().await;
        connection.identity()?;
        if cancel.is_cancelled() {
            return Err(connection_lost());
        }
        let confirmed = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(connection_lost()),
            result = connection.confirm_workspace() => result,
        };
        if !connection.is_connected() {
            drop(connection);
            self.disconnect(id).await;
            return Err(connection_lost());
        }
        confirmed?;
        let (command, name) = match &target {
            RemoteTarget::Wsl(wsl) => (wsl.terminal()?, "WSL Bash"),
            RemoteTarget::Ssh(ssh) => (ssh.terminal(), "SSH Bash"),
        };
        Ok((command, name.into(), cancel, target))
    }
}

impl WorkspaceRpc {
    async fn connect_restricted(command: Command, cwd: &str) -> AppResult<Self> {
        let connection = Self::connect(command, cwd).await?;
        if connection.identity()?.agent_mode.as_deref() != Some("readOnly") {
            return Err(AppError::Config(
                "Remote CLI does not support restricted workspace sessions".into(),
            ));
        }
        Ok(connection)
    }

    async fn connect(mut command: Command, cwd: &str) -> AppResult<Self> {
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| AppError::Config("Could not start the remote PRAgent CLI".into()))?;
        let input = child.stdin.take().ok_or_else(connection_lost)?;
        let output = child.stdout.take().ok_or_else(connection_lost)?;
        let mut connection = Self {
            child,
            input,
            output: BufReader::new(output),
            identity: None,
        };
        let protocol = connection.exchange("get_protocol", json!({})).await?;
        if protocol != json!({"protocol":"pragent-cli", "version":1}) {
            return Err(AppError::Config(
                "Unsupported remote PRAgent protocol".into(),
            ));
        }
        let reported = connection.exchange("workspace_info", json!({})).await?;
        let identity: RemoteWorkspaceInfo = serde_json::from_value(reported)?;
        if identity.workspace_protocol != 1
            || identity.os != "linux"
            || identity.cwd != cwd
            || identity.arch.is_empty()
            || identity.arch.len() > 32
            || !identity
                .arch
                .bytes()
                .all(|part| part.is_ascii_alphanumeric() || part == b'_')
        {
            return Err(AppError::Config(
                "Remote CLI did not confirm the selected workspace identity".into(),
            ));
        }
        connection.identity = Some(identity);
        Ok(connection)
    }

    pub fn identity(&self) -> AppResult<&RemoteWorkspaceInfo> {
        self.identity.as_ref().ok_or_else(connection_lost)
    }

    fn is_connected(&self) -> bool {
        self.identity.is_some()
    }

    pub async fn query(&mut self, query: WorkspaceQuery) -> AppResult<Value> {
        self.confirm_workspace().await?;
        let (method, payload) = query.request();
        if payload["path"]
            .as_str()
            .is_some_and(|path| path.len() > 4096)
        {
            return Err(AppError::InvalidArg("Remote path is too long".into()));
        }
        self.exchange(method, payload).await
    }

    async fn confirm_workspace(&mut self) -> AppResult<()> {
        let expected = self.identity()?.clone();
        let actual = self.exchange("workspace_info", json!({})).await;
        let verified = actual.is_ok_and(|actual| {
            actual["workspaceProtocol"] == expected.workspace_protocol
                && actual["cwd"] == expected.cwd
                && actual["os"] == expected.os
                && actual["arch"] == expected.arch
                && actual["agentMode"].as_str() == expected.agent_mode.as_deref()
        });
        if !verified {
            self.close();
            return Err(connection_lost());
        }
        Ok(())
    }

    pub async fn prompt(
        &mut self,
        message: &str,
        stop: &CancellationToken,
        mut emit: impl FnMut(WorkspaceAgentEvent) -> AppResult<()>,
    ) -> AppResult<WorkspaceAgentStatus> {
        if self.identity()?.agent_mode.as_deref() != Some("readOnly") {
            return Err(AppError::Config(
                "Remote CLI does not support restricted workspace sessions".into(),
            ));
        }
        if stop.is_cancelled() {
            return Ok(WorkspaceAgentStatus::Aborted);
        }
        self.confirm_workspace().await?;
        if stop.is_cancelled() {
            return Ok(WorkspaceAgentStatus::Aborted);
        }
        let result = timeout(AGENT_TIMEOUT, self.stream_prompt(message, stop, &mut emit)).await;
        match result {
            Ok(Ok(status)) => Ok(status),
            _ => {
                self.close();
                Err(connection_lost())
            }
        }
    }

    async fn stream_prompt(
        &mut self,
        message: &str,
        stop: &CancellationToken,
        emit: &mut impl FnMut(WorkspaceAgentEvent) -> AppResult<()>,
    ) -> AppResult<WorkspaceAgentStatus> {
        let prompt_id = uuid::Uuid::new_v4().to_string();
        let abort_id = uuid::Uuid::new_v4().to_string();
        timeout(
            RPC_TIMEOUT,
            self.write_record(json!({"id":prompt_id,"type":"prompt","message":message})),
        )
        .await
        .map_err(|_| connection_lost())??;
        let mut abort_deadline = None;
        let mut abort_received = false;
        let mut acknowledged = false;
        let mut run_id: Option<String> = None;
        let mut outcome = None;
        let mut text_bytes = 0usize;
        let mut inspections = 0usize;
        let mut bytes = Vec::new();
        loop {
            let record = {
                let remaining = MAX_LINE_BYTES.saturating_sub(bytes.len() as u64);
                let mut limited = (&mut self.output).take(remaining);
                tokio::select! {
                    biased;
                    _ = stop.cancelled(), if abort_deadline.is_none() && outcome.is_none() => None,
                    _ = async {
                        if let Some(deadline) = abort_deadline {
                            tokio::time::sleep_until(deadline).await;
                        }
                    }, if abort_deadline.is_some() => return Err(connection_lost()),
                    read = limited.read_until(b'\n', &mut bytes) => {
                        read?;
                        if bytes.last() != Some(&b'\n') {
                            return Err(connection_lost());
                        }
                        Some(serde_json::from_slice::<Value>(&bytes)?)
                    }
                }
            };
            let Some(record) = record else {
                timeout(
                    RPC_TIMEOUT,
                    self.write_record(json!({"id":abort_id,"type":"abort"})),
                )
                .await
                .map_err(|_| connection_lost())??;
                abort_deadline = Some(tokio::time::Instant::now() + RPC_TIMEOUT);
                continue;
            };
            bytes.clear();
            if record["protocolVersion"] != 1 {
                return Err(connection_lost());
            }
            match record["type"].as_str() {
                Some("response")
                    if record["id"] == prompt_id
                        && record["command"] == "prompt"
                        && !acknowledged =>
                {
                    acknowledged = true;
                    if record["success"] == false && run_id.is_none() {
                        outcome = Some(WorkspaceAgentStatus::Error);
                    } else if record["success"] != true || record["data"]["queued"] != false {
                        return Err(connection_lost());
                    } else {
                        confirm_run_id(&mut run_id, &record["data"]["runId"])?;
                    }
                }
                Some("response")
                    if abort_deadline.is_some()
                        && !abort_received
                        && record["id"] == abort_id
                        && record["command"] == "abort"
                        && record["success"] == true =>
                {
                    abort_received = true;
                }
                Some("response") => return Err(connection_lost()),
                Some("runStarted") if outcome.is_none() => {
                    confirm_run_id(&mut run_id, &record["runId"])?
                }
                Some("runFinished") if outcome.is_none() && run_id.is_some() => {
                    confirm_run_id(&mut run_id, &record["runId"])?;
                    outcome = Some(match record["status"].as_str() {
                        Some("completed") => WorkspaceAgentStatus::Completed,
                        Some("aborted") => WorkspaceAgentStatus::Aborted,
                        Some("error") => WorkspaceAgentStatus::Error,
                        _ => return Err(connection_lost()),
                    });
                }
                Some("textDelta")
                    if run_id.is_some() && outcome.is_none() && abort_deadline.is_none() =>
                {
                    let delta = record["delta"].as_str().ok_or_else(connection_lost)?;
                    text_bytes += delta.len();
                    if text_bytes > 256 * 1024 {
                        return Err(connection_lost());
                    }
                    if !delta.is_empty() {
                        emit(WorkspaceAgentEvent::Text {
                            delta: delta.into(),
                        })?;
                    }
                }
                Some("toolExecStart")
                    if run_id.is_some()
                        && outcome.is_none()
                        && abort_deadline.is_none()
                        && inspections < 128 =>
                {
                    if let Some(tool) = record["toolName"]
                        .as_str()
                        .filter(|tool| crate::agent::runner::WORKSPACE_READ_TOOLS.contains(tool))
                    {
                        inspections += 1;
                        emit(WorkspaceAgentEvent::Inspect { tool: tool.into() })?;
                    }
                }
                Some(_) => {}
                None => return Err(connection_lost()),
            }
            if acknowledged && (abort_deadline.is_none() || abort_received) {
                if let Some(outcome) = outcome.take() {
                    return Ok(outcome);
                }
            }
        }
    }

    async fn write_record(&mut self, record: Value) -> AppResult<()> {
        let mut bytes = serde_json::to_vec(&record)?;
        bytes.push(b'\n');
        self.input.write_all(&bytes).await?;
        self.input.flush().await?;
        Ok(())
    }

    fn close(&mut self) {
        self.identity = None;
        let _ = self.child.start_kill();
    }

    async fn exchange(&mut self, method: &str, mut payload: Value) -> AppResult<Value> {
        let id = uuid::Uuid::new_v4().to_string();
        payload["id"] = json!(&id);
        payload["type"] = json!(method);
        let mut input = serde_json::to_vec(&payload)?;
        input.push(b'\n');
        let result = timeout(RPC_TIMEOUT, self.send_and_receive(&input, &id, method)).await;
        match result {
            Ok(Ok(Some(value))) => Ok(value),
            Ok(Ok(None)) => Err(AppError::InvalidArg(
                "Remote workspace request was rejected".into(),
            )),
            _ => {
                self.close();
                Err(connection_lost())
            }
        }
    }

    async fn send_and_receive(
        &mut self,
        input: &[u8],
        id: &str,
        method: &str,
    ) -> AppResult<Option<Value>> {
        self.input.write_all(input).await?;
        self.input.flush().await?;
        let mut record = Vec::new();
        (&mut self.output)
            .take(MAX_LINE_BYTES)
            .read_until(b'\n', &mut record)
            .await?;
        if record.last() != Some(&b'\n') {
            return Err(connection_lost());
        }
        let mut reply: Value = serde_json::from_slice(&record)?;
        if reply["protocolVersion"] != 1
            || reply["type"] != "response"
            || reply["id"] != id
            || reply["command"] != method
        {
            return Err(connection_lost());
        }
        match reply["success"].as_bool() {
            Some(true) => reply
                .as_object_mut()
                .and_then(|object| object.remove("data"))
                .map(Some)
                .ok_or_else(connection_lost),
            Some(false) => Ok(None),
            None => Err(connection_lost()),
        }
    }
}

fn confirm_run_id(run_id: &mut Option<String>, value: &Value) -> AppResult<()> {
    let id = value.as_str().ok_or_else(connection_lost)?;
    if uuid::Uuid::parse_str(id).is_err() || run_id.as_ref().is_some_and(|known| known != id) {
        return Err(connection_lost());
    }
    if run_id.is_none() {
        *run_id = Some(id.into());
    }
    Ok(())
}

fn connection_lost() -> AppError {
    AppError::Config(
        "Remote workspace disconnected. Reconnect explicitly; no local fallback".into(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn remote_client_rejects_wrong_identity_and_fails_closed_on_eof() {
        #[cfg(not(target_os = "linux"))]
        {
            let mut command = Command::new("__pragent_nonexistent_remote_runtime__");
            command.current_dir(std::env::temp_dir());
            assert!(WorkspaceRpc::connect(command, "/workspace").await.is_err());
        }
        #[cfg(target_os = "linux")]
        {
            let fixture = crate::workspace::git::TempDir::new().unwrap();
            let cwd = fixture.0.to_str().unwrap();
            let fixture_script = r#"
import json, sys
cwd = sys.argv[1]
for line in sys.stdin:
    request = json.loads(line)
    cmd = request['type']
    if request.get('path') == 'disconnect':
        break
    data = {
        'get_protocol': {'protocol':'pragent-cli','version':1},
        'workspace_info': {'workspaceProtocol':1,'os':'linux','arch':'x86_64','cwd':cwd},
        'workspace_tree': {'files':[]},
    }.get(cmd)
    reply = {'type':'response','protocolVersion':1,'id':request['id'],'command':cmd,'success':data is not None}
    if data is not None:
        reply['data'] = data
    print(json.dumps(reply), flush=True)
"#;
            let command = |reported: &str| {
                let mut command = Command::new("python3");
                command.args(["-c", fixture_script, reported]);
                command
            };
            let available = Command::new("python3").arg("--version").output().await;
            if !available.is_ok_and(|result| result.status.success()) {
                return;
            }
            assert!(WorkspaceRpc::connect(command("/wrong"), cwd).await.is_err());
            let mut connection = WorkspaceRpc::connect(command(cwd), cwd).await.unwrap();
            assert_eq!(connection.identity().unwrap().cwd, cwd);
            assert!(connection.query(WorkspaceQuery::GitStatus).await.is_err());
            assert_eq!(
                connection
                    .query(WorkspaceQuery::Tree { path: None })
                    .await
                    .unwrap(),
                json!({"files":[]})
            );
            assert!(connection
                .query(WorkspaceQuery::Preview {
                    path: "disconnect".into()
                })
                .await
                .is_err());
            assert!(connection.identity().is_err());
            assert!(WorkspaceRpc::connect(command(cwd), cwd).await.is_ok());
        }
    }

    #[test]
    fn wsl_uses_exact_distribution_and_absolute_paths_as_arguments() {
        let mut target = WslWorkspace {
            distribution: "Debian-13".into(),
            cwd: "/home/开发者/project 'one'".into(),
            executable: "/usr/local/bin/pragent-cli".into(),
        };
        target.validate().unwrap();
        assert_eq!(
            target.base_args(),
            ["--distribution", "Debian-13", "--cd", &target.cwd, "--exec"]
        );
        for invalid in ["", "--default", "Debian\ncmd", "Debian --user root"] {
            target.distribution = invalid.into();
            assert!(target.validate().is_err());
        }
        for invalid in [
            "../repo",
            "/home/../repo",
            "/home//repo",
            "/home/repo/",
            "/mnt/c/repo",
            r"C:\repo",
        ] {
            assert!(!valid_linux_absolute(invalid, true), "{invalid}");
        }
        assert!(valid_linux_absolute("/", true));
        assert!(!valid_linux_absolute("/", false));
    }
}
