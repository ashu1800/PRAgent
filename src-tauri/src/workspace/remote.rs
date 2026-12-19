use std::fmt;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream as TokioTcpStream};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};

const MAX_LINE_BYTES: u64 = 4 * 1024 * 1024;
const RPC_TIMEOUT: Duration = Duration::from_secs(20);
const AGENT_TIMEOUT: Duration = Duration::from_secs(300);
const ASKPASS_ADDRESS_ENV: &str = "PRAGENT_SSH_ASKPASS_ADDRESS";
const ASKPASS_TOKEN_ENV: &str = "PRAGENT_SSH_ASKPASS_TOKEN";
const ASKPASS_FRAME_LIMIT: usize = 2048;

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
        WorkspaceRpc::connect_restricted(command, &self.cwd, "linux", false).await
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

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum SshAuthMethod {
    #[default]
    Key,
    Password,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum SshRemoteOs {
    Linux,
    Windows,
}

struct SecretString(Vec<u8>);

impl<'de> Deserialize<'de> for SecretString {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut value = String::deserialize(deserializer)?;
        let bytes = value.as_bytes().to_vec();
        zeroize(unsafe { value.as_mut_vec() });
        Ok(Self(bytes))
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("[REDACTED]")
    }
}

impl Drop for SecretString {
    fn drop(&mut self) {
        zeroize(&mut self.0);
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SshWorkspace {
    host: String,
    user: String,
    port: u16,
    host_key: String,
    os: SshRemoteOs,
    #[serde(default)]
    auth_method: SshAuthMethod,
    #[serde(default)]
    password: Option<SecretString>,
    cwd: String,
    executable: String,
}

#[derive(Clone)]
pub struct PinnedSshWorkspace {
    program: PathBuf,
    arguments: Vec<String>,
    user: String,
    os: SshRemoteOs,
    password: Option<Arc<SecretString>>,
    cwd: String,
    executable: String,
    _pin_directory: Arc<super::git::TempDir>,
}

impl SshWorkspace {
    fn validate(&self) -> AppResult<()> {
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
            && self.user.len() <= 128
            && self.user.as_bytes()[0] != b'-'
            && self.user.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b'@' | b'\\')
            });
        let mut parts = self.host_key.split_ascii_whitespace();
        let algorithm = parts.next();
        let key = parts.next().unwrap_or_default();
        let expected_header = b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20";
        let valid_key = algorithm == Some("ssh-ed25519")
            && key.len() == 68
            && STANDARD.decode(key).is_ok_and(|bytes| {
                bytes.len() == expected_header.len() + 32 && bytes.starts_with(expected_header)
            });
        let valid_paths = match self.os {
            SshRemoteOs::Linux => {
                valid_posix_absolute(&self.cwd, true)
                    && valid_posix_absolute(&self.executable, false)
            }
            SshRemoteOs::Windows => {
                valid_windows_absolute(&self.cwd, true)
                    && valid_windows_absolute(&self.executable, false)
                    && windows_rpc_command(&self.cwd, &self.executable).is_some()
            }
        };
        let password_valid = match self.auth_method {
            SshAuthMethod::Key => self
                .password
                .as_ref()
                .is_none_or(|value| value.0.is_empty()),
            SshAuthMethod::Password => self.password.as_ref().is_some_and(|value| {
                !value.0.is_empty()
                    && value.0.len() <= 1023
                    && !value
                        .0
                        .iter()
                        .any(|byte| matches!(*byte, 0 | b'\r' | b'\n'))
            }),
        };
        if !valid_host
            || !valid_user
            || self.port == 0
            || !valid_key
            || self.host_key.len() > 4096
            || self.host_key.chars().any(char::is_control)
            || !valid_paths
            || !password_valid
        {
            return Err(AppError::InvalidArg(
                "Expected a valid SSH host, user, port, verified Ed25519 host public key, remote OS, absolute paths, and matching authentication details".into(),
            ));
        }
        Ok(())
    }

    pub fn pin(mut self) -> AppResult<PinnedSshWorkspace> {
        self.validate()?;
        if self.os == SshRemoteOs::Windows {
            self.cwd = normalize_windows_path(&self.cwd);
            self.executable = normalize_windows_path(&self.executable);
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
        let key = self.host_key.split_ascii_whitespace().nth(1).unwrap();
        writeln!(pin, "pragent-pinned ssh-ed25519 {key}")?;
        let mut arguments = vec!["-F".into(), "none".into()];
        let mut options = vec![
            "StrictHostKeyChecking=yes".to_string(),
            "HostKeyAlias=pragent-pinned".to_string(),
            "HostKeyAlgorithms=ssh-ed25519".to_string(),
            "GlobalKnownHostsFile=none".to_string(),
            "UpdateHostKeys=no".to_string(),
            "ClearAllForwardings=yes".to_string(),
            "ForwardAgent=no".to_string(),
            "ForwardX11=no".to_string(),
            "PermitLocalCommand=no".to_string(),
            "GSSAPIAuthentication=no".to_string(),
            "ConnectTimeout=10".to_string(),
            "ServerAliveInterval=5".to_string(),
            "ServerAliveCountMax=2".to_string(),
        ];
        match self.auth_method {
            SshAuthMethod::Key => options.extend([
                "BatchMode=yes".into(),
                "PreferredAuthentications=publickey".into(),
            ]),
            SshAuthMethod::Password => options.extend([
                "BatchMode=no".into(),
                "PreferredAuthentications=password".into(),
                "PubkeyAuthentication=no".into(),
                "PasswordAuthentication=yes".into(),
                "KbdInteractiveAuthentication=no".into(),
                "NumberOfPasswordPrompts=1".into(),
            ]),
        }
        for option in options {
            arguments.extend(["-o".into(), option]);
        }
        arguments.extend([
            "-o".into(),
            format!("UserKnownHostsFile=\"{path_arg}\""),
            "-l".into(),
            self.user.clone(),
            "-p".into(),
            self.port.to_string(),
            "--".into(),
            self.host,
        ]);
        Ok(PinnedSshWorkspace {
            program,
            arguments,
            user: self.user,
            os: self.os,
            password: self
                .password
                .filter(|value| !value.0.is_empty())
                .map(Arc::new),
            cwd: self.cwd,
            executable: self.executable,
            _pin_directory: pin_directory,
        })
    }
}

impl PinnedSshWorkspace {
    async fn askpass_broker(&self) -> AppResult<Option<AskpassBroker>> {
        match &self.password {
            Some(password) => Ok(Some(
                AskpassBroker::bind(Arc::clone(password), self.user.clone()).await?,
            )),
            None => Ok(None),
        }
    }

    pub async fn connect(&self) -> AppResult<WorkspaceRpc> {
        let broker = self.askpass_broker().await?;
        let mut command = Command::new(&self.program);
        command.arg("-T").args(&self.arguments);
        let remote_command = match self.os {
            SshRemoteOs::Linux => format!(
                "cd {} && test \"$(pwd -P)\" = {} && exec {} workspace-rpc --cwd {}",
                shell_literal(&self.cwd),
                shell_literal(&self.cwd),
                shell_literal(&self.executable),
                shell_literal(&self.cwd),
            ),
            SshRemoteOs::Windows => windows_rpc_command(&self.cwd, &self.executable)
                .ok_or_else(|| AppError::InvalidArg("Invalid Windows remote paths".into()))?,
        };
        command.arg(remote_command);
        if let Some(broker) = broker {
            broker.configure_tokio(&mut command)?;
            let task = tokio::spawn(broker.serve());
            let result =
                WorkspaceRpc::connect_restricted(command, &self.cwd, self.os.as_str(), true).await;
            task.abort();
            result
        } else {
            WorkspaceRpc::connect_restricted(command, &self.cwd, self.os.as_str(), false).await
        }
    }

    pub async fn terminal(
        &self,
    ) -> AppResult<(
        portable_pty::CommandBuilder,
        String,
        Option<tokio::task::JoinHandle<()>>,
    )> {
        let broker = self.askpass_broker().await?;
        let mut command = portable_pty::CommandBuilder::new(&self.program);
        command.arg("-tt");
        command.args(&self.arguments);
        let name = match self.os {
            SshRemoteOs::Linux => {
                command.arg(format!(
                    "cd {} && exec /bin/sh -c {} pragent-ssh-terminal {}",
                    shell_literal(&self.cwd),
                    shell_literal(REMOTE_SHELL),
                    shell_literal(&self.cwd),
                ));
                "SSH Bash"
            }
            SshRemoteOs::Windows => {
                command.arg(windows_terminal_command(&self.cwd).ok_or_else(|| {
                    AppError::InvalidArg("Invalid Windows remote working directory".into())
                })?);
                "SSH PowerShell"
            }
        }
        .to_string();
        let task = match broker {
            Some(broker) => {
                broker.configure_pty(&mut command)?;
                Some(tokio::spawn(broker.serve()))
            }
            None => None,
        };
        Ok((command, name, task))
    }
}

impl SshRemoteOs {
    fn as_str(self) -> &'static str {
        match self {
            Self::Linux => "linux",
            Self::Windows => "windows",
        }
    }
}

fn valid_posix_absolute(path: &str, allow_root: bool) -> bool {
    if path == "/" {
        return allow_root;
    }
    path.len() <= 4096
        && !path.chars().any(char::is_control)
        && !path.contains('\\')
        && path.strip_prefix('/').is_some_and(|rest| {
            rest.split('/')
                .all(|component| !matches!(component, "" | "." | ".."))
        })
}

fn valid_windows_absolute(path: &str, allow_root: bool) -> bool {
    if path.is_empty()
        || path.len() > 2048
        || path.chars().any(char::is_control)
        || path.starts_with("\\\\?\\")
        || path.starts_with("\\\\.\\")
        || path.contains(['"', '<', '>', '|', '?', '*'])
    {
        return false;
    }
    let normalized = path.replace('/', "\\");
    let rest = if normalized.as_bytes().get(1) == Some(&b':') {
        if !normalized.as_bytes()[0].is_ascii_alphabetic()
            || normalized.as_bytes().get(2) != Some(&b'\\')
        {
            return false;
        }
        &normalized[3..]
    } else if let Some(unc) = normalized.strip_prefix("\\\\") {
        let mut parts = unc.split('\\');
        let (Some(server), Some(share)) = (parts.next(), parts.next()) else {
            return false;
        };
        if !valid_windows_component(server) || !valid_windows_component(share) {
            return false;
        }
        let rest = parts.collect::<Vec<_>>().join("\\");
        if rest.is_empty() {
            return allow_root;
        }
        return rest.split('\\').all(valid_windows_component);
    } else {
        return false;
    };
    if rest.is_empty() {
        return allow_root;
    }
    rest.split('\\').all(valid_windows_component)
}

fn valid_windows_component(component: &str) -> bool {
    !component.is_empty()
        && !matches!(component, "." | "..")
        && !component.contains(':')
        && !component.ends_with([' ', '.'])
}

fn normalize_windows_path(path: &str) -> String {
    let mut normalized = path.replace('/', "\\");
    while normalized.len() > 3 && normalized.ends_with('\\') {
        normalized.pop();
    }
    normalized
}

fn windows_path_eq(left: &str, right: &str) -> bool {
    normalize_windows_path(left).eq_ignore_ascii_case(&normalize_windows_path(right))
}

fn powershell_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn powershell_encoded(script: &str) -> Option<String> {
    if script.chars().any(char::is_control) {
        return None;
    }
    let bytes = script
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect::<Vec<_>>();
    let encoded = STANDARD.encode(bytes);
    (encoded.len() <= 7000).then_some(encoded)
}

fn windows_rpc_command(cwd: &str, executable: &str) -> Option<String> {
    if !valid_windows_absolute(cwd, true) || !valid_windows_absolute(executable, false) {
        return None;
    }
    let cwd = powershell_literal(cwd);
    let executable = powershell_literal(executable);
    let script = format!(
        "$ErrorActionPreference='Stop'; $expected={cwd}; Set-Location -LiteralPath $expected; if (-not [String]::Equals((Get-Location).ProviderPath, $expected, [StringComparison]::OrdinalIgnoreCase)) {{ exit 125 }}; & {executable} workspace-rpc --cwd $expected; exit $LASTEXITCODE"
    );
    Some(format!(
        "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand {}",
        powershell_encoded(&script)?
    ))
}

fn windows_terminal_command(cwd: &str) -> Option<String> {
    if !valid_windows_absolute(cwd, true) {
        return None;
    }
    let script = format!("Set-Location -LiteralPath {}", powershell_literal(cwd));
    Some(format!(
        "powershell.exe -NoLogo -NoProfile -NoExit -EncodedCommand {}",
        powershell_encoded(&script)?
    ))
}

struct AskpassBroker {
    listener: TcpListener,
    address: SocketAddr,
    token: String,
    password: Arc<SecretString>,
    user: String,
}

impl AskpassBroker {
    async fn bind(password: Arc<SecretString>, user: String) -> AppResult<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let address = listener.local_addr()?;
        Ok(Self {
            listener,
            address,
            token: uuid::Uuid::new_v4().to_string(),
            password,
            user,
        })
    }

    fn configure_tokio(&self, command: &mut Command) -> AppResult<()> {
        let executable = std::env::current_exe()?;
        command
            .env("SSH_ASKPASS", executable)
            .env("SSH_ASKPASS_REQUIRE", "force")
            .env("DISPLAY", ":0")
            .env(ASKPASS_ADDRESS_ENV, self.address.to_string())
            .env(ASKPASS_TOKEN_ENV, &self.token)
            .env("PRAGENT_SSH_ASKPASS_USER", &self.user);
        Ok(())
    }

    fn configure_pty(&self, command: &mut portable_pty::CommandBuilder) -> AppResult<()> {
        let executable = std::env::current_exe()?;
        command.env("SSH_ASKPASS", executable.to_string_lossy().as_ref());
        command.env("SSH_ASKPASS_REQUIRE", "force");
        command.env("DISPLAY", ":0");
        command.env(ASKPASS_ADDRESS_ENV, self.address.to_string());
        command.env(ASKPASS_TOKEN_ENV, &self.token);
        command.env("PRAGENT_SSH_ASKPASS_USER", &self.user);
        Ok(())
    }

    async fn serve(self) {
        let result = tokio::time::timeout(Duration::from_secs(30), async {
            let (mut stream, peer) = self.listener.accept().await?;
            if !peer.ip().is_loopback() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "non-local askpass client",
                ));
            }
            let mut token = read_async_frame(&mut stream, 128).await?;
            let prompt = read_async_frame(&mut stream, 1024).await?;
            let token_valid = constant_time_eq(&token, self.token.as_bytes());
            zeroize(&mut token);
            if !token_valid || !valid_password_prompt(&prompt, &self.user) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "invalid askpass request",
                ));
            }
            write_async_frame(&mut stream, &self.password.0).await?;
            Ok::<(), std::io::Error>(())
        })
        .await;
        let _ = result;
    }
}

async fn read_async_frame(stream: &mut TokioTcpStream, max: usize) -> std::io::Result<Vec<u8>> {
    let size = stream.read_u32().await? as usize;
    if size > max {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "askpass frame too large",
        ));
    }
    let mut value = vec![0; size];
    stream.read_exact(&mut value).await?;
    Ok(value)
}

async fn write_async_frame(stream: &mut TokioTcpStream, value: &[u8]) -> std::io::Result<()> {
    stream.write_u32(value.len() as u32).await?;
    stream.write_all(value).await?;
    stream.flush().await
}

fn write_sync_frame(stream: &mut TcpStream, value: &[u8]) -> std::io::Result<()> {
    stream.write_all(&(value.len() as u32).to_be_bytes())?;
    stream.write_all(value)
}

fn read_sync_frame(stream: &mut TcpStream, max: usize) -> std::io::Result<Vec<u8>> {
    let mut size = [0; 4];
    stream.read_exact(&mut size)?;
    let size = u32::from_be_bytes(size) as usize;
    if size > max || size > ASKPASS_FRAME_LIMIT {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "askpass frame too large",
        ));
    }
    let mut value = vec![0; size];
    stream.read_exact(&mut value)?;
    Ok(value)
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right)
        .fold(0u8, |difference, (a, b)| difference | (a ^ b))
        == 0
}

fn valid_password_prompt(prompt: &[u8], user: &str) -> bool {
    let Ok(prompt) = std::str::from_utf8(prompt) else {
        return false;
    };
    // OpenSSH 按 `%.30s` 截断密码提示中的用户名，精确相等同时兼容长用户名并防中间注入。
    let shown = &user[..user.len().min(30)];
    prompt.len() <= 1024
        && !prompt.chars().any(char::is_control)
        && prompt == format!("{shown}@pragent-pinned's password: ")
}

fn zeroize(value: &mut [u8]) {
    for byte in value {
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

pub fn is_ssh_askpass_helper() -> bool {
    std::env::var_os(ASKPASS_TOKEN_ENV).is_some()
}

pub fn run_ssh_askpass_helper() -> i32 {
    let result = (|| -> std::io::Result<()> {
        let args = std::env::args_os().skip(1).collect::<Vec<_>>();
        let Some(prompt) = args.first().and_then(|value| value.to_str()) else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "missing askpass prompt",
            ));
        };
        let user = std::env::var("PRAGENT_SSH_ASKPASS_USER").map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "missing expected SSH user",
            )
        })?;
        if !valid_password_prompt(prompt.as_bytes(), &user) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "unsupported askpass prompt",
            ));
        }
        let address = std::env::var(ASKPASS_ADDRESS_ENV)
            .map_err(|_| {
                std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing broker address")
            })?
            .parse::<SocketAddr>()
            .map_err(|_| {
                std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid broker address")
            })?;
        if !address.ip().is_loopback() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "askpass address is not local",
            ));
        }
        let token = std::env::var(ASKPASS_TOKEN_ENV).map_err(|_| {
            std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing broker token")
        })?;
        let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(5))?;
        stream.set_read_timeout(Some(Duration::from_secs(10)))?;
        stream.set_write_timeout(Some(Duration::from_secs(10)))?;
        write_sync_frame(&mut stream, token.as_bytes())?;
        write_sync_frame(&mut stream, prompt.as_bytes())?;
        let mut password = read_sync_frame(&mut stream, 1023)?;
        if password.is_empty()
            || password
                .iter()
                .any(|byte| matches!(*byte, 0 | b'\r' | b'\n'))
        {
            zeroize(&mut password);
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "invalid password response",
            ));
        }
        let mut stdout = std::io::stdout().lock();
        let write_result = stdout
            .write_all(&password)
            .and_then(|()| {
                stdout.write_all(
                    b"
",
                )
            })
            .and_then(|()| stdout.flush());
        zeroize(&mut password);
        write_result?;
        Ok(())
    })();
    if result.is_ok() {
        0
    } else {
        1
    }
}

fn shell_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

fn ssh_program() -> AppResult<PathBuf> {
    let candidates = if cfg!(windows) {
        #[cfg(windows)]
        let system_directory = windows_system_directory();
        #[cfg(not(windows))]
        let system_directory: Option<PathBuf> = None;
        system_directory
            .map(|root| root.join("OpenSSH/ssh.exe"))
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

#[cfg(windows)]
fn windows_system_directory() -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt;

    const MAX_PATH_CHARS: usize = 32_768;
    let mut buffer = vec![0u16; MAX_PATH_CHARS];
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetSystemDirectoryW(buffer: *mut u16, size: u32) -> u32;
    }
    let length = unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if length == 0 || length >= buffer.len() {
        return None;
    }
    buffer.truncate(length);
    Some(PathBuf::from(std::ffi::OsString::from_wide(&buffer)))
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

struct RemoteWorkspaceLaunchGuard {
    _target: RemoteTarget,
    askpass: Option<tokio::task::JoinHandle<()>>,
}

impl Drop for RemoteWorkspaceLaunchGuard {
    fn drop(&mut self) {
        if let Some(task) = self.askpass.take() {
            task.abort();
        }
    }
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
        let (command, name, askpass) = match &target {
            RemoteTarget::Wsl(wsl) => (wsl.terminal()?, "WSL Bash".to_string(), None),
            RemoteTarget::Ssh(ssh) => {
                let (command, name, askpass) = ssh.terminal().await?;
                (command, name, askpass)
            }
        };
        let launch_guard = RemoteWorkspaceLaunchGuard {
            _target: target,
            askpass,
        };
        Ok((command, name, cancel, launch_guard))
    }
}

impl WorkspaceRpc {
    async fn connect_restricted(
        command: Command,
        cwd: &str,
        expected_os: &str,
        detached: bool,
    ) -> AppResult<Self> {
        let connection = Self::connect(command, cwd, expected_os, detached).await?;
        if connection.identity()?.agent_mode.as_deref() != Some("readOnly") {
            return Err(AppError::Config(
                "Remote CLI does not support restricted workspace sessions".into(),
            ));
        }
        Ok(connection)
    }

    async fn connect(
        mut command: Command,
        cwd: &str,
        expected_os: &str,
        detached: bool,
    ) -> AppResult<Self> {
        #[cfg(windows)]
        command.creation_flags(if detached { 0x00000008 } else { 0x08000000 });
        #[cfg(not(windows))]
        let _ = detached;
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
        let cwd_matches = match expected_os {
            "linux" => identity.cwd == cwd,
            "windows" => windows_path_eq(&identity.cwd, cwd),
            _ => false,
        };
        if identity.workspace_protocol != 1
            || identity.os != expected_os
            || !cwd_matches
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
            assert!(WorkspaceRpc::connect(command, "/workspace", "linux", false)
                .await
                .is_err());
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
            assert!(
                WorkspaceRpc::connect(command("/wrong"), cwd, "linux", false)
                    .await
                    .is_err()
            );
            let mut connection = WorkspaceRpc::connect(command(cwd), cwd, "linux", false)
                .await
                .unwrap();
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
            assert!(WorkspaceRpc::connect(command(cwd), cwd, "linux", false)
                .await
                .is_ok());
        }
    }

    #[test]
    fn windows_ssh_paths_and_commands_are_safe_and_normalized() {
        assert!(valid_windows_absolute(r"C:\Users\dev\repo", true));
        assert!(valid_windows_absolute(r"\\server\share\project", true));
        assert!(!valid_windows_absolute(r"C:relative", true));
        assert!(!valid_windows_absolute(r"C:\repo\..\outside", true));
        assert!(!valid_windows_absolute(r"\\?\C:\repo", true));
        assert!(!valid_windows_absolute(r"C:\repo\file.txt:secret", true));
        assert!(windows_path_eq(r"c:/Users/dev/repo/", r"C:\users\DEV\repo"));
        assert_eq!(normalize_windows_path(r"C:/repo/"), r"C:\repo");
        let command = windows_rpc_command(
            r"C:\Users\dev\O'Brien project",
            r"C:\Program Files\PRAgent\pragent-cli.exe",
        )
        .unwrap();
        assert!(command
            .starts_with("powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand "));
        let encoded = command.split_whitespace().last().unwrap();
        let bytes = STANDARD.decode(encoded).unwrap();
        let (pairs, remainder) = bytes.as_chunks::<2>();
        assert!(remainder.is_empty());
        let units = pairs
            .iter()
            .copied()
            .map(u16::from_le_bytes)
            .collect::<Vec<_>>();
        let script = String::from_utf16(&units).unwrap();
        assert!(script.contains("'C:\\Users\\dev\\O''Brien project'"));
        assert!(script.contains("workspace-rpc --cwd"));
        assert!(!command.contains("O'Brien"));
        assert!(windows_terminal_command(r"C:\Users\dev\repo")
            .unwrap()
            .contains("-NoExit -EncodedCommand"));
    }

    #[tokio::test]
    async fn askpass_broker_returns_password_only_for_authenticated_prompt_once() {
        let password = Arc::new(SecretString(b"test-password".to_vec()));
        let broker = AskpassBroker::bind(password, "dev".into()).await.unwrap();
        let address = broker.address;
        let token = broker.token.clone();
        let server = tokio::spawn(broker.serve());
        let mut client = TokioTcpStream::connect(address).await.unwrap();
        write_async_frame(&mut client, token.as_bytes())
            .await
            .unwrap();
        write_async_frame(&mut client, b"dev@pragent-pinned's password: ")
            .await
            .unwrap();
        assert_eq!(
            read_async_frame(&mut client, 1023).await.unwrap(),
            b"test-password"
        );
        server.await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_secs(2), read_async_frame(&mut client, 1023),)
                .await
                .expect("askpass server should close the connection after one response")
                .is_err()
        );
    }

    #[test]
    fn ssh_password_is_redacted_and_askpass_is_fail_closed() {
        let key =
            STANDARD.encode([b"\0\0\0\x0bssh-ed25519\0\0\0\x20".as_slice(), &[7; 32]].concat());
        let password = "S3cr3t-密码";
        let target: SshWorkspace = serde_json::from_value(json!({
            "host": "host.example", "user": "dev", "port": 22,
            "hostKey": format!("ssh-ed25519 {key}"), "os": "linux",
            "authMethod": "password", "password": password,
            "cwd": "/home/dev/project", "executable": "/usr/local/bin/pragent-cli"
        }))
        .unwrap();
        target.validate().unwrap();
        assert!(!format!("{target:?}").contains(password));
        assert!(valid_password_prompt(
            b"dev@pragent-pinned's password: ",
            "dev"
        ));
        assert!(!valid_password_prompt(
            b"dev@evil.example's password: ",
            "dev"
        ));
        assert!(!valid_password_prompt(b"Enter passphrase for key: ", "dev"));
        assert!(!valid_password_prompt(
            b"dev@pragent-pinned's new password: ",
            "dev"
        ));
        assert!(!valid_password_prompt(
            b"other@pragent-pinned's password: ",
            "dev"
        ));
        let key_target: SshWorkspace = serde_json::from_value(json!({
            "host": "host.example", "user": "dev", "port": 22,
            "hostKey": format!("ssh-ed25519 {key}"), "os": "windows",
            "authMethod": "key", "cwd": r"C:\repo",
            "executable": r"C:\Program Files\PRAgent\pragent-cli.exe"
        }))
        .unwrap();
        key_target.validate().unwrap();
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

    #[test]
    fn password_prompt_matches_openssh_30_byte_truncation_and_blocks_middle_injection() {
        let long_user = "abcdefghijklmnopqrstuvwxyz1234567890";
        assert!(valid_password_prompt(
            b"abcdefghijklmnopqrstuvwxyz1234@pragent-pinned's password: ",
            long_user
        ));
        assert!(!valid_password_prompt(
            format!("{long_user}@pragent-pinned's password: ").as_bytes(),
            long_user
        ));
        assert!(valid_password_prompt(
            b"dev@pragent-pinned's password: ",
            "dev"
        ));
        assert!(!valid_password_prompt(
            b"dev@evil.example@pragent-pinned's password: ",
            "dev"
        ));
    }
}
