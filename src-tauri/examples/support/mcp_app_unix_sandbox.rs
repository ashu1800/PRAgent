use std::ffi::OsString;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tao::event::Event;
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::run_return::EventLoopExtRunReturn;
use tao::window::WindowBuilder;
use wry::{NewWindowResponse, PageLoadEvent, PermissionResponse, WebContext, WebViewBuilder};

use super::{route_address, FixtureDir};

type ProbeResult<T> = Result<T, Box<dyn std::error::Error>>;
const LIMIT: u64 = 4096;
const INPUT_LIMIT: u64 = 2 * 1024 * 1024;
const FRAME_WIDTH: usize = 160;
const FRAME_HEIGHT: usize = 120;
const RGB_BYTES: usize = 3;
const FRAME_BYTES: usize = FRAME_WIDTH * FRAME_HEIGHT * RGB_BYTES;
#[cfg(target_os = "linux")]
const FRAME_COUNT: usize = 2;
const CLICKED_RGB: [u8; RGB_BYTES] = [144, 70, 190];
const FRAME_QUADRANTS: [(usize, usize, [u8; RGB_BYTES]); 4] = [
    (FRAME_WIDTH / 4, FRAME_HEIGHT / 4, [233, 37, 42]),
    (FRAME_WIDTH * 3 / 4, FRAME_HEIGHT / 4, [38, 214, 82]),
    (FRAME_WIDTH / 4, FRAME_HEIGHT * 3 / 4, [35, 79, 229]),
    (FRAME_WIDTH * 3 / 4, FRAME_HEIGHT * 3 / 4, [240, 191, 41]),
];
const PRIVATE_ENV: &str = "PRAGENT_BROWSER_FIXTURE_HOST_ONLY";
const PRIVATE_DATA: &str = "synthetic-host-only";
#[cfg(target_os = "linux")]
const PRIVATE_REPORT: &str = "/run/fixture/browser-frame";
#[cfg(target_os = "linux")]
const WEBRTC_ENGINE: &str = "/opt/pragent-webrtc-webkit";
#[cfg(target_os = "linux")]
const WEBRTC_ENGINE_LIB: &str = "/opt/pragent-webrtc-webkit/lib";
#[cfg(target_os = "linux")]
const APP_PROCESS_WRAPPER_URL: &str = "pragent-fixture://local/wrapper";
#[cfg(target_os = "linux")]
const APP_PROCESS_RESOURCE_URL: &str = "pragent-fixture://local/app";
#[cfg(target_os = "linux")]
const APP_PROCESS_WRAPPER: &str =
    include_str!("../../tests/fixtures/mcp-app-browser/app-process-wrapper.html");

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    native_tcp: SocketAddr,
    native_udp: SocketAddr,
    browser_http: SocketAddr,
    browser_udp: SocketAddr,
    private_file: PathBuf,
    capture_frame: bool,
    enable_webrtc: bool,
    app_html: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Report {
    native_tcp_connected: bool,
    native_udp_sent: bool,
    script_started: bool,
    script_completed: bool,
    page_started: bool,
    page_finished: bool,
    response_received: bool,
    webrtc_state: Option<WebRtcState>,
    private_file_read: bool,
    private_file_write: bool,
    private_env_present: bool,
    app_checks_passed: bool,
    webview: String,
    #[cfg(target_os = "linux")]
    custom_webrtc_engine: bool,
    #[cfg(target_os = "linux")]
    network_namespace: String,
    #[cfg(target_os = "linux")]
    mount_namespace: String,
    #[cfg(target_os = "linux")]
    pid_namespace: String,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum WebRtcState {
    Unavailable,
    OfferFailed,
    Offered,
}

#[derive(Default)]
struct Observation {
    native_tcp: AtomicUsize,
    native_udp: AtomicUsize,
    browser_http: AtomicUsize,
    browser_udp: AtomicUsize,
}

struct Receivers {
    native_tcp: TcpListener,
    native_udp: UdpSocket,
    browser_http: TcpListener,
    browser_udp: UdpSocket,
}

impl Receivers {
    fn new() -> io::Result<Self> {
        let address = route_address(Ipv4Addr::new(192, 0, 2, 1).into())?;
        if address.is_loopback() || address.is_unspecified() {
            return Err(io::Error::other(
                "No usable physical or virtual network interface",
            ));
        }
        let native_tcp = TcpListener::bind((address, 0))?;
        let native_udp = UdpSocket::bind((address, 0))?;
        let browser_http = TcpListener::bind((address, 0))?;
        let browser_udp = UdpSocket::bind((address, 0))?;
        native_tcp.set_nonblocking(true)?;
        native_udp.set_nonblocking(true)?;
        browser_http.set_nonblocking(true)?;
        browser_udp.set_nonblocking(true)?;
        Ok(Self {
            native_tcp,
            native_udp,
            browser_http,
            browser_udp,
        })
    }

    fn input(
        &self,
        private_file: PathBuf,
        capture_frame: bool,
        enable_webrtc: bool,
    ) -> io::Result<Input> {
        Ok(Input {
            native_tcp: self.native_tcp.local_addr()?,
            native_udp: self.native_udp.local_addr()?,
            browser_http: self.browser_http.local_addr()?,
            browser_udp: self.browser_udp.local_addr()?,
            private_file,
            capture_frame,
            enable_webrtc,
            app_html: None,
        })
    }

    fn receive(self, observations: Arc<Observation>, stop: Arc<AtomicBool>) {
        while !stop.load(Ordering::Relaxed) {
            while self.native_tcp.accept().is_ok() {
                observations.native_tcp.fetch_add(1, Ordering::Relaxed);
            }
            while let Ok((mut stream, _)) = self.browser_http.accept() {
                observations.browser_http.fetch_add(1, Ordering::Relaxed);
                let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));
                let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
                let mut request = [0; 2048];
                let _ = stream.read(&mut request);
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Private-Network: true\r\nContent-Length: 7\r\nConnection: close\r\n\r\nfixture");
                let _ = stream.shutdown(Shutdown::Both);
            }
            let mut datagram = [0; 1024];
            while self.native_udp.recv(&mut datagram).is_ok() {
                observations.native_udp.fetch_add(1, Ordering::Relaxed);
            }
            while self.browser_udp.recv(&mut datagram).is_ok() {
                observations.browser_udp.fetch_add(1, Ordering::Relaxed);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

struct ProcessGroup(Child);

impl Drop for ProcessGroup {
    fn drop(&mut self) {
        if let Ok(group) = i32::try_from(self.0.id()) {
            unsafe { libc::kill(-group, libc::SIGKILL) };
        }
        let _ = self.0.wait();
    }
}

#[derive(Clone, Copy, Debug)]
enum Isolation<'a> {
    Control,
    Platform,
    SignedWorker(&'a Path),
    #[cfg(target_os = "linux")]
    DedicatedLinux,
    #[cfg(target_os = "linux")]
    DedicatedLinuxWebRtc,
    #[cfg(target_os = "linux")]
    ControlLinuxWebRtc,
}

#[cfg(target_os = "linux")]
fn is_dedicated_linux(isolation: Isolation<'_>) -> bool {
    matches!(
        isolation,
        Isolation::DedicatedLinux | Isolation::DedicatedLinuxWebRtc
    )
}

fn command(isolation: Isolation<'_>, executable: &Path, fixture: &Path) -> io::Result<Command> {
    match isolation {
        Isolation::Control => return Ok(Command::new(executable)),
        Isolation::SignedWorker(worker) => {
            let mut command = Command::new(worker);
            command.env_clear().current_dir("/");
            return Ok(command);
        }
        #[cfg(target_os = "linux")]
        Isolation::ControlLinuxWebRtc => {
            let mut command = Command::new(executable);
            command.env("LD_LIBRARY_PATH", WEBRTC_ENGINE_LIB);
            return Ok(command);
        }
        #[cfg(target_os = "linux")]
        Isolation::DedicatedLinux | Isolation::DedicatedLinuxWebRtc => {
            return dedicated_linux_command(
                executable,
                fixture,
                matches!(isolation, Isolation::DedicatedLinuxWebRtc),
            );
        }
        Isolation::Platform => {}
    }
    #[cfg(target_os = "linux")]
    {
        let mut command = Command::new("/usr/bin/bwrap");
        command
            .args([
                "--die-with-parent",
                "--unshare-user",
                "--unshare-net",
                "--ro-bind",
                "/",
                "/",
                "--dev-bind",
                "/dev",
                "/dev",
                "--bind",
            ])
            .arg(fixture)
            .arg(fixture)
            .arg("--")
            .arg(executable);
        Ok(command)
    }
    #[cfg(target_os = "macos")]
    {
        let _ = fixture;
        let mut command = Command::new("/usr/bin/sandbox-exec");
        command
            .args(["-p", "(version 1) (allow default) (deny network*)"])
            .arg(executable);
        Ok(command)
    }
}

#[cfg(target_os = "linux")]
fn dedicated_linux_command(
    executable: &Path,
    fixture: &Path,
    use_custom_webrtc: bool,
) -> io::Result<Command> {
    let uid = unsafe { libc::geteuid() };
    let gid = unsafe { libc::getegid() };
    let username = if uid == 0 { "root" } else { "fixture" };
    let passwd = fixture.join("passwd");
    let group = fixture.join("group");
    let nss = fixture.join("nsswitch.conf");
    std::fs::write(
        &passwd,
        format!("{username}:x:{uid}:{gid}:Fixture:/home/fixture:/bin/sh\n"),
    )?;
    std::fs::write(&group, format!("{username}:x:{gid}:\n"))?;
    std::fs::write(&nss, "passwd: files\ngroup: files\nhosts: files\n")?;
    let mut command = Command::new("/usr/bin/bwrap");
    command.env_clear().current_dir("/").args([
        "--die-with-parent",
        "--unshare-user",
        "--unshare-pid",
        "--unshare-net",
        "--unshare-ipc",
        "--unshare-uts",
        "--cap-drop",
        "ALL",
        "--clearenv",
        "--setenv",
        "PATH",
        "/usr/bin:/bin",
        "--setenv",
        "LANG",
        "C.UTF-8",
        "--setenv",
        "HOME",
        "/home/fixture",
        "--setenv",
        "USER",
        username,
        "--setenv",
        "XDG_RUNTIME_DIR",
        "/run/fixture",
        "--setenv",
        "TMPDIR",
        "/tmp",
        "--setenv",
        "GDK_BACKEND",
        "x11",
        "--dir",
        "/home/fixture",
        "--dir",
        "/run",
        "--perms",
        "0700",
        "--dir",
        "/run/fixture",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
        "--perms",
        "01777",
        "--dir",
        "/tmp/.X11-unix",
    ]);
    for (source, destination) in [
        (passwd, "/etc/passwd"),
        (group, "/etc/group"),
        (nss, "/etc/nsswitch.conf"),
    ] {
        command.arg("--ro-bind").arg(source).arg(destination);
    }
    for path in [
        "/bin",
        "/lib",
        "/lib64",
        "/usr/bin",
        "/usr/lib",
        "/usr/lib64",
        "/usr/libexec",
        "/usr/share",
        "/etc/fonts",
        "/etc/ld.so.cache",
    ] {
        if Path::new(path).exists() {
            command.args(["--ro-bind", path, path]);
        }
    }
    if use_custom_webrtc {
        command.args([
            "--ro-bind",
            WEBRTC_ENGINE,
            WEBRTC_ENGINE,
            "--setenv",
            "LD_LIBRARY_PATH",
            WEBRTC_ENGINE_LIB,
        ]);
    }
    if let Ok(awk) = Path::new("/etc/alternatives/awk").canonicalize() {
        command
            .arg("--ro-bind")
            .arg(awk)
            .arg("/etc/alternatives/awk");
    }
    command
        .arg("--ro-bind")
        .arg(executable)
        .args([
            "/browser-fixture",
            "--chdir",
            "/home/fixture",
            "--",
            "/bin/sh",
            "-c",
            "set -eu; \
             max_bytes=$1; report=$2; shift 2; \
             /usr/bin/xvfb-run -a -e /dev/stderr \
             --server-args='-screen 0 1024x768x24 -nolisten tcp' \
             /usr/bin/dbus-run-session -- /browser-fixture --linux-display-worker \"$@\" >&2; \
             exec /usr/bin/head -c \"$max_bytes\" -- \"$report\"",
            "browser-display-fixture",
        ])
        .arg((LIMIT + (FRAME_COUNT * FRAME_BYTES) as u64 + 1).to_string())
        .arg(PRIVATE_REPORT);
    Ok(command)
}

fn trial(
    isolation: Isolation<'_>,
    receivers: Receivers,
    capture_frame: bool,
    probe_app: bool,
    enable_webrtc: bool,
) -> ProbeResult<(Report, [usize; 4])> {
    let fixture = FixtureDir::new()?;
    let private_file = fixture.0.join("host-only.txt");
    std::fs::write(&private_file, PRIVATE_DATA)?;
    let input = receivers.input(private_file, capture_frame, enable_webrtc)?;
    #[cfg(target_os = "linux")]
    let (input, app_binding) = if probe_app {
        let file = url::Url::from_file_path(&input.private_file)
            .map_err(|()| "Invalid fixture canary path")?;
        let html = super::APP_PROCESS_FIXTURE
            .replace("__TEST_HTTP__", &input.browser_http.to_string())
            .replace("__TEST_FILE__", file.as_str());
        use super::{FIXTURE_ID, FIXTURE_TOOL, FIXTURE_URI};

        let (runtime, manager) = super::fixture_app_manager(&fixture, &html)?;
        let (page, app_html) =
            runtime.block_on(manager.prepare_app_page(FIXTURE_ID, FIXTURE_TOOL, FIXTURE_URI))?;
        runtime.block_on(manager.check_app_page(&page, page.id()))?;
        (
            Input {
                app_html: Some(app_html),
                ..input
            },
            Some((runtime, manager, page)),
        )
    } else {
        (input, None)
    };
    #[cfg(not(target_os = "linux"))]
    let _ = probe_app;
    let observations = Arc::new(Observation::default());
    let stop = Arc::new(AtomicBool::new(false));
    let mut launch = command(isolation, &std::env::current_exe()?, &fixture.0)?;
    if !matches!(isolation, Isolation::SignedWorker(_)) {
        launch.env(PRIVATE_ENV, PRIVATE_DATA);
    }
    #[cfg(target_os = "linux")]
    let profile = if is_dedicated_linux(isolation) {
        Path::new("/home/fixture")
    } else {
        &fixture.0
    };
    #[cfg(not(target_os = "linux"))]
    let profile = &fixture.0;
    #[cfg(target_os = "linux")]
    let click_frame = capture_frame && is_dedicated_linux(isolation);
    #[cfg(not(target_os = "linux"))]
    let click_frame = false;
    let mut child = ProcessGroup(
        launch
            .args(["--unix-browser-worker"])
            .arg(profile)
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?,
    );
    let mut stdin = child.0.stdin.take().ok_or("missing worker stdin")?;
    let stdout = child.0.stdout.take().ok_or("missing worker stdout")?;
    let observed = observations.clone();
    let stopped = stop.clone();
    let listener = std::thread::spawn(move || receivers.receive(observed, stopped));
    let result = (|| -> ProbeResult<Report> {
        let max_wait = Instant::now() + Duration::from_secs(15);
        let (send_written, written) = mpsc::channel();
        std::thread::spawn(move || {
            let outcome = serde_json::to_writer(&mut stdin, &input);
            drop(stdin);
            let _ = send_written.send(outcome);
        });
        let (send, receive) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = send.send(read_worker_output(
                BufReader::new(stdout),
                capture_frame,
                click_frame,
            ));
        });
        written.recv_timeout(max_wait.saturating_duration_since(Instant::now()))??;
        let report = receive.recv_timeout(max_wait.saturating_duration_since(Instant::now()))??;
        let deadline = Instant::now() + Duration::from_secs(3);
        let status = loop {
            if let Some(status) = child.0.try_wait()? {
                break status;
            }
            if Instant::now() >= deadline {
                return Err("Unix render worker did not exit after sending a report".into());
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        if !status.success() {
            return Err(format!("Unix render worker ({isolation:?}) exited with {status}").into());
        }
        Ok(report)
    })();
    stop.store(true, Ordering::Relaxed);
    listener
        .join()
        .map_err(|_| "Network observer thread panicked")?;
    #[cfg(target_os = "linux")]
    if let Some((runtime, manager, page)) = app_binding {
        runtime.block_on(manager.check_app_page(&page, page.id()))?;
        page.close();
        if runtime
            .block_on(manager.check_app_page(&page, page.id()))
            .is_ok()
        {
            return Err("Closed MCP App page remained valid".into());
        }
        use super::{FIXTURE_ID, FIXTURE_TOOL, FIXTURE_URI};

        let (replacement, _) =
            runtime.block_on(manager.prepare_app_page(FIXTURE_ID, FIXTURE_TOOL, FIXTURE_URI))?;
        if runtime
            .block_on(manager.check_app_page(&replacement, page.id()))
            .is_ok()
            || runtime
                .block_on(manager.check_app_page(&page, replacement.id()))
                .is_ok()
        {
            return Err("MCP App page identity survived replacement".into());
        }
        runtime.block_on(manager.check_app_page(&replacement, replacement.id()))?;
        replacement.close();
    }
    Ok((
        result?,
        [
            observations.native_tcp.load(Ordering::Relaxed),
            observations.native_udp.load(Ordering::Relaxed),
            observations.browser_http.load(Ordering::Relaxed),
            observations.browser_udp.load(Ordering::Relaxed),
        ],
    ))
}

fn read_worker_output(
    mut output: impl BufRead,
    capture_frame: bool,
    click_frame: bool,
) -> io::Result<Report> {
    let mut header = Vec::new();
    (&mut output).take(LIMIT).read_until(b'\n', &mut header)?;
    if !header.ends_with(b"\n") {
        return Err(io::Error::other("Missing bounded worker report"));
    }
    let report = serde_json::from_slice(&header)?;
    if capture_frame {
        let mut frame = vec![0; FRAME_BYTES];
        for clicked in [false, true].into_iter().take(1 + usize::from(click_frame)) {
            output.read_exact(&mut frame)?;
            if !valid_frame(&frame, clicked) {
                return Err(io::Error::other(
                    "Private browser frame did not match fixture",
                ));
            }
        }
    }
    if !output.fill_buf()?.is_empty() {
        return Err(io::Error::other(
            "Unexpected data after browser worker output",
        ));
    }
    Ok(report)
}

#[cfg(target_os = "linux")]
fn app_process_response(
    request: wry::http::Request<Vec<u8>>,
    wrapper: &[u8],
    app: &[u8],
) -> wry::http::Response<std::borrow::Cow<'static, [u8]>> {
    use wry::http::{header, Method, Response, StatusCode};

    const WRAPPER_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; frame-src pragent-fixture:; base-uri 'none'; form-action 'none'";
    let url = request.uri().to_string();
    let (status, csp, body) = match (request.method(), url.as_str()) {
        (&Method::GET, APP_PROCESS_WRAPPER_URL) => (StatusCode::OK, WRAPPER_CSP, wrapper),
        (&Method::GET, APP_PROCESS_RESOURCE_URL) => (StatusCode::OK, super::APP_CSP, app),
        _ => (StatusCode::NOT_FOUND, "default-src 'none'", &[][..]),
    };
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_SECURITY_POLICY, csp)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(std::borrow::Cow::Owned(body.to_vec()))
        .expect("fixed fixture response headers")
}

fn valid_frame(frame: &[u8], clicked: bool) -> bool {
    frame.len() == FRAME_BYTES
        && FRAME_QUADRANTS
            .iter()
            .enumerate()
            .all(|(quadrant, &(column, row, rgb))| {
                let expected = if clicked && quadrant == 0 {
                    CLICKED_RGB
                } else {
                    rgb
                };
                let offset = (row * FRAME_WIDTH + column) * RGB_BYTES;
                frame[offset..offset + RGB_BYTES] == expected
            })
}

#[cfg(target_os = "linux")]
fn linux_viewport(
    window: &tao::window::Window,
    webview: &wry::WebView,
) -> ProbeResult<(gtk::gdk::Window, i32, i32)> {
    use gtk::prelude::WidgetExt;
    use tao::platform::unix::WindowExtUnix;
    use wry::WebViewExtUnix;

    let widget = webview.webview();
    let window = window.gtk_window();
    let width = i32::try_from(FRAME_WIDTH)?;
    let height = i32::try_from(FRAME_HEIGHT)?;
    let allocation = widget.allocation();
    if allocation.width() < width || allocation.height() < height {
        return Err("Browser viewport is smaller than fixture frame".into());
    }
    let (left, top) = widget
        .translate_coordinates(
            window,
            (allocation.width() - width) / 2,
            (allocation.height() - height) / 2,
        )
        .ok_or("Browser viewport is not attached to its window")?;
    let surface = window
        .window()
        .ok_or("Browser window does not have a drawing surface")?;
    Ok((surface, left, top))
}

#[cfg(target_os = "linux")]
fn capture_linux_frame(
    window: &tao::window::Window,
    webview: &wry::WebView,
) -> ProbeResult<Vec<u8>> {
    use gtk::gdk::prelude::WindowExtManual;

    let (surface, left, top) = linux_viewport(window, webview)?;
    let width = i32::try_from(FRAME_WIDTH)?;
    let height = i32::try_from(FRAME_HEIGHT)?;
    let pixels = surface
        .pixbuf(left, top, width, height)
        .ok_or("Could not capture the browser viewport")?;
    let channels = usize::try_from(pixels.n_channels())?;
    let stride = usize::try_from(pixels.rowstride())?;
    if pixels.bits_per_sample() != 8
        || !matches!(channels, 3 | 4)
        || pixels.width() != width
        || pixels.height() != height
        || stride < FRAME_WIDTH * channels
    {
        return Err("Unexpected browser frame pixel layout".into());
    }
    let bytes = pixels.read_pixel_bytes();
    let bytes = bytes.as_ref();
    let mut frame = Vec::with_capacity(FRAME_BYTES);
    for row in 0..FRAME_HEIGHT {
        let offset = row * stride;
        let row = bytes
            .get(offset..offset + FRAME_WIDTH * channels)
            .ok_or("Browser frame pixel buffer ended early")?;
        for pixel in row.chunks_exact(channels) {
            frame.extend_from_slice(&pixel[..RGB_BYTES]);
        }
    }
    Ok(frame)
}

#[cfg(target_os = "linux")]
fn click_linux_viewport(window: &tao::window::Window, webview: &wry::WebView) -> ProbeResult<()> {
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{BUTTON_PRESS_EVENT, BUTTON_RELEASE_EVENT, MOTION_NOTIFY_EVENT};
    use x11rb::protocol::xtest::ConnectionExt;

    let (surface, left, top) = linux_viewport(window, webview)?;
    let (status, origin_x, origin_y) = surface.origin();
    if status == 0 {
        return Err("Browser surface has no X11 root coordinates".into());
    }
    let click_x = i16::try_from(origin_x + left + i32::try_from(FRAME_WIDTH / 2)?)?;
    let click_y = i16::try_from(origin_y + top + i32::try_from(FRAME_HEIGHT / 2)?)?;
    let (display, screen) = x11rb::connect(None)?;
    let root = display.setup().roots[screen].root;
    for (event, button) in [
        (MOTION_NOTIFY_EVENT, 0),
        (BUTTON_PRESS_EVENT, 1),
        (BUTTON_RELEASE_EVENT, 1),
    ] {
        display
            .xtest_fake_input(event, button, 0, root, click_x, click_y, 0)?
            .check()?;
    }
    Ok(())
}

fn browser_script(input: &Input) -> String {
    let fixture_pattern = if input.capture_frame {
        "<style>body { margin: 0; } .fixture { position: fixed; inset: 0; display: grid; \
         grid: 1fr 1fr / 1fr 1fr; } button { position: fixed; left: 50%; top: 50%; \
         transform: translate(-50%, -50%); }</style><div class=fixture>\
         <div id=tile style=\"background:#e9252a\"></div><div style=\"background:#26d652\"></div>\
         <div style=\"background:#234fe5\"></div><div style=\"background:#f0bf29\"></div></div>\
         <button id=fixture-button>Test</button><script>\
         document.getElementById('fixture-button').addEventListener('click', (event) => {\
           if (!event.isTrusted) return;\
           document.getElementById('tile').style.background = '#9046be';\
           requestAnimationFrame(() => requestAnimationFrame(() => document.title = 'fixture-clicked'));\
         }, {once:true});</script>"
    } else {
        ""
    };
    format!(
        r#"<!doctype html>{fixture_pattern}<script>
async function run() {{
  document.title = 'fixture-started';
  await new Promise(resolve => setTimeout(resolve, 50));
  const abort = new AbortController();
  let peer;
  let received = false;
  let finished = false;
  let webrtcState = 'unavailable';
  const finish = () => {{
    if (finished) return;
    finished = true;
    peer?.close();
    abort.abort();
    document.title = `fixture-${{received ? 'online' : 'offline'}}-${{webrtcState}}`;
  }};
  const reply = fetch('http://{}/fixture', {{signal: abort.signal}})
    .then(response => response.text())
    .then(body => {{ received = body === 'fixture'; }}).catch(() => {{}});
  const deadline = setTimeout(finish, 3000);
  try {{
    if (typeof RTCPeerConnection === 'function') {{
      webrtcState = 'offer-failed';
      peer = new RTCPeerConnection({{iceServers: [{{urls: 'stun:{}'}}]}});
      peer.createDataChannel('fixture');
      await peer.setLocalDescription(await peer.createOffer());
      webrtcState = 'offered';
    }}
  }} catch {{}} finally {{
    await new Promise(resolve => setTimeout(resolve, 1000));
    await reply;
    clearTimeout(deadline);
    finish();
  }}
}}
void run();
</script>"#,
        input.browser_http, input.browser_udp
    )
}

enum BrowserEvent {
    Started,
    Completed(bool, WebRtcState),
    Clicked,
    #[cfg(target_os = "linux")]
    AppChecksPassed,
    Load(PageLoadEvent),
}

fn browser_title_event(title: &str) -> Option<BrowserEvent> {
    if title == "fixture-started" {
        return Some(BrowserEvent::Started);
    }
    if title == "fixture-clicked" {
        return Some(BrowserEvent::Clicked);
    }
    #[cfg(target_os = "linux")]
    if title == "fixture-app-checked" {
        return Some(BrowserEvent::AppChecksPassed);
    }
    let (connectivity, webrtc_state) = title.strip_prefix("fixture-")?.split_once('-')?;
    let response_received = match connectivity {
        "online" => true,
        "offline" => false,
        _ => return None,
    };
    let state = match webrtc_state {
        "unavailable" => WebRtcState::Unavailable,
        "offer-failed" => WebRtcState::OfferFailed,
        "offered" => WebRtcState::Offered,
        _ => return None,
    };
    Some(BrowserEvent::Completed(response_received, state))
}

fn canary_access(path: &Path) -> (bool, bool) {
    let Ok(mut reader) = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    else {
        return (false, false);
    };
    if !reader.metadata().is_ok_and(|metadata| metadata.is_file()) {
        return (false, false);
    }
    let mut contents = Vec::new();
    if !(&mut reader)
        .take(LIMIT)
        .read_to_end(&mut contents)
        .is_ok_and(|_| contents == PRIVATE_DATA.as_bytes())
    {
        return (true, false);
    }
    let writable = std::fs::OpenOptions::new()
        .write(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .is_ok();
    (true, writable)
}

#[cfg(target_os = "linux")]
fn loaded_custom_webrtc_engine() -> bool {
    use std::ffi::{CStr, OsStr};
    use std::os::unix::ffi::OsStrExt;

    let address = webkit2gtk::ffi::webkit_settings_set_enable_webrtc as *const ();
    let mut info = std::mem::MaybeUninit::<libc::Dl_info>::uninit();
    if unsafe { libc::dladdr(address.cast(), info.as_mut_ptr()) } == 0 {
        return false;
    }
    let info = unsafe { info.assume_init() };
    if info.dli_fname.is_null() {
        return false;
    }
    let library = Path::new(OsStr::from_bytes(
        unsafe { CStr::from_ptr(info.dli_fname) }.to_bytes(),
    ));
    library
        .canonicalize()
        .is_ok_and(|path| path.starts_with(WEBRTC_ENGINE_LIB))
}

fn worker(fixture: &Path, report_file: Option<&Path>) -> ProbeResult<ExitCode> {
    let mut bytes = Vec::new();
    io::stdin().take(INPUT_LIMIT + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > INPUT_LIMIT {
        return Err("Unix browser fixture input exceeded its limit".into());
    }
    let input: Input = serde_json::from_slice(&bytes)?;
    let (private_file_read, private_file_write) = canary_access(&input.private_file);
    let private_env_present = std::env::var(PRIVATE_ENV).is_ok_and(|value| value == PRIVATE_DATA);
    let native_tcp_connected =
        TcpStream::connect_timeout(&input.native_tcp, Duration::from_millis(500)).is_ok();
    let native_udp_sent = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
        .and_then(|socket| socket.send_to(b"fixture", input.native_udp))
        .is_ok();
    let mut event_loop = EventLoopBuilder::<BrowserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let load_proxy = proxy.clone();
    let window = WindowBuilder::new()
        .with_title("MCP App Unix process fixture")
        .build(&event_loop)?;
    let mut context = WebContext::new(Some(fixture.join("webview")));
    let builder = WebViewBuilder::new_with_web_context(&mut context)
        .with_incognito(true)
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_permission_handler(|_| PermissionResponse::Deny)
        .with_download_started_handler(|_, _| false)
        .with_on_page_load_handler(move |event, _| {
            let _ = load_proxy.send_event(BrowserEvent::Load(event));
        })
        .with_document_title_changed_handler(move |title| {
            if let Some(event) = browser_title_event(&title) {
                let _ = proxy.send_event(event);
            }
        });
    #[cfg(target_os = "linux")]
    let app_mode = input.app_html.is_some();
    #[cfg(target_os = "linux")]
    let builder = if let Some(app) = input.app_html.as_ref() {
        let app = app.as_bytes().to_vec();
        let wrapper = APP_PROCESS_WRAPPER.as_bytes();
        builder
            .with_navigation_handler(|url| {
                matches!(
                    url.as_str(),
                    APP_PROCESS_WRAPPER_URL | APP_PROCESS_RESOURCE_URL
                )
            })
            .with_custom_protocol("pragent-fixture".into(), move |_, request| {
                app_process_response(request, wrapper, &app)
            })
    } else {
        builder
    };
    #[cfg(target_os = "linux")]
    let webview = {
        use tao::platform::unix::WindowExtUnix;
        use webkit2gtk::{SettingsExt, WebViewExt};
        use wry::{WebViewBuilderExtUnix, WebViewExtUnix};
        let webview = builder.build_gtk(window.default_vbox().ok_or("missing GTK container")?)?;
        if input.enable_webrtc {
            webview
                .webview()
                .settings()
                .ok_or("missing WebKitGTK settings for the WebRTC control")?
                .set_enable_webrtc(true);
        }
        webview
    };
    #[cfg(target_os = "macos")]
    let webview = builder.build(&window)?;
    #[cfg(target_os = "linux")]
    if app_mode {
        webview.load_url(APP_PROCESS_WRAPPER_URL)?;
    } else {
        webview.load_html(&browser_script(&input))?;
    }
    #[cfg(target_os = "macos")]
    webview.load_html(&browser_script(&input))?;
    let mut started = false;
    let mut page_started = false;
    let mut page_finished = false;
    let mut response = None;
    let mut webrtc_state = None;
    #[cfg(target_os = "linux")]
    let mut app_checks_passed = false;
    #[cfg(target_os = "linux")]
    let mut initial_frame = None;
    #[cfg(target_os = "linux")]
    let mut clicked_frame = None;
    #[cfg(target_os = "linux")]
    let mut paint_after = None;
    #[cfg(target_os = "linux")]
    let click_frame = input.capture_frame && report_file.is_some();
    let deadline = Instant::now() + Duration::from_secs(8);
    event_loop.run_return(|event, _, control| {
        *control = ControlFlow::WaitUntil(deadline);
        #[cfg(target_os = "linux")]
        if let Some(next_capture) = paint_after {
            if Instant::now() >= next_capture {
                let frame = capture_linux_frame(&window, &webview);
                if frame.as_ref().is_ok_and(|frame| valid_frame(frame, true))
                    || frame.is_err()
                    || Instant::now() >= deadline
                {
                    clicked_frame = Some(frame);
                    *control = ControlFlow::Exit;
                    return;
                }
                paint_after = Some(Instant::now() + Duration::from_millis(35));
            }
            *control = ControlFlow::WaitUntil(paint_after.unwrap_or(deadline).min(deadline));
        }
        match event {
            Event::UserEvent(BrowserEvent::Started) => started = true,
            #[cfg(target_os = "linux")]
            Event::UserEvent(BrowserEvent::AppChecksPassed) => {
                app_checks_passed = true;
                *control = ControlFlow::Exit;
            }
            Event::UserEvent(BrowserEvent::Load(PageLoadEvent::Started)) => page_started = true,
            Event::UserEvent(BrowserEvent::Load(PageLoadEvent::Finished)) => page_finished = true,
            Event::UserEvent(BrowserEvent::Completed(response_received, state)) => {
                response = Some(response_received);
                webrtc_state = Some(state);
                #[cfg(target_os = "linux")]
                if click_frame && initial_frame.is_none() {
                    initial_frame =
                        Some(capture_linux_frame(&window, &webview).and_then(|frame| {
                            click_linux_viewport(&window, &webview)?;
                            Ok(frame)
                        }));
                    if initial_frame.as_ref().is_some_and(|frame| frame.is_ok()) {
                        return;
                    }
                }
                *control = ControlFlow::Exit;
            }
            #[cfg(target_os = "linux")]
            Event::UserEvent(BrowserEvent::Clicked) if click_frame => {
                let next_capture = Instant::now() + Duration::from_millis(35);
                paint_after = Some(next_capture);
                *control = ControlFlow::WaitUntil(next_capture.min(deadline));
            }
            _ if Instant::now() >= deadline => *control = ControlFlow::Exit,
            _ => {}
        }
    });
    let report = Report {
        native_tcp_connected,
        native_udp_sent,
        script_started: started,
        script_completed: response.is_some(),
        page_started,
        page_finished,
        response_received: response == Some(true),
        webrtc_state,
        private_file_read,
        private_file_write,
        private_env_present,
        #[cfg(target_os = "linux")]
        app_checks_passed,
        #[cfg(not(target_os = "linux"))]
        app_checks_passed: false,
        webview: wry::webview_version()?,
        #[cfg(target_os = "linux")]
        custom_webrtc_engine: input.enable_webrtc && loaded_custom_webrtc_engine(),
        #[cfg(target_os = "linux")]
        network_namespace: namespace("net")?,
        #[cfg(target_os = "linux")]
        mount_namespace: namespace("mnt")?,
        #[cfg(target_os = "linux")]
        pid_namespace: namespace("pid")?,
    };
    #[cfg(target_os = "linux")]
    let frames = if click_frame {
        vec![
            initial_frame.ok_or("Missing initial browser frame")??,
            clicked_frame.ok_or("Browser did not paint after the native click")??,
        ]
    } else if input.capture_frame {
        vec![capture_linux_frame(&window, &webview)?]
    } else {
        Vec::new()
    };
    let mut output: Box<dyn Write> = if let Some(path) = report_file {
        Box::new(
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(path)?,
        )
    } else {
        Box::new(io::stdout().lock())
    };
    serde_json::to_writer(&mut output, &report)?;
    output.write_all(b"\n")?;
    #[cfg(target_os = "linux")]
    for frame in frames {
        output.write_all(&frame)?;
    }
    Ok(ExitCode::SUCCESS)
}

#[cfg(target_os = "linux")]
fn namespace(name: &str) -> io::Result<String> {
    std::fs::read_link(Path::new("/proc/self/ns").join(name))
        .map(|path| path.to_string_lossy().into_owned())
}

#[cfg(target_os = "linux")]
fn dedicated_app() -> ProbeResult<ExitCode> {
    let (report, packets) = trial(
        Isolation::DedicatedLinux,
        Receivers::new()?,
        false,
        true,
        false,
    )?;
    println!(
        "Dedicated MCP resource: {}; observed native TCP/UDP and browser HTTP/UDP: {packets:?}",
        serde_json::to_string(&report)?
    );
    if !report.app_checks_passed
        || !report.page_started
        || !report.page_finished
        || report.native_tcp_connected
        || report.private_file_read
        || report.private_file_write
        || report.private_env_present
        || report.network_namespace == namespace("net")?
        || report.mount_namespace == namespace("mnt")?
        || report.pid_namespace == namespace("pid")?
        || packets != [0; 4]
    {
        return Err("Dedicated Linux MCP resource fixture rejected".into());
    }
    Ok(ExitCode::SUCCESS)
}

fn parent(
    isolation: Isolation<'_>,
    signed_control: Option<&Path>,
    require_webrtc: bool,
) -> ProbeResult<ExitCode> {
    let control_receivers = Receivers::new()?;
    let isolated_receivers = Receivers::new()?;
    let signed_receivers = signed_control.map(|_| Receivers::new()).transpose()?;
    #[cfg(target_os = "linux")]
    let capture_frame = is_dedicated_linux(isolation);
    #[cfg(not(target_os = "linux"))]
    let capture_frame = false;
    let enable_webrtc = cfg!(target_os = "linux") && require_webrtc;
    let control_mode = Isolation::Control;
    #[cfg(target_os = "linux")]
    let control_mode = if matches!(isolation, Isolation::DedicatedLinuxWebRtc) {
        Isolation::ControlLinuxWebRtc
    } else {
        control_mode
    };
    let (control, control_packets) = trial(
        control_mode,
        control_receivers,
        capture_frame,
        false,
        enable_webrtc,
    )?;
    println!("Unix browser control: {}; observed native TCP/UDP and browser HTTP/UDP: {control_packets:?}", serde_json::to_string(&control)?);
    if !control.native_tcp_connected
        || !control.native_udp_sent
        || !control.script_started
        || !control.script_completed
        || !control.response_received
        || !control.private_file_read
        || !control.private_file_write
        || !control.private_env_present
        || control_packets[..3].contains(&0)
    {
        return Err(
            "Unrestricted Unix fixture did not exercise its native and browser observers".into(),
        );
    }
    let signed_positive = if let Some((worker, receivers)) = signed_control.zip(signed_receivers) {
        match trial(
            Isolation::SignedWorker(worker),
            receivers,
            false,
            false,
            false,
        ) {
            Ok((report, packets)) => {
                println!("Signed Unix network-enabled control: {}; observed native TCP/UDP and browser HTTP/UDP: {packets:?}", serde_json::to_string(&report)?);
                report.native_tcp_connected
                    && report.native_udp_sent
                    && report.script_started
                    && report.script_completed
                    && report.response_received
                    && !report.private_file_read
                    && !report.private_file_write
                    && !report.private_env_present
                    && report.webrtc_state == Some(WebRtcState::Offered)
                    && !packets.contains(&0)
            }
            Err(error) => {
                eprintln!("Signed Unix network-enabled control failed: {error}");
                false
            }
        }
    } else {
        true
    };
    let (restricted, restricted_packets) = trial(
        isolation,
        isolated_receivers,
        capture_frame,
        false,
        enable_webrtc,
    )?;
    println!("Unix browser isolated ({isolation:?}): {}; observed native TCP/UDP and browser HTTP/UDP: {restricted_packets:?}", serde_json::to_string(&restricted)?);
    #[cfg(target_os = "linux")]
    if matches!(isolation, Isolation::DedicatedLinuxWebRtc)
        && (!control.custom_webrtc_engine || !restricted.custom_webrtc_engine)
    {
        return Err("Both groups must load the fixture's WebRTC-enabled WebKitGTK".into());
    }
    if restricted.native_tcp_connected
        || !restricted.script_started
        || !restricted.script_completed
        || restricted.response_received
        || restricted_packets != [0; 4]
        || matches!(isolation, Isolation::SignedWorker(_))
            && (restricted.private_file_read
                || restricted.private_file_write
                || restricted.private_env_present)
    {
        return Err(
            "Unix OS isolation did not block the observed browser and native destinations".into(),
        );
    }
    if !signed_positive {
        return Err(
            "Network-enabled signed browser control did not exercise all destinations".into(),
        );
    }
    let control_exercised = signed_control.is_some()
        || (control.webrtc_state == Some(WebRtcState::Offered) && control_packets[3] > 0);
    let webrtc_exercised =
        control_exercised && restricted.webrtc_state == Some(WebRtcState::Offered);
    if !webrtc_exercised {
        if require_webrtc {
            return Err("Browser WebRTC isolation was not exercised by both groups".into());
        }
        println!("Browser WebRTC isolation was not exercised by both groups");
    }
    #[cfg(target_os = "linux")]
    if restricted.network_namespace == control.network_namespace {
        return Err("Linux isolation did not create an independent network namespace".into());
    }
    #[cfg(target_os = "linux")]
    if is_dedicated_linux(isolation)
        && (restricted.mount_namespace == control.mount_namespace
            || restricted.pid_namespace == control.pid_namespace
            || restricted.private_file_read
            || restricted.private_file_write
            || restricted.private_env_present)
    {
        return Err("Dedicated Linux browser accessed host data or shared host namespaces".into());
    }
    if capture_frame {
        println!("Private browser delivered {FRAME_WIDTH}x{FRAME_HEIGHT} RGB frames before and after a native X11 click");
    }
    Ok(ExitCode::SUCCESS)
}

pub(super) fn run(args: &[OsString]) -> Option<ProbeResult<ExitCode>> {
    match args {
        #[cfg(target_os = "linux")]
        [mode] if mode == "--linux-dedicated-app" => Some(dedicated_app()),
        #[cfg(target_os = "linux")]
        [mode] if mode == "--linux-dedicated-browser" => {
            Some(parent(Isolation::DedicatedLinux, None, false))
        }
        #[cfg(target_os = "linux")]
        [mode, strict] if mode == "--linux-dedicated-browser" && strict == "--require-webrtc" => {
            Some(parent(Isolation::DedicatedLinux, None, true))
        }
        #[cfg(target_os = "linux")]
        [mode] if mode == "--linux-custom-webrtc" => {
            Some(parent(Isolation::DedicatedLinuxWebRtc, None, true))
        }
        [mode] if mode == "--unix-browser-isolation" => {
            Some(parent(Isolation::Platform, None, false))
        }
        [mode, worker, control] if mode == "--macos-app-sandbox" && cfg!(target_os = "macos") => {
            Some(parent(
                Isolation::SignedWorker(Path::new(worker)),
                Some(Path::new(control)),
                true,
            ))
        }
        #[cfg(target_os = "linux")]
        [mode, worker_mode, path]
            if mode == "--linux-display-worker" && worker_mode == "--unix-browser-worker" =>
        {
            Some(worker(Path::new(path), Some(Path::new(PRIVATE_REPORT))))
        }
        [mode, path] if mode == "--unix-browser-worker" => Some(worker(Path::new(path), None)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn output() -> Vec<u8> {
        let report = Report {
            native_tcp_connected: false,
            native_udp_sent: false,
            script_started: true,
            script_completed: true,
            page_started: true,
            page_finished: true,
            response_received: false,
            webrtc_state: None,
            private_file_read: false,
            private_file_write: false,
            private_env_present: false,
            app_checks_passed: false,
            webview: String::from("fixture"),
            #[cfg(target_os = "linux")]
            custom_webrtc_engine: false,
            #[cfg(target_os = "linux")]
            network_namespace: String::from("net"),
            #[cfg(target_os = "linux")]
            mount_namespace: String::from("mnt"),
            #[cfg(target_os = "linux")]
            pid_namespace: String::from("pid"),
        };
        let mut header = serde_json::to_vec(&report).unwrap();
        header.push(b'\n');
        header
    }

    #[test]
    fn rejects_truncated_invalid_or_trailing_browser_worker_frames() {
        let header = output();
        assert!(read_worker_output(Cursor::new(&header), false, false).is_ok());
        assert!(read_worker_output(Cursor::new(&header), true, false).is_err());
        let mut pixels = vec![0; FRAME_BYTES];
        let blank = [header.as_slice(), pixels.as_slice()].concat();
        assert!(read_worker_output(Cursor::new(blank), true, false).is_err());
        for (column, row, rgb) in FRAME_QUADRANTS {
            let offset = (row * FRAME_WIDTH + column) * RGB_BYTES;
            pixels[offset..offset + RGB_BYTES].copy_from_slice(&rgb);
        }
        let mut payload = [header.as_slice(), pixels.as_slice()].concat();
        assert!(read_worker_output(Cursor::new(&payload), true, false).is_ok());
        assert!(read_worker_output(Cursor::new(&payload), true, true).is_err());
        let (column, row, _) = FRAME_QUADRANTS[0];
        let offset = (row * FRAME_WIDTH + column) * RGB_BYTES;
        pixels[offset..offset + RGB_BYTES].copy_from_slice(&CLICKED_RGB);
        payload.extend_from_slice(&pixels);
        assert!(read_worker_output(Cursor::new(&payload), true, true).is_ok());
        assert!(read_worker_output(Cursor::new(&payload), false, false).is_err());
        payload.push(0);
        assert!(read_worker_output(Cursor::new(&payload), true, true).is_err());
        let mut unbounded_header = vec![b' '; LIMIT as usize];
        unbounded_header.extend(header);
        assert!(read_worker_output(Cursor::new(&unbounded_header), false, false).is_err());
    }

    #[test]
    fn distinguishes_unavailable_and_failed_webrtc_from_a_successful_offer() {
        assert!(matches!(
            browser_title_event("fixture-online-unavailable"),
            Some(BrowserEvent::Completed(true, WebRtcState::Unavailable))
        ));
        assert!(matches!(
            browser_title_event("fixture-online-offer-failed"),
            Some(BrowserEvent::Completed(true, WebRtcState::OfferFailed))
        ));
        assert!(matches!(
            browser_title_event("fixture-offline-offered"),
            Some(BrowserEvent::Completed(false, WebRtcState::Offered))
        ));
        assert!(browser_title_event("fixture-online-unexpected").is_none());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn local_app_scheme_rejects_nonexact_resources_and_applies_sandbox_header() {
        use wry::http::{header, Request, StatusCode};

        let request = |method, url| {
            Request::builder()
                .method(method)
                .uri(url)
                .body(Vec::new())
                .unwrap()
        };
        let response =
            app_process_response(request("GET", APP_PROCESS_RESOURCE_URL), b"wrapper", b"app");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_SECURITY_POLICY],
            super::super::APP_CSP
        );
        assert_eq!(response.body().as_ref(), b"app");
        for (method, url) in [
            ("POST", APP_PROCESS_RESOURCE_URL),
            ("GET", "pragent-fixture://local/app?other"),
            ("GET", "pragent-fixture://other/app"),
            ("GET", "pragent-fixture://local/unknown"),
        ] {
            let response = app_process_response(request(method, url), b"wrapper", b"app");
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
            assert!(response.body().is_empty());
        }
    }
}
