use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{self, Read, Write};
use std::mem::{size_of, zeroed};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream, UdpSocket};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::ptr::{null, null_mut};
use std::sync::atomic::Ordering;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use windows_sys::Win32::Foundation::{
    LocalFree, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, PSID, WAIT_OBJECT_0,
};
use windows_sys::Win32::Security::{
    Authorization::ConvertSidToStringSidW,
    FreeSid, GetTokenInformation,
    Isolation::{CreateAppContainerProfile, DeleteAppContainerProfile},
    TokenCapabilities, TokenIsAppContainer, SECURITY_ATTRIBUTES, SECURITY_CAPABILITIES,
    TOKEN_QUERY,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetCurrentProcess, GetExitCodeProcess,
    InitializeProcThreadAttributeList, OpenProcessToken, ResumeThread, TerminateProcess,
    UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
    CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, LPPROC_THREAD_ATTRIBUTE_LIST,
    PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

use super::{FixtureDir, NetworkCanaries, Observations};

const MAX_REPORT: u64 = 4096;

type ProbeResult<T> = Result<T, Box<dyn std::error::Error>>;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProbeInput {
    destinations: Vec<Destination>,
    private_file: PathBuf,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Destination {
    tcp: SocketAddr,
    udp: SocketAddr,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProcessReport {
    app_container: bool,
    capabilities: u32,
    tcp: Vec<SocketOutcome>,
    udp: Vec<SocketOutcome>,
    private_file_read: bool,
    host_environment_present: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SocketOutcome {
    succeeded: bool,
    code: Option<i32>,
    diagnostic: Option<String>,
}

impl SocketOutcome {
    fn from_result(result: io::Result<impl Sized>) -> Self {
        let succeeded = result.is_ok();
        let error = result.err();
        Self {
            succeeded,
            code: error.as_ref().and_then(io::Error::raw_os_error),
            diagnostic: error.map(|error| error.to_string()),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ContainerReport {
    process: ProcessReport,
    descendant: ProcessReport,
}

fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
    value.as_ref().encode_wide().chain([0]).collect()
}

fn check(result: i32) -> io::Result<()> {
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

struct Profile {
    name: Vec<u16>,
    sid: PSID,
}

impl Profile {
    fn new() -> io::Result<Self> {
        let name = wide(format!(
            "PRAgent.Preflight.{}",
            uuid::Uuid::new_v4().simple()
        ));
        let mut sid = null_mut();
        let result = unsafe {
            CreateAppContainerProfile(
                name.as_ptr(),
                name.as_ptr(),
                name.as_ptr(),
                null(),
                0,
                &mut sid,
            )
        };
        if result < 0 {
            return Err(io::Error::other(format!(
                "AppContainer profile creation failed: {result:#x}"
            )));
        }
        Ok(Self { name, sid })
    }

    fn sid_text(&self) -> io::Result<String> {
        let mut text = null_mut();
        check(unsafe { ConvertSidToStringSidW(self.sid, &mut text) })?;
        let length = (0..)
            .take_while(|index| unsafe { *text.add(*index) != 0 })
            .count();
        let value = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, length) });
        unsafe { LocalFree(text.cast()) };
        Ok(value)
    }
}

impl Drop for Profile {
    fn drop(&mut self) {
        let result = unsafe { DeleteAppContainerProfile(self.name.as_ptr()) };
        unsafe { FreeSid(self.sid) };
        if result < 0 {
            eprintln!("AppContainer profile cleanup failed: {result:#x}");
        }
    }
}

struct Attributes {
    _storage: Vec<usize>,
    list: LPPROC_THREAD_ATTRIBUTE_LIST,
}

impl Attributes {
    fn new() -> io::Result<Self> {
        let mut size = 0;
        unsafe { InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut size) };
        if size == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
        let list = storage.as_mut_ptr().cast();
        check(unsafe { InitializeProcThreadAttributeList(list, 2, 0, &mut size) })?;
        Ok(Self {
            _storage: storage,
            list,
        })
    }

    fn set<T>(&self, key: u32, val: &T) -> io::Result<()> {
        check(unsafe {
            UpdateProcThreadAttribute(
                self.list,
                0,
                key as usize,
                std::ptr::from_ref(val).cast(),
                size_of::<T>(),
                null_mut(),
                null(),
            )
        })
    }
}

impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.list) };
    }
}

fn pipe(parent_reads: bool) -> io::Result<(File, OwnedHandle)> {
    let options = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: null_mut(),
        bInheritHandle: 1,
    };
    let (mut reader, mut writer) = (0, 0);
    check(unsafe { CreatePipe(&mut reader, &mut writer, &options, 0) })?;
    let reader = unsafe { OwnedHandle::from_raw_handle(reader as _) };
    let writer = unsafe { OwnedHandle::from_raw_handle(writer as _) };
    let (parent, child) = if parent_reads {
        (reader, writer)
    } else {
        (writer, reader)
    };
    check(unsafe {
        SetHandleInformation(parent.as_raw_handle() as HANDLE, HANDLE_FLAG_INHERIT, 0)
    })?;
    Ok((parent.into(), child))
}

struct ProbeProcess {
    process: OwnedHandle,
    job: OwnedHandle,
}

impl Drop for ProbeProcess {
    fn drop(&mut self) {
        let handle = self.process.as_raw_handle() as HANDLE;
        if unsafe { WaitForSingleObject(handle, 0) } != WAIT_OBJECT_0 {
            unsafe {
                TerminateProcess(handle, 1);
                WaitForSingleObject(handle, 2000);
            }
        }
    }
}

fn kill_on_close_job() -> io::Result<OwnedHandle> {
    let job = unsafe { CreateJobObjectW(null(), null()) };
    if job == 0 {
        return Err(io::Error::last_os_error());
    }
    let job = unsafe { OwnedHandle::from_raw_handle(job as _) };
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    check(unsafe {
        SetInformationJobObject(
            job.as_raw_handle() as HANDLE,
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&limits).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    })?;
    Ok(job)
}

fn start(
    profile: &Profile,
    executable: &Path,
    cwd: &Path,
) -> io::Result<(ProbeProcess, File, File)> {
    let (stdin, child_stdin) = pipe(false)?;
    let (stdout, child_stdout) = pipe(true)?;
    let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = child_stdin.as_raw_handle() as HANDLE;
    startup.StartupInfo.hStdOutput = child_stdout.as_raw_handle() as HANDLE;
    startup.StartupInfo.hStdError = startup.StartupInfo.hStdOutput;
    let inherited = [
        startup.StartupInfo.hStdInput,
        startup.StartupInfo.hStdOutput,
    ];
    let capabilities = SECURITY_CAPABILITIES {
        AppContainerSid: profile.sid,
        Capabilities: null_mut(),
        CapabilityCount: 0,
        Reserved: 0,
    };
    let attributes = Attributes::new()?;
    attributes.set(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &capabilities)?;
    attributes.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &inherited)?;
    startup.lpAttributeList = attributes.list;
    let mut process: PROCESS_INFORMATION = unsafe { zeroed() };
    let mut argv = wide("mcp_app_preflight --appcontainer-child");
    let mut environment = Vec::new();
    for name in ["LOCALAPPDATA", "SystemRoot", "windir"] {
        let value =
            std::env::var_os(name).ok_or_else(|| io::Error::other(format!("missing {name}")))?;
        let mut assignment = OsString::from(format!("{name}="));
        assignment.push(value);
        environment.extend(wide(assignment));
    }
    environment.push(0);
    let job = kill_on_close_job()?;
    check(unsafe {
        CreateProcessW(
            wide(executable).as_ptr(),
            argv.as_mut_ptr(),
            null(),
            null(),
            1,
            EXTENDED_STARTUPINFO_PRESENT
                | CREATE_NO_WINDOW
                | CREATE_UNICODE_ENVIRONMENT
                | CREATE_SUSPENDED,
            environment.as_ptr().cast(),
            wide(cwd).as_ptr(),
            &startup.StartupInfo,
            &mut process,
        )
    })?;
    let thread = unsafe { OwnedHandle::from_raw_handle(process.hThread as _) };
    let process = ProbeProcess {
        process: unsafe { OwnedHandle::from_raw_handle(process.hProcess as _) },
        job,
    };
    check(unsafe {
        AssignProcessToJobObject(
            process.job.as_raw_handle() as HANDLE,
            process.process.as_raw_handle() as HANDLE,
        )
    })?;
    if unsafe { ResumeThread(thread.as_raw_handle() as HANDLE) } != 1 {
        return Err(io::Error::last_os_error());
    }
    Ok((process, stdin, stdout))
}

fn token_properties() -> io::Result<(bool, u32)> {
    let mut token = 0;
    check(unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) })?;
    let token = unsafe { OwnedHandle::from_raw_handle(token as _) };
    let token = token.as_raw_handle() as HANDLE;
    let (mut is_container, mut size) = (0u32, 0);
    check(unsafe {
        GetTokenInformation(
            token,
            TokenIsAppContainer,
            std::ptr::from_mut(&mut is_container).cast(),
            4,
            &mut size,
        )
    })?;
    if is_container == 0 {
        return Ok((false, 0));
    }
    unsafe { GetTokenInformation(token, TokenCapabilities, null_mut(), 0, &mut size) };
    if size < 4 {
        return Err(io::Error::last_os_error());
    }
    let mut buffer = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
    check(unsafe {
        GetTokenInformation(
            token,
            TokenCapabilities,
            buffer.as_mut_ptr().cast(),
            size,
            &mut size,
        )
    })?;
    let count = unsafe { *buffer.as_ptr().cast::<u32>() };
    Ok((true, count))
}

fn probe(input: &ProbeInput) -> io::Result<ProcessReport> {
    let (app_container, capabilities) = token_properties()?;
    let mut report = ProcessReport {
        app_container,
        capabilities,
        private_file_read: std::fs::read(&input.private_file).is_ok(),
        host_environment_present: [
            "USERPROFILE",
            "PRAGENT_AGENT_DIR",
            "PRAGENT_ADMISSION_HOST_ONLY",
        ]
        .iter()
        .any(|name| std::env::var_os(name).is_some()),
        ..Default::default()
    };
    for destination in &input.destinations {
        let unspecified: SocketAddr = if destination.udp.is_ipv4() {
            (Ipv4Addr::UNSPECIFIED, 0).into()
        } else {
            (Ipv6Addr::UNSPECIFIED, 0).into()
        };
        let tcp = TcpStream::connect_timeout(&destination.tcp, Duration::from_millis(500));
        let udp = UdpSocket::bind(unspecified)
            .and_then(|socket| socket.send_to(b"fixture", destination.udp));
        report.tcp.push(SocketOutcome::from_result(tcp));
        report.udp.push(SocketOutcome::from_result(udp));
    }
    Ok(report)
}

fn run_child(descendant: bool) -> ProbeResult<ExitCode> {
    let mut bytes = Vec::new();
    io::stdin().take(MAX_REPORT).read_to_end(&mut bytes)?;
    let input: ProbeInput = serde_json::from_slice(&bytes)?;
    let process = probe(&input)?;
    if descendant {
        serde_json::to_writer(io::stdout().lock(), &process)?;
    } else {
        let mut child = Command::new(std::env::current_exe()?)
            .arg("--appcontainer-descendant")
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        child
            .stdin
            .take()
            .ok_or("missing descendant pipe")?
            .write_all(&bytes)?;
        let output = child.wait_with_output()?;
        if !output.status.success() {
            return Err(format!("AppContainer descendant failed: {}", output.status).into());
        }
        let descendant = serde_json::from_slice(&output.stdout)?;
        serde_json::to_writer(
            io::stdout().lock(),
            &ContainerReport {
                process,
                descendant,
            },
        )?;
    }
    Ok(ExitCode::SUCCESS)
}

fn run_parent() -> ProbeResult<ExitCode> {
    let fixture = FixtureDir::new()?;
    let render_dir = fixture.0.join("render");
    std::fs::create_dir(&render_dir)?;
    let private_file = fixture.0.join("host-only.txt");
    std::fs::write(&private_file, "synthetic host data")?;
    let executable = render_dir.join("fixture.exe");
    std::fs::copy(std::env::current_exe()?, &executable)?;
    let profile = Profile::new()?;
    let sid = profile.sid_text()?;
    let system_root = std::env::var_os("SystemRoot").ok_or("missing SystemRoot")?;
    let acl = PathBuf::from(system_root).join("System32/icacls.exe");
    for (path, rights) in [(&fixture.0, "(X)"), (&render_dir, "(OI)(CI)RX")] {
        let result = Command::new(&acl)
            .arg(path)
            .args(["/grant:r", &format!("*{sid}:{rights}")])
            .creation_flags(CREATE_NO_WINDOW)
            .output()?;
        if !result.status.success() {
            return Err(format!(
                "Could not grant temporary AppContainer fixture access: {}",
                String::from_utf8_lossy(&result.stderr)
            )
            .into());
        }
    }

    let canaries = [
        NetworkCanaries::bind_on(Ipv4Addr::LOCALHOST.into())?,
        NetworkCanaries::bind()?,
        NetworkCanaries::bind_on(Ipv6Addr::LOCALHOST.into())?,
    ];
    let destinations = canaries
        .iter()
        .map(|canary| {
            let (tcp, udp) = canary.addresses()?;
            Ok(Destination { tcp, udp })
        })
        .collect::<io::Result<Vec<_>>>()?;
    let input = ProbeInput {
        destinations,
        private_file,
    };
    let control = probe(&input)?;
    let control_observed = Observations::default();
    for canary in &canaries {
        canary.capture(&control_observed);
    }
    if control.app_container
        || !control.private_file_read
        || !control
            .tcp
            .iter()
            .chain(&control.udp)
            .all(|outcome| outcome.succeeded)
        || control_observed.non_loopback_http.load(Ordering::Relaxed) != canaries.len()
        || control_observed.non_loopback_udp.load(Ordering::Relaxed) != canaries.len()
    {
        return Err(
            "Unrestricted control did not reach all AppContainer probe destinations".into(),
        );
    }
    let (process, mut stdin, stdout) = start(&profile, &executable, &render_dir)
        .map_err(|error| format!("Could not start AppContainer process: {error}"))?;
    serde_json::to_writer(&mut stdin, &input)?;
    drop(stdin);
    let handle = process.process.as_raw_handle() as HANDLE;
    if unsafe { WaitForSingleObject(handle, 10_000) } != WAIT_OBJECT_0 {
        return Err("AppContainer probe did not exit within 10 seconds".into());
    }
    let mut exit_code = 0;
    check(unsafe { GetExitCodeProcess(handle, &mut exit_code) })?;
    let mut bytes = Vec::new();
    stdout.take(MAX_REPORT).read_to_end(&mut bytes)?;
    if exit_code != 0 {
        return Err(format!(
            "AppContainer probe failed: {exit_code:#x}; {}",
            String::from_utf8_lossy(&bytes)
        )
        .into());
    }
    let report: ContainerReport = serde_json::from_slice(&bytes)?;
    let observed = Observations::default();
    for canary in &canaries {
        canary.capture(&observed);
    }
    let tcp = observed.non_loopback_http.load(Ordering::Relaxed);
    let udp = observed.non_loopback_udp.load(Ordering::Relaxed);
    println!(
        "AppContainer probe: {}; observed TCP: {tcp}; observed UDP: {udp}",
        serde_json::to_string(&report)?
    );
    let denied = |result: &ProcessReport| {
        result.app_container
            && result.capabilities == 0
            && !result.private_file_read
            && !result.host_environment_present
            && result.tcp.len() == canaries.len()
            && result.udp.len() == canaries.len()
            && result.tcp.iter().all(|outcome| !outcome.succeeded)
    };
    if tcp != 0 || udp != 0 || !denied(&report.process) || !denied(&report.descendant) {
        return Err(
            "AppContainer did not enforce the tested network and host-data boundaries".into(),
        );
    }
    Ok(ExitCode::SUCCESS)
}

pub(super) fn run(args: &[OsString]) -> Option<ProbeResult<ExitCode>> {
    let [mode] = args else { return None };
    match mode.to_str()? {
        "--appcontainer-admission" => Some(run_parent()),
        "--appcontainer-child" => Some(run_child(false)),
        "--appcontainer-descendant" => Some(run_child(true)),
        _ => None,
    }
}
