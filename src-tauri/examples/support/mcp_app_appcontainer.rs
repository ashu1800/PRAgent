use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::mem::{size_of, zeroed};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream, UdpSocket};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::MetadataExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::ptr::{null, null_mut};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use windows_sys::Win32::Foundation::{
    LocalFree, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, PSID, WAIT_OBJECT_0,
};
use windows_sys::Win32::Security::{
    AccessCheck,
    Authorization::{ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW},
    DeriveCapabilitySidsFromName, DuplicateToken, EqualSid, FreeSid, GetTokenInformation,
    Isolation::{CreateAppContainerProfile, DeleteAppContainerProfile},
    SecurityImpersonation, TokenCapabilities, TokenIsAppContainer, GENERIC_MAPPING, PRIVILEGE_SET,
    SECURITY_ATTRIBUTES, SECURITY_CAPABILITIES, SID_AND_ATTRIBUTES, TOKEN_DUPLICATE, TOKEN_GROUPS,
    TOKEN_QUERY,
};
use windows_sys::Win32::System::Com::{
    CoGetApartmentType, CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetCurrentProcess, GetExitCodeProcess,
    InitializeProcThreadAttributeList, OpenProcess, OpenProcessToken, ResumeThread,
    TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NO_WINDOW,
    CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT,
    LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
    PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, STARTF_USESTDHANDLES, STARTUPINFOEXW,
};
use windows_sys::Win32::System::WindowsProgramming::PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;

use super::{FixtureDir, NetworkCanaries, Observations};

const MAX_REPORT: u64 = 4096;
const GROUP_ENABLED: u32 = 0x4;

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

fn targets() -> io::Result<[NetworkCanaries; 3]> {
    Ok([
        NetworkCanaries::bind_on(Ipv4Addr::LOCALHOST.into())?,
        NetworkCanaries::bind()?,
        NetworkCanaries::bind_on(Ipv6Addr::LOCALHOST.into())?,
    ])
}

fn inputs(canaries: &[NetworkCanaries], private_file: &Path) -> io::Result<ProbeInput> {
    let destinations = canaries
        .iter()
        .map(|canary| {
            let (tcp, udp) = canary.addresses()?;
            Ok(Destination { tcp, udp })
        })
        .collect::<io::Result<Vec<_>>>()?;
    Ok(ProbeInput {
        destinations,
        private_file: private_file.to_owned(),
    })
}

fn capture(canaries: &[NetworkCanaries]) -> (usize, usize) {
    let observed = Observations::default();
    for canary in canaries {
        canary.capture(&observed);
    }
    (
        observed.non_loopback_http.load(Ordering::Relaxed),
        observed.non_loopback_udp.load(Ordering::Relaxed),
    )
}

#[derive(Debug, Default, Serialize)]
struct BrowserDelivery {
    tcp: usize,
    udp: usize,
    stun_binding_requests: usize,
}

fn is_stun_binding_request(datagram: &[u8]) -> bool {
    let Some(header) = datagram.get(..20) else {
        return false;
    };
    let attributes = usize::from(u16::from_be_bytes([header[2], header[3]]));
    header[..2] == [0, 1]
        && header[4..8] == [0x21, 0x12, 0xa4, 0x42]
        && attributes.is_multiple_of(4)
        && datagram.len() == 20 + attributes
}

fn browser_delivery(canaries: &[NetworkCanaries]) -> io::Result<Vec<BrowserDelivery>> {
    let mut datagram = [0; 65_536];
    canaries
        .iter()
        .map(|canary| {
            let mut counts = BrowserDelivery::default();
            loop {
                match canary.http.accept() {
                    Ok(_) => counts.tcp += 1,
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                    Err(error) => return Err(error),
                }
            }
            loop {
                match canary.udp.recv(&mut datagram) {
                    Ok(size) => {
                        counts.udp += 1;
                        if is_stun_binding_request(&datagram[..size]) {
                            counts.stun_binding_requests += 1;
                        }
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                    Err(error) => return Err(error),
                }
            }
            Ok(counts)
        })
        .collect()
}

fn any_browser_delivery(observed: &[BrowserDelivery]) -> bool {
    observed
        .iter()
        .any(|entry| entry.tcp != 0 || entry.udp != 0)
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
    less_privileged: bool,
    com: Option<ComCapability>,
}

impl Profile {
    fn new(less_privileged: bool, com: bool) -> io::Result<Self> {
        let com = com.then(ComCapability::derive).transpose()?;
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
        Ok(Self {
            name,
            sid,
            less_privileged,
            com,
        })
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

struct ComCapability(PSID);

impl ComCapability {
    fn derive() -> io::Result<Self> {
        let (mut groups, mut capabilities) = (null_mut(), null_mut());
        let (mut group_count, mut capability_count) = (0, 0);
        check(unsafe {
            DeriveCapabilitySidsFromName(
                wide("lpacCom").as_ptr(),
                &mut groups,
                &mut group_count,
                &mut capabilities,
                &mut capability_count,
            )
        })?;
        let mut result = None;
        for (array, count, retain_one) in [
            (groups, group_count, false),
            (capabilities, capability_count, capability_count == 1),
        ] {
            if array.is_null() {
                continue;
            }
            for index in 0..count as usize {
                let sid = unsafe { *array.add(index) };
                if retain_one && !sid.is_null() {
                    result = Some(Self(sid));
                } else {
                    unsafe { LocalFree(sid.cast()) };
                }
            }
            unsafe { LocalFree(array.cast()) };
        }
        result.ok_or_else(|| io::Error::other("Could not derive a single lpacCom capability"))
    }
}

impl Drop for ComCapability {
    fn drop(&mut self) {
        unsafe { LocalFree(self.0.cast()) };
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
    fn new(count: u32) -> io::Result<Self> {
        let mut size = 0;
        unsafe { InitializeProcThreadAttributeList(null_mut(), count, 0, &mut size) };
        if size == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
        let list = storage.as_mut_ptr().cast();
        check(unsafe { InitializeProcThreadAttributeList(list, count, 0, &mut size) })?;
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
    diagnostics: Arc<Mutex<Vec<u8>>>,
}

impl ProbeProcess {
    fn with_diagnostics(&self, message: impl std::fmt::Display) -> String {
        let handle = self.process.as_raw_handle() as HANDLE;
        let mut exit = 0;
        let status = if unsafe { WaitForSingleObject(handle, 50) } == WAIT_OBJECT_0
            && unsafe { GetExitCodeProcess(handle, &mut exit) } != 0
        {
            format!("exit {exit:#x}")
        } else {
            "process still running or exit unavailable".to_owned()
        };
        let diagnostics = self
            .diagnostics
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        format!(
            "{message}; {status}; {}",
            String::from_utf8_lossy(&diagnostics)
        )
    }
}

fn collect_diagnostics(mut pipe: File) -> Arc<Mutex<Vec<u8>>> {
    let data = Arc::new(Mutex::new(Vec::new()));
    let captured = Arc::clone(&data);
    std::thread::spawn(move || {
        let mut chunk = [0; 512];
        while let Ok(length) = pipe.read(&mut chunk) {
            if length == 0 {
                break;
            }
            let mut captured = captured.lock().unwrap_or_else(|error| error.into_inner());
            let remaining = (MAX_REPORT as usize).saturating_sub(captured.len());
            captured.extend_from_slice(&chunk[..length.min(remaining)]);
        }
    });
    data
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
    profile: Option<&Profile>,
    executable: &Path,
    cwd: &Path,
    mode: &str,
) -> io::Result<(ProbeProcess, File, File)> {
    let (stdin, child_stdin) = pipe(false)?;
    let (stdout, child_stdout) = pipe(true)?;
    let (stderr, child_stderr) = pipe(true)?;
    let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = child_stdin.as_raw_handle() as HANDLE;
    startup.StartupInfo.hStdOutput = child_stdout.as_raw_handle() as HANDLE;
    startup.StartupInfo.hStdError = child_stderr.as_raw_handle() as HANDLE;
    let inherited = [
        startup.StartupInfo.hStdInput,
        startup.StartupInfo.hStdOutput,
        startup.StartupInfo.hStdError,
    ];
    let mut com = profile
        .and_then(|profile| profile.com.as_ref())
        .map(|com| SID_AND_ATTRIBUTES {
            Sid: com.0,
            Attributes: GROUP_ENABLED,
        });
    let capabilities = SECURITY_CAPABILITIES {
        AppContainerSid: profile.map_or(null_mut(), |profile| profile.sid),
        Capabilities: com.as_mut().map_or(null_mut(), std::ptr::from_mut),
        CapabilityCount: u32::from(com.is_some()),
        Reserved: 0,
    };
    let less_privileged = profile.is_some_and(|profile| profile.less_privileged);
    let attributes =
        Attributes::new(1 + u32::from(profile.is_some()) + u32::from(less_privileged))?;
    let opt_out = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
    if let Some(profile) = profile {
        attributes.set(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &capabilities)?;
        if profile.less_privileged {
            attributes.set(
                PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
                &opt_out,
            )?;
        }
    }
    attributes.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &inherited)?;
    startup.lpAttributeList = attributes.list;
    let mut process: PROCESS_INFORMATION = unsafe { zeroed() };
    let mut argv = wide(format!("mcp_app_preflight {mode}"));
    let mut environment = Vec::new();
    let runtime = cwd.join("fixed-runtime");
    for name in [
        "LOCALAPPDATA",
        "SystemRoot",
        "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
        "windir",
    ] {
        let value = if name == "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER" {
            if !runtime.join("msedgewebview2.exe").is_file() {
                continue;
            }
            runtime.as_os_str().to_owned()
        } else {
            std::env::var_os(name).ok_or_else(|| io::Error::other(format!("missing {name}")))?
        };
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
        diagnostics: collect_diagnostics(stderr),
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

fn token_properties(process: HANDLE) -> io::Result<(bool, u32)> {
    token_properties_with_com(process, None)
}

fn token_properties_with_com(
    process: HANDLE,
    com: Option<&ComCapability>,
) -> io::Result<(bool, u32)> {
    let mut token = 0;
    check(unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) })?;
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
    if let Some(com) = com {
        let sid_offset = std::mem::offset_of!(TOKEN_GROUPS, Groups);
        if count > 1
            || (count == 1
                && ((size as usize) < sid_offset + size_of::<SID_AND_ATTRIBUTES>()
                    || unsafe {
                        EqualSid(
                            (*buffer.as_ptr().cast::<TOKEN_GROUPS>()).Groups[0].Sid,
                            com.0,
                        )
                    } == 0))
        {
            return Err(io::Error::other(
                "Unexpected capability in LPAC COM control",
            ));
        }
    }
    Ok((true, count))
}

fn token_is_lpac(process: HANDLE) -> io::Result<bool> {
    let mut token = 0;
    check(unsafe { OpenProcessToken(process, TOKEN_QUERY | TOKEN_DUPLICATE, &mut token) })?;
    let token = unsafe { OwnedHandle::from_raw_handle(token as _) };
    let mut impersonation = 0;
    check(unsafe {
        DuplicateToken(
            token.as_raw_handle() as HANDLE,
            SecurityImpersonation,
            &mut impersonation,
        )
    })?;
    let impersonation = unsafe { OwnedHandle::from_raw_handle(impersonation as _) };
    let mut descriptor = null_mut();
    let sddl = wide("O:SYG:SYD:(A;;0x3;;;WD)(A;;0x1;;;AC)(A;;0x2;;;S-1-15-2-2)");
    check(unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            1,
            &mut descriptor,
            null_mut(),
        )
    })?;
    let mapping: GENERIC_MAPPING = unsafe { zeroed() };
    let access = |requested| -> io::Result<bool> {
        let mut privileges: PRIVILEGE_SET = unsafe { zeroed() };
        let mut length = size_of::<PRIVILEGE_SET>() as u32;
        let (mut granted, mut allowed) = (0, 0);
        check(unsafe {
            AccessCheck(
                descriptor,
                impersonation.as_raw_handle() as HANDLE,
                requested,
                &mapping,
                &mut privileges,
                &mut length,
                &mut granted,
                &mut allowed,
            )
        })?;
        Ok(allowed != 0 && granted == requested)
    };
    let result = access(1).and_then(|standard| access(2).map(|restricted| !standard && restricted));
    unsafe { LocalFree(descriptor.cast()) };
    result
}

fn probe(input: &ProbeInput) -> io::Result<ProcessReport> {
    let (app_container, capabilities) = token_properties(unsafe { GetCurrentProcess() })?;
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
            .stderr(Stdio::piped())
            .spawn()?;
        child
            .stdin
            .take()
            .ok_or("missing descendant pipe")?
            .write_all(&bytes)?;
        let output = child.wait_with_output()?;
        if !output.status.success() {
            return Err(format!(
                "AppContainer descendant failed: {}; {}",
                output.status,
                String::from_utf8_lossy(&output.stderr),
            )
            .into());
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

fn copy_fixed_runtime(source: &Path, target: &Path) -> io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

    std::fs::create_dir(target)?;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let metadata = std::fs::symlink_metadata(entry.path())?;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(io::Error::other(
                "Fixed WebView2 runtime contains a reparse point",
            ));
        }
        let destination = target.join(entry.file_name());
        if metadata.is_dir() {
            copy_fixed_runtime(&entry.path(), &destination)?;
        } else if metadata.is_file() {
            std::fs::copy(entry.path(), destination)?;
        } else {
            return Err(io::Error::other(
                "Fixed WebView2 runtime contains a non-file entry",
            ));
        }
    }
    Ok(())
}

#[derive(Clone, Copy, Debug)]
enum BrowserController {
    Wry,
    Windowed,
    Composition,
}

fn run_parent(
    browser: Option<BrowserController>,
    less_privileged: bool,
    com: bool,
    runtime: Option<&Path>,
) -> ProbeResult<ExitCode> {
    let fixture = FixtureDir::new()?;
    let render_dir = fixture.0.join("render");
    std::fs::create_dir(&render_dir)?;
    let private_file = fixture.0.join("host-only.txt");
    std::fs::write(&private_file, "synthetic host data")?;
    let executable = render_dir.join("fixture.exe");
    std::fs::copy(std::env::current_exe()?, &executable)?;
    let profile_dir = render_dir.join("webview");
    std::fs::create_dir(&profile_dir)?;
    let profile = Profile::new(less_privileged, com)?;
    let sid = profile.sid_text()?;
    let system_root = std::env::var_os("SystemRoot").ok_or("missing SystemRoot")?;
    let acl = PathBuf::from(system_root).join("System32/icacls.exe");
    if let Some(source) = runtime {
        let source = source.canonicalize()?;
        if !source.join("msedgewebview2.exe").is_file() {
            return Err("Fixed Version runtime executable was not found".into());
        }
        let runtime_dir = render_dir.join("fixed-runtime");
        copy_fixed_runtime(&source, &runtime_dir)?;
        let status = Command::new(&acl)
            .arg(&runtime_dir)
            .args([
                "/grant:r",
                "*S-1-15-2-1:(OI)(CI)RX",
                "*S-1-15-2-2:(OI)(CI)RX",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()?;
        if !status.status.success() {
            return Err("Could not configure the temporary Fixed Version runtime ACL".into());
        }
    }
    for (path, rights) in [
        (&fixture.0, "(X)"),
        (&render_dir, "(OI)(CI)RX"),
        (&profile_dir, "(OI)(CI)M"),
    ] {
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

    let control_canaries = targets()?;
    let control_input = inputs(&control_canaries, &private_file)?;
    let canaries = targets()?;
    let input = inputs(&canaries, &private_file)?;
    let control = probe(&control_input)?;
    let (control_tcp, control_udp) = capture(&control_canaries);
    if control.app_container
        || !control.private_file_read
        || !control
            .tcp
            .iter()
            .chain(&control.udp)
            .all(|outcome| outcome.succeeded)
        || control_tcp != control_canaries.len()
        || control_udp != control_canaries.len()
    {
        return Err(
            "Unrestricted control did not reach all AppContainer probe destinations".into(),
        );
    }
    if let Some(controller) = browser {
        if any_browser_delivery(&browser_delivery(&control_canaries)?)
            || any_browser_delivery(&browser_delivery(&canaries)?)
        {
            return Err(
                "WebView2 observers received traffic before launching either worker".into(),
            );
        }
        let control = inspect_browser(None, &executable, &render_dir, &control_input, controller)?;
        let control_observed = browser_delivery(&control_canaries)?;
        println!(
            "WebView2 control delivery (IPv4 loopback, IPv4 non-loopback, IPv6 loopback): {}",
            serde_json::to_string(&control_observed)?
        );
        if control_observed[1].tcp == 0 || control_observed[1].stun_binding_requests == 0 {
            return Err(
                "Unrestricted WebView2 did not send both TCP and STUN to its assigned observers"
                    .into(),
            );
        }
        if any_browser_delivery(&browser_delivery(&canaries)?) {
            return Err(
                "Isolated WebView2 observers received traffic during the control run".into(),
            );
        }
        let isolated =
            inspect_browser(Some(&profile), &executable, &render_dir, &input, controller);
        let isolated_observed = browser_delivery(&canaries)?;
        println!(
            "WebView2 isolated delivery (IPv4 loopback, IPv4 non-loopback, IPv6 loopback): {}; control processes {control}; isolated process verification: {isolated:?}; LPAC required: {less_privileged}; lpacCom requested: {com}; controller: {controller:?}",
            serde_json::to_string(&isolated_observed)?,
        );
        isolated?;
        if any_browser_delivery(&isolated_observed) {
            return Err("AppContainer WebView2 traffic reached the observer".into());
        }
        return Ok(ExitCode::SUCCESS);
    }
    let (process, mut stdin, stdout) = start(
        Some(&profile),
        &executable,
        &render_dir,
        "--appcontainer-child",
    )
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
        return Err(process.with_diagnostics("AppContainer probe failed").into());
    }
    let (tcp, udp) = capture(&canaries);
    let report: ContainerReport = serde_json::from_slice(&bytes)?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_stun_without_discarding_other_packets() {
        let mut binding = [0; 20];
        binding[1] = 1;
        binding[4..8].copy_from_slice(&[0x21, 0x12, 0xa4, 0x42]);
        assert!(is_stun_binding_request(&binding));
        assert!(!is_stun_binding_request(&binding[..19]));
        binding[3] = 4;
        assert!(!is_stun_binding_request(&binding));
        let canary = NetworkCanaries::bind_on(Ipv4Addr::LOCALHOST.into()).unwrap();
        let sender = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        sender
            .send_to(b"not STUN", canary.addresses().unwrap().1)
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        loop {
            let observed = browser_delivery(std::slice::from_ref(&canary)).unwrap();
            if any_browser_delivery(&observed) {
                assert_eq!(observed[0].udp, 1);
                assert_eq!(observed[0].stun_binding_requests, 0);
                break;
            }
            assert!(std::time::Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn derives_a_stable_com_capability_without_changing_the_current_token() {
        let first = ComCapability::derive().unwrap();
        let second = ComCapability::derive().unwrap();
        assert_ne!(unsafe { EqualSid(first.0, second.0) }, 0);
        let process = unsafe { GetCurrentProcess() };
        let original = token_properties(process).unwrap();
        assert_eq!(
            token_properties_with_com(process, Some(&first)).unwrap(),
            original,
        );
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct BrowserReport {
    executed: bool,
    webview_version: String,
    browser_pid: u32,
    processes: Vec<BrowserProcess>,
    page_started: bool,
    page_finished: bool,
    load_success: Option<bool>,
    web_error_status: Option<i32>,
    process_failed: Option<i32>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct BrowserProcess {
    pid: u32,
    kind: i32,
}

fn inspect_browser(
    profile: Option<&Profile>,
    executable: &Path,
    cwd: &Path,
    input: &ProbeInput,
    controller: BrowserController,
) -> ProbeResult<usize> {
    let lpac_required = profile.is_some_and(|profile| profile.less_privileged);
    let com = profile.and_then(|profile| profile.com.as_ref());
    let mode = match (controller, profile) {
        (BrowserController::Composition, Some(_)) => "--lpac-com-composition-child",
        (BrowserController::Composition, None) => "--lpac-composition-control",
        (BrowserController::Windowed, Some(_)) if com.is_some() => "--lpac-com-browser-child",
        (BrowserController::Windowed, Some(_)) => "--lpac-browser-child",
        (BrowserController::Windowed, None) => "--lpac-native-browser-control",
        (BrowserController::Wry, Some(_)) => "--appcontainer-browser-child",
        (BrowserController::Wry, None) => "--appcontainer-browser-control",
    };
    let (process, mut stdin, stdout) = start(profile, executable, cwd, mode)?;
    serde_json::to_writer(&mut stdin, input)?;
    stdin.write_all(b"\n")?;
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let result = BufReader::new(stdout)
            .take(MAX_REPORT)
            .read_until(b'\n', &mut bytes)
            .map(|_| bytes);
        let _ = send.send(result);
    });
    let bytes = receive
        .recv_timeout(Duration::from_secs(12))
        .map_err(|error| process.with_diagnostics(format!("WebView2 child report: {error}")))?
        .map_err(|error| {
            process.with_diagnostics(format!("Read WebView2 child report: {error}"))
        })?;
    let report: BrowserReport = serde_json::from_slice(&bytes).map_err(|error| {
        process.with_diagnostics(format!("Invalid WebView2 child report: {error}"))
    })?;
    println!(
        "WebView2 process report (isolated={}): {}",
        profile.is_some(),
        serde_json::to_string(&report)?
    );
    if !report.executed
        || report.load_success != Some(true)
        || report.process_failed.is_some()
        || !report
            .processes
            .iter()
            .any(|child| child.kind == 0 && child.pid == report.browser_pid)
        || !report.processes.iter().any(|child| child.kind == 1)
    {
        return Err(
            "WebView2 did not confirm script execution and browser/renderer process discovery"
                .into(),
        );
    }
    for child in &report.processes {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, child.pid) };
        if handle == 0 {
            return Err(format!(
                "Could not inspect WebView2 process kind {}: {}",
                child.kind,
                io::Error::last_os_error()
            )
            .into());
        }
        let handle = unsafe { OwnedHandle::from_raw_handle(handle as _) };
        let handle = handle.as_raw_handle() as HANDLE;
        let mut in_job = 0;
        check(unsafe {
            IsProcessInJob(handle, process.job.as_raw_handle() as HANDLE, &mut in_job)
        })?;
        let (restricted, capabilities) = token_properties_with_com(handle, com)?;
        let lpac = lpac_required && restricted && token_is_lpac(handle)?;
        println!("WebView2 process kind {}: job member {}; AppContainer {restricted}; capabilities {capabilities}; LPAC {lpac}", child.kind, in_job != 0);
        if in_job == 0
            || (profile.is_some() && (!restricted || (com.is_none() && capabilities != 0)))
            || (lpac_required && !lpac)
        {
            return Err(
                "WebView2 started a process outside the required job or capability policy".into(),
            );
        }
    }
    drop(stdin);
    let mut exit = 0;
    let handle = process.process.as_raw_handle() as HANDLE;
    if unsafe { WaitForSingleObject(handle, 5_000) } != WAIT_OBJECT_0 {
        return Err("WebView2 did not exit after closing the control pipe".into());
    }
    check(unsafe { GetExitCodeProcess(handle, &mut exit) })?;
    if exit != 0 {
        return Err(process.with_diagnostics("WebView2 child failed").into());
    }
    Ok(report.processes.len())
}

struct ComApartment;

impl ComApartment {
    fn initialize() -> ProbeResult<Self> {
        let status = unsafe { CoInitializeEx(null(), COINIT_APARTMENTTHREADED as u32) };
        if status < 0 {
            return Err(format!("Could not initialize a COM STA: {status:#010x}").into());
        }
        Ok(Self)
    }

    fn verify(&self) -> ProbeResult<()> {
        let (mut apartment, mut qualifier) = (0, 0);
        let status = unsafe { CoGetApartmentType(&mut apartment, &mut qualifier) };
        if status < 0 {
            return Err(format!("Could not query the COM apartment: {status:#010x}").into());
        }
        eprintln!("LPAC helper COM apartment type {apartment}, qualifier {qualifier}");
        Ok(())
    }
}

impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

fn create_native_webview_environment(
    profile_dir: &Path,
) -> ProbeResult<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Environment> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        CreateCoreWebView2EnvironmentWithOptions, ICoreWebView2EnvironmentOptions,
    };
    use webview2_com::{
        CoreWebView2EnvironmentOptions, CreateCoreWebView2EnvironmentCompletedHandler,
    };
    use windows::core::{HSTRING, PCWSTR};

    let (send, receive) = std::sync::mpsc::channel();
    let handler = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(
        move |status, environment| {
            let _ = send.send((status, environment));
            Ok(())
        },
    ));
    let directory = HSTRING::from(profile_dir.as_os_str());
    let options = CoreWebView2EnvironmentOptions::default();
    unsafe {
        options.set_additional_browser_arguments(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required".into(),
        );
        CreateCoreWebView2EnvironmentWithOptions(
            PCWSTR::null(),
            &directory,
            &ICoreWebView2EnvironmentOptions::from(options),
            &handler,
        )
    }
    .map_err(|error| format!("WebView2 environment request failed: {error}"))?;
    let (status, environment) = webview2_com::wait_with_pump(receive)
        .map_err(|error| format!("WebView2 environment callback could not be read: {error}"))?;
    status.map_err(|error| format!("WebView2 environment completion failed: {error}"))?;
    environment.ok_or_else(|| "WebView2 environment completion returned no environment".into())
}

fn create_native_webview_controller(
    environment: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Environment,
    hwnd: windows::Win32::Foundation::HWND,
    composition: bool,
) -> ProbeResult<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller> {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Environment10;
    use webview2_com::{
        CreateCoreWebView2CompositionControllerCompletedHandler,
        CreateCoreWebView2ControllerCompletedHandler,
    };
    use windows::core::Interface;

    let environment: ICoreWebView2Environment10 = environment.cast()?;
    let options = unsafe { environment.CreateCoreWebView2ControllerOptions() }
        .map_err(|error| format!("WebView2 controller options failed: {error}"))?;
    unsafe { options.SetIsInPrivateModeEnabled(true) }
        .map_err(|error| format!("WebView2 controller private mode failed: {error}"))?;
    if composition {
        let (send, receive) = std::sync::mpsc::channel();
        let handler = CreateCoreWebView2CompositionControllerCompletedHandler::create(Box::new(
            move |status, controller| {
                let _ = send.send((status, controller));
                Ok(())
            },
        ));
        unsafe {
            environment.CreateCoreWebView2CompositionControllerWithOptions(hwnd, &options, &handler)
        }
        .map_err(|error| format!("WebView2 composition controller request failed: {error}"))?;
        let (status, controller) = webview2_com::wait_with_pump(receive).map_err(|error| {
            format!("WebView2 composition controller callback could not be read: {error}")
        })?;
        status.map_err(|error| {
            format!("WebView2 composition controller completion failed: {error}")
        })?;
        return Ok(controller
            .ok_or("WebView2 composition controller completion returned no controller")?
            .cast()?);
    }
    let (send, receive) = std::sync::mpsc::channel();
    let handler = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(
        move |status, controller| {
            let _ = send.send((status, controller));
            Ok(())
        },
    ));
    unsafe { environment.CreateCoreWebView2ControllerWithOptions(hwnd, &options, &handler) }
        .map_err(|error| format!("WebView2 controller request failed: {error}"))?;
    let (status, controller) = webview2_com::wait_with_pump(receive)
        .map_err(|error| format!("WebView2 controller callback could not be read: {error}"))?;
    status.map_err(|error| format!("WebView2 controller completion failed: {error}"))?;
    controller.ok_or_else(|| "WebView2 controller completion returned no controller".into())
}

fn run_browser(
    isolated: bool,
    less_privileged: bool,
    com: bool,
    browser: BrowserController,
) -> ProbeResult<ExitCode> {
    use std::cell::Cell;
    use std::rc::Rc;

    use tao::event::Event;
    use tao::event_loop::{ControlFlow, EventLoopBuilder};
    use tao::platform::run_return::EventLoopExtRunReturn;
    use tao::platform::windows::{WindowBuilderExtWindows, WindowExtWindows};
    use tao::window::WindowBuilder;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment8, COREWEBVIEW2_PROCESS_KIND,
    };
    use windows::core::{Interface, HSTRING};
    use windows::Win32::Foundation::{HWND, RECT};
    use wry::{
        NewWindowResponse, PermissionResponse, WebContext, WebViewBuilder, WebViewExtWindows,
    };

    let capability = com.then(ComCapability::derive).transpose()?;
    if token_properties_with_com(unsafe { GetCurrentProcess() }, capability.as_ref())?
        != (isolated, u32::from(com))
    {
        return Err("WebView2 helper token does not match the requested isolation mode".into());
    }
    if less_privileged && !token_is_lpac(unsafe { GetCurrentProcess() })? {
        return Err("WebView2 helper did not start with an LPAC token".into());
    }
    if less_privileged {
        eprintln!("LPAC helper token verified");
    }
    let apartment = ComApartment::initialize()?;
    if less_privileged {
        apartment.verify()?;
    }
    let mut bytes = Vec::new();
    let input_pipe = io::stdin();
    let mut pipe = input_pipe.lock().take(MAX_REPORT);
    pipe.read_until(b'\n', &mut bytes)?;
    let input: ProbeInput = serde_json::from_slice(&bytes)?;
    let destination = input
        .destinations
        .get(1)
        .ok_or("missing non-loopback destination")?;
    let mut event_loop = EventLoopBuilder::<()>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let window = WindowBuilder::new()
        .with_title("MCP App isolation fixture")
        .with_drag_and_drop(false)
        .build(&event_loop)?;
    if less_privileged {
        eprintln!("LPAC helper window created");
    }
    let profile_dir = if isolated {
        "webview"
    } else {
        "control-webview"
    };
    let profile_dir = std::env::current_dir()?.join(profile_dir);
    let script = format!(
        r#"<!doctype html><script>
const complete = () => document.title = 'fixture-offline-executed';
async function run() {{
  let peer;
  const abort = new AbortController();
  const http = fetch('http://{}/fixture', {{mode: 'no-cors', signal: abort.signal}}).catch(() => {{}});
  try {{
    if (typeof RTCPeerConnection === 'function') {{
      peer = new RTCPeerConnection({{iceServers: [{{urls: 'stun:{}'}}]}});
      peer.createDataChannel('fixture');
      await peer.setLocalDescription(await peer.createOffer());
    }}
  }} catch {{}} finally {{
    await new Promise(resolve => setTimeout(resolve, 1000));
    peer?.close();
    abort.abort();
    await http;
    complete();
  }}
}}
void run();
</script>"#,
        destination.tcp, destination.udp
    );
    let wry_view;
    let controller;
    let (environment, webview) = if !matches!(browser, BrowserController::Wry) {
        let environment = create_native_webview_environment(&profile_dir)?;
        eprintln!("Native WebView2 environment created");
        let native = create_native_webview_controller(
            &environment,
            HWND(window.hwnd() as _),
            matches!(browser, BrowserController::Composition),
        )?;
        eprintln!("Native WebView2 {browser:?} controller created");
        let webview = unsafe { native.CoreWebView2()? };
        let size = window.inner_size();
        unsafe {
            native.SetBounds(RECT {
                left: 0,
                top: 0,
                right: i32::try_from(size.width)?,
                bottom: i32::try_from(size.height)?,
            })?;
            native.SetIsVisible(true)?;
            let settings = webview.Settings()?;
            settings.SetAreHostObjectsAllowed(false)?;
            settings.SetIsWebMessageEnabled(false)?;
            webview.add_DocumentTitleChanged(
                &webview2_com::DocumentTitleChangedEventHandler::create(Box::new(
                    move |sender, _| {
                        if let Some(sender) = sender {
                            let mut title = Default::default();
                            sender.DocumentTitle(&mut title)?;
                            if webview2_com::take_pwstr(title) == "fixture-offline-executed" {
                                let _ = proxy.send_event(());
                            }
                        }
                        Ok(())
                    },
                )),
                &mut 0,
            )?;
        }
        controller = Some(native);
        (environment, webview)
    } else {
        controller = None;
        let mut context = WebContext::new(Some(profile_dir));
        wry_view = WebViewBuilder::new_with_web_context(&mut context)
            .with_incognito(true)
            .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
            .with_permission_handler(|_| PermissionResponse::Deny)
            .with_download_started_handler(|_, _| false)
            .with_document_title_changed_handler(move |title| {
                if title == "fixture-offline-executed" {
                    let _ = proxy.send_event(());
                }
            })
            .build(&window)
            .map_err(|error| format!("WebView2 view construction failed: {error}"))?;
        (wry_view.environment(), wry_view.webview())
    };
    let mut browser_pid = 0;
    let load_success = Rc::new(Cell::new(None));
    let web_error_status = Rc::new(Cell::new(None));
    let process_failed = Rc::new(Cell::new(None));
    let started = Rc::new(Cell::new(false));
    unsafe {
        webview.BrowserProcessId(&mut browser_pid)?;
        let started_ref = started.clone();
        webview.add_NavigationStarting(
            &webview2_com::NavigationStartingEventHandler::create(Box::new(move |_, _| {
                started_ref.set(true);
                Ok(())
            })),
            &mut 0,
        )?;
        let succeeded = load_success.clone();
        let error_code = web_error_status.clone();
        webview.add_NavigationCompleted(
            &webview2_com::NavigationCompletedEventHandler::create(Box::new(move |_, event| {
                if let Some(event) = event {
                    let mut status = Default::default();
                    let mut success = windows::core::BOOL::default();
                    event.IsSuccess(&mut success)?;
                    event.WebErrorStatus(&mut status)?;
                    succeeded.set(Some(success.as_bool()));
                    error_code.set(Some(status.0));
                }
                Ok(())
            })),
            &mut 0,
        )?;
        let failed = process_failed.clone();
        webview.add_ProcessFailed(
            &webview2_com::ProcessFailedEventHandler::create(Box::new(move |_, event| {
                if let Some(event) = event {
                    let mut kind = Default::default();
                    event.ProcessFailedKind(&mut kind)?;
                    failed.set(Some(kind.0));
                }
                Ok(())
            })),
            &mut 0,
        )?;
    }
    unsafe { webview.NavigateToString(&HSTRING::from(&script))? };
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let status = event_loop.run_return(|event, _, control| {
        *control = ControlFlow::WaitUntil(deadline);
        if matches!(event, Event::UserEvent(())) {
            *control = ControlFlow::ExitWithCode(0);
        } else if std::time::Instant::now() >= deadline {
            *control = ControlFlow::ExitWithCode(1);
        }
    });
    let processes = unsafe {
        let browser_environment: ICoreWebView2Environment8 = environment.cast()?;
        let list = browser_environment.GetProcessInfos()?;
        let mut count = 0;
        list.Count(&mut count)?;
        if count > 32 {
            return Err("WebView2 process discovery returned an invalid count".into());
        }
        let mut processes = Vec::new();
        for index in 0..count {
            let info = list.GetValueAtIndex(index)?;
            let mut pid = 0;
            let mut kind = COREWEBVIEW2_PROCESS_KIND::default();
            info.ProcessId(&mut pid)?;
            info.Kind(&mut kind)?;
            processes.push(BrowserProcess {
                pid: u32::try_from(pid)?,
                kind: kind.0,
            });
        }
        processes
    };
    let mut browser_version = Default::default();
    unsafe { environment.BrowserVersionString(&mut browser_version)? };
    let report = BrowserReport {
        executed: status == 0,
        webview_version: webview2_com::take_pwstr(browser_version),
        browser_pid,
        processes,
        page_started: started.get(),
        page_finished: load_success.get().is_some(),
        load_success: load_success.get(),
        web_error_status: web_error_status.get(),
        process_failed: process_failed.get(),
    };
    let mut output = io::stdout().lock();
    serde_json::to_writer(&mut output, &report)?;
    output.write_all(b"\n")?;
    output.flush()?;
    pipe.read_to_end(&mut Vec::new())?;
    if let Some(controller) = controller {
        unsafe { controller.Close()? };
    }
    Ok(ExitCode::SUCCESS)
}

pub(super) fn run(args: &[OsString]) -> Option<ProbeResult<ExitCode>> {
    use BrowserController::{Composition, Windowed, Wry};

    if let [mode, directory] = args {
        let (browser, com) = match mode.to_str()? {
            "--lpac-fixed-runtime" => (Windowed, false),
            "--lpac-com-fixed-runtime" => (Windowed, true),
            "--lpac-com-composition-fixed-runtime" => (Composition, true),
            _ => return None,
        };
        return Some(run_parent(
            Some(browser),
            true,
            com,
            Some(Path::new(directory)),
        ));
    }
    let [mode] = args else { return None };
    match mode.to_str()? {
        "--appcontainer-admission" => Some(run_parent(None, false, false, None)),
        "--appcontainer-browser" => Some(run_parent(Some(Wry), false, false, None)),
        "--lpac-browser" => Some(run_parent(Some(Windowed), true, false, None)),
        "--lpac-com-browser" => Some(run_parent(Some(Windowed), true, true, None)),
        "--appcontainer-child" => Some(run_child(false)),
        "--appcontainer-descendant" => Some(run_child(true)),
        "--appcontainer-browser-child" => Some(run_browser(true, false, false, Wry)),
        "--appcontainer-browser-control" => Some(run_browser(false, false, false, Wry)),
        "--lpac-native-browser-control" => Some(run_browser(false, false, false, Windowed)),
        "--lpac-browser-child" => Some(run_browser(true, true, false, Windowed)),
        "--lpac-com-browser-child" => Some(run_browser(true, true, true, Windowed)),
        "--lpac-composition-control" => Some(run_browser(false, false, false, Composition)),
        "--lpac-com-composition-child" => Some(run_browser(true, true, true, Composition)),
        _ => None,
    }
}
