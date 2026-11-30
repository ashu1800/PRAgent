use std::path::Path;

use serde::{Deserialize, Serialize};
use tokio::process::Command;

use crate::error::{AppError, AppResult};

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ShellIsolation {
    #[default]
    Off,
    Required,
    Invalid,
}

impl ShellIsolation {
    pub fn status(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Required if linux_backend_available() => "required",
            Self::Required => "unavailable",
            Self::Invalid => "invalid",
        }
    }
}

pub(crate) fn deserialize_setting<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<ShellIsolation>, D::Error> {
    let raw = serde_json::Value::deserialize(deserializer)?;
    Ok(Some(match raw.as_str() {
        Some("off") => ShellIsolation::Off,
        Some("required") => ShellIsolation::Required,
        _ => ShellIsolation::Invalid,
    }))
}

fn unavailable() -> AppError {
    AppError::Tool("Required OS shell isolation is unavailable; command was not started".into())
}

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
const BWRAP: &str = "/usr/bin/bwrap";

fn linux_backend_available() -> bool {
    #[cfg(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ))]
    {
        use std::os::unix::fs::MetadataExt;
        ["/usr", "/usr/bin", BWRAP].iter().all(|path| {
            std::fs::symlink_metadata(path).is_ok_and(|metadata| {
                !metadata.is_symlink()
                    && metadata.uid() == 0
                    && metadata.mode() & 0o6022 == 0
                    && if *path == BWRAP {
                        metadata.is_file() && metadata.mode() & 0o111 != 0
                    } else {
                        metadata.is_dir()
                    }
            })
        })
    }
    #[cfg(not(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )))]
    false
}

#[cfg(not(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
)))]
pub(super) fn prepare(_: &Path, _: &Path, _: &str, _: &[String]) -> AppResult<Command> {
    Err(unavailable())
}

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
pub(super) fn prepare(
    workspace: &Path,
    cwd: &Path,
    program: &str,
    argv: &[String],
) -> AppResult<Command> {
    use std::os::fd::AsRawFd;

    if !linux_backend_available() {
        return Err(unavailable());
    }
    let workspace = workspace.canonicalize()?;
    let cwd = cwd.canonicalize()?;
    let runtime = [
        "/bin",
        "/usr/bin",
        "/lib",
        "/lib64",
        "/usr/lib",
        "/usr/lib64",
        "/usr/libexec",
    ];
    let special = [
        "/proc", "/dev", "/sys", "/etc", "/run", "/var", "/tmp", "/usr", "/sbin", "/boot", "/root",
    ];
    let invalid_workspace = runtime.iter().chain(special.iter()).any(|path| {
        let path = Path::new(path);
        path.starts_with(&workspace) || (path != Path::new("/tmp") && workspace.starts_with(path))
    });
    let overlaps_home = dirs::home_dir()
        .and_then(|home| home.canonicalize().ok())
        .is_some_and(|home| home.starts_with(&workspace));
    if invalid_workspace
        || overlaps_home
        || !cwd.starts_with(&workspace)
        || has_nested_mount(&workspace)?
    {
        return Err(AppError::Tool(
            "Required OS isolation needs a working directory inside a non-system workspace".into(),
        ));
    }
    let shell = if Path::new(program).is_absolute() {
        Path::new(program).to_path_buf()
    } else if !program.contains('/') {
        Path::new("/usr/bin").join(program)
    } else {
        return Err(unavailable());
    };
    let target = shell.canonicalize().map_err(|_| unavailable())?;
    let is_system_shell = |path: &Path| {
        ["/bin", "/usr/bin"]
            .iter()
            .any(|root| path.parent() == Some(Path::new(root)))
    };
    if !target.is_file() || !is_system_shell(&shell) || !is_system_shell(&target) {
        return Err(AppError::Tool(
            "Required OS isolation supports only system shells under /bin or /usr/bin".into(),
        ));
    }

    use std::os::unix::fs::OpenOptionsExt;
    let root_handle = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(&workspace)?;
    let proc_handle = format!("/proc/self/fd/{}", root_handle.as_raw_fd());
    if std::fs::read_link(proc_handle)? != workspace {
        return Err(unavailable());
    }
    let filter = socket_filter()?;
    let filter_fd = filter.as_raw_fd();
    let workspace_fd = root_handle.as_raw_fd();
    let mut command = Command::new(BWRAP);
    command
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .current_dir("/")
        .args([
            "--unshare-user",
            "--disable-userns",
            "--assert-userns-disabled",
            "--unshare-pid",
            "--unshare-net",
            "--unshare-ipc",
            "--unshare-uts",
            "--die-with-parent",
            "--new-session",
            "--cap-drop",
            "ALL",
            "--clearenv",
            "--setenv",
            "PATH",
            "/usr/bin:/bin",
            "--setenv",
            "HOME",
            "/tmp",
            "--setenv",
            "TMPDIR",
            "/tmp",
            "--setenv",
            "LANG",
            "C.UTF-8",
            "--setenv",
            "PYTHONIOENCODING",
            "utf-8",
            "--setenv",
            "PYTHONUTF8",
            "1",
            "--proc",
            "/proc",
            "--dev",
            "/dev",
            "--tmpfs",
            "/tmp",
        ]);
    for path in runtime {
        if Path::new(path).is_dir() {
            command.args(["--ro-bind", path, path]);
        }
    }
    command
        .arg("--bind-fd")
        .arg(workspace_fd.to_string())
        .arg(&workspace)
        .arg("--chdir")
        .arg(&cwd)
        .arg("--seccomp")
        .arg(filter_fd.to_string())
        .arg("--")
        .arg(shell)
        .args(argv);
    unsafe {
        command.pre_exec(move || {
            for fd in [filter.as_raw_fd(), root_handle.as_raw_fd()] {
                if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    Ok(command)
}

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
fn has_nested_mount(workspace: &Path) -> AppResult<bool> {
    use std::os::unix::ffi::OsStrExt;

    let mounts = std::fs::read("/proc/self/mountinfo")?;
    for line in mounts
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
    {
        let field = line
            .split(|byte| *byte == b' ')
            .nth(4)
            .ok_or_else(unavailable)?;
        let mut decoded = Vec::with_capacity(field.len());
        let mut chars = field.iter().copied();
        while let Some(byte) = chars.next() {
            if byte == b'\\' {
                let first = chars
                    .next()
                    .filter(|byte| matches!(byte, b'0'..=b'3'))
                    .ok_or_else(unavailable)?
                    - b'0';
                let second = chars
                    .next()
                    .filter(|byte| matches!(byte, b'0'..=b'7'))
                    .ok_or_else(unavailable)?
                    - b'0';
                let third = chars
                    .next()
                    .filter(|byte| matches!(byte, b'0'..=b'7'))
                    .ok_or_else(unavailable)?
                    - b'0';
                decoded.push(first * 64 + second * 8 + third);
            } else {
                decoded.push(byte);
            }
        }
        let path = Path::new(std::ffi::OsStr::from_bytes(&decoded));
        if path != workspace && path.starts_with(workspace) {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
fn socket_filter() -> AppResult<std::fs::File> {
    use std::fs::File;
    use std::io::{Seek, Write};
    use std::os::fd::FromRawFd;

    const LOAD_WORD: u16 = 0x20;
    const JUMP_EQUAL: u16 = 0x15;
    const JUMP_SET: u16 = 0x45;
    const RETURN: u16 = 0x06;
    #[cfg(target_arch = "x86_64")]
    const ARCH: u32 = 0xc000003e;
    #[cfg(target_arch = "aarch64")]
    const ARCH: u32 = 0xc00000b7;

    let fd = unsafe { libc::memfd_create(c"pragent-shell-filter".as_ptr(), libc::MFD_CLOEXEC) };
    if fd < 0 {
        return Err(unavailable());
    }
    let mut file = unsafe { File::from_raw_fd(fd) };
    let mut write = |code: u16, yes: u8, no: u8, value: u32| -> std::io::Result<()> {
        file.write_all(&code.to_ne_bytes())?;
        file.write_all(&[yes, no])?;
        file.write_all(&value.to_ne_bytes())
    };
    write(LOAD_WORD, 0, 0, 4)?;
    write(JUMP_EQUAL, 1, 0, ARCH)?;
    write(RETURN, 0, 0, libc::SECCOMP_RET_KILL_PROCESS)?;
    write(LOAD_WORD, 0, 0, 0)?;
    #[cfg(target_arch = "x86_64")]
    {
        write(JUMP_SET, 0, 1, 0x4000_0000)?;
        write(RETURN, 0, 0, libc::SECCOMP_RET_KILL_PROCESS)?;
    }
    #[cfg(target_arch = "aarch64")]
    let _ = JUMP_SET;
    for syscall in [
        libc::SYS_socket,
        libc::SYS_connect,
        libc::SYS_io_uring_setup,
    ] {
        write(JUMP_EQUAL, 0, 1, syscall as u32)?;
        write(RETURN, 0, 0, libc::SECCOMP_RET_ERRNO | libc::EPERM as u32)?;
    }
    write(RETURN, 0, 0, libc::SECCOMP_RET_ALLOW)?;
    file.rewind()?;
    Ok(file)
}
