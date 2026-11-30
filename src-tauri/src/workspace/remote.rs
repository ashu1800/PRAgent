use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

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
            "--mode",
            "rpc",
            "--no-session",
            "--no-tools",
            "--cwd",
            &self.cwd,
        ]);
        WorkspaceRpc::connect(command, &self.cwd).await
    }

    pub fn terminal(&self) -> AppResult<portable_pty::CommandBuilder> {
        self.validate()?;
        let mut command = portable_pty::CommandBuilder::new(wsl_program()?);
        command.args(self.base_args());
        command.args([
            "/bin/sh",
            "-c",
            "test \"$(pwd -P)\" = \"$1\" || exit 125; exec /bin/bash --noprofile --norc -i",
            "pragent-wsl-terminal",
            &self.cwd,
        ]);
        Ok(command)
    }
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
}

struct ActiveWorkspace {
    id: String,
    target: WslWorkspace,
    connection: Arc<Mutex<WorkspaceRpc>>,
    cancel: CancellationToken,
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

impl RemoteWorkspaceManager {
    pub async fn connect_wsl(&self, target: WslWorkspace) -> AppResult<RemoteWorkspaceConnection> {
        let mut active = self.active.lock().await;
        let connection = target.connect().await?;
        let identity = connection.identity()?.clone();
        let connection_id = uuid::Uuid::new_v4().to_string();
        *active = Some(ActiveWorkspace {
            id: connection_id.clone(),
            target,
            connection: Arc::new(Mutex::new(connection)),
            cancel: CancellationToken::new(),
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
        }
        result
    }

    pub async fn disconnect(&self, id: &str) {
        let mut active = self.active.lock().await;
        if active.as_ref().is_some_and(|active| active.id == id) {
            active.take();
        }
    }

    pub async fn terminal_command(
        &self,
        id: &str,
    ) -> AppResult<(portable_pty::CommandBuilder, CancellationToken)> {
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
            result = connection.exchange("workspace_info", json!({})) => result,
        };
        if !connection.is_connected() {
            drop(connection);
            self.disconnect(id).await;
            return Err(connection_lost());
        }
        let confirmed = confirmed?;
        if confirmed["cwd"] != target.cwd || confirmed["os"] != "linux" {
            drop(connection);
            self.disconnect(id).await;
            return Err(connection_lost());
        }
        Ok((target.terminal()?, cancel))
    }
}

impl WorkspaceRpc {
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
        self.identity()?;
        let (method, payload) = query.request();
        if payload["path"]
            .as_str()
            .is_some_and(|path| path.len() > 4096)
        {
            return Err(AppError::InvalidArg("Remote path is too long".into()));
        }
        self.exchange(method, payload).await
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
                self.identity = None;
                let _ = self.child.start_kill();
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
