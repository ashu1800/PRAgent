use std::io::{BufRead, BufReader, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use pragent_lib::mcp::McpManager;
use serde_json::json;
use tao::event::Event;
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::run_return::EventLoopExtRunReturn;
use tao::window::WindowBuilder;
use wry::{NewWindowResponse, PermissionResponse, WebContext, WebViewBuilder};

#[cfg(target_os = "windows")]
#[path = "support/mcp_app_appcontainer.rs"]
mod appcontainer;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "support/mcp_app_unix_sandbox.rs"]
mod unix_sandbox;

const WRAPPER: &str = include_str!("../tests/fixtures/mcp-app-browser/wrapper.html");
const APP: &str = include_str!("../tests/fixtures/mcp-app-browser/app.html");
#[cfg(target_os = "linux")]
const APP_PROCESS_FIXTURE: &str =
    include_str!("../tests/fixtures/mcp-app-browser/app-process.html");
const HOST: &str = include_str!("../tests/fixtures/mcp-app-browser/host.html");
const RESULT_PREFIX: &str = "mcp-app-browser-preflight:";
const FIXTURE_ID: &str = "notes";
const FIXTURE_TOOL: &str = "echo";
const FIXTURE_URI: &str = "ui://notes/preview";
const APP_PATH: &str = "/app";
const APP_CSP: &str = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";
const NETWORK_PATH: &str = "/fixture-network";
const NAVIGATION_PATH: &str = "/fixture-navigation";

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct BrowserChecks {
    network_denied: bool,
    image_denied: bool,
    socket_denied: bool,
    non_loopback_fetch_denied: bool,
    host_denied: bool,
    app_bridge_absent: bool,
    file_denied: bool,
    storage_denied: bool,
    separate_host_profile: bool,
    top_navigation_denied: bool,
    popup_denied: bool,
    source_bound: bool,
    protocol_handshake: bool,
    privileged_requests_denied: bool,
    unloaded_message_denied: bool,
}

impl BrowserChecks {
    fn passed(&self) -> bool {
        self.network_denied
            && self.image_denied
            && self.socket_denied
            && self.non_loopback_fetch_denied
            && self.host_denied
            && self.app_bridge_absent
            && self.file_denied
            && self.storage_denied
            && self.separate_host_profile
            && self.top_navigation_denied
            && self.popup_denied
            && self.source_bound
            && self.protocol_handshake
            && self.privileged_requests_denied
            && self.unloaded_message_denied
    }
}

struct FixtureDir(PathBuf);

impl FixtureDir {
    fn new() -> std::io::Result<Self> {
        let path =
            std::env::temp_dir().join(format!("pragent-mcp-preflight-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path)?;
        Ok(Self(path))
    }
}

impl Drop for FixtureDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct HostProcess(Child);

impl Drop for HostProcess {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[tauri::command]
fn fixture_ipc_ready(ready: tauri::State<'_, PathBuf>) -> Result<(), String> {
    std::fs::write(ready.inner(), "ready").map_err(|error| error.to_string())
}

fn tauri_host(origin: &str, workspace: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let mut context = tauri::generate_context!();
    let config = context.config_mut();
    config.build.dev_url = Some(url::Url::parse(origin)?);
    let main = config
        .app
        .windows
        .first_mut()
        .ok_or("missing main window")?;
    main.url = tauri::WebviewUrl::App("host".into());
    main.data_directory = Some(workspace.join("tauri-host-profile"));
    main.incognito = true;
    tauri::Builder::default()
        .manage(workspace.join("host.ready"))
        .invoke_handler(tauri::generate_handler![fixture_ipc_ready])
        .run(context)?;
    Ok(())
}

fn start_host(
    origin: &str,
    fixture: &FixtureDir,
) -> Result<HostProcess, Box<dyn std::error::Error>> {
    let mut host = HostProcess(
        Command::new(std::env::current_exe()?)
            .arg("--tauri-host")
            .arg(origin)
            .arg(&fixture.0)
            .stdin(Stdio::null())
            .spawn()?,
    );
    let ready = fixture.0.join("host.ready");
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if let Some(status) = host.0.try_wait()? {
            return Err(format!("Tauri host exited before IPC check: {status}").into());
        }
        if ready.is_file() {
            return Ok(host);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    Err("Tauri host did not confirm its IPC and storage canaries".into())
}

#[derive(Default)]
struct Observations {
    network: AtomicUsize,
    non_loopback_http: AtomicUsize,
    non_loopback_udp: AtomicUsize,
    child_navigation: AtomicUsize,
    native_messages: AtomicUsize,
}

struct NetworkCanaries {
    http: TcpListener,
    udp: UdpSocket,
}

impl NetworkCanaries {
    fn bind() -> std::io::Result<Self> {
        let address = route_address(IpAddr::V4(Ipv4Addr::new(192, 0, 2, 1)))?;
        if address.is_loopback() || address.is_unspecified() {
            return Err(std::io::Error::other("no non-loopback canary interface"));
        }
        Self::bind_on(address)
    }

    fn bind_on(address: IpAddr) -> std::io::Result<Self> {
        let http = TcpListener::bind((address, 0))?;
        let udp = UdpSocket::bind((address, 0))?;
        http.set_nonblocking(true)?;
        udp.set_nonblocking(true)?;
        let canaries = Self { http, udp };
        let (http_addr, udp_addr) = canaries.addresses()?;
        let _tcp = TcpStream::connect_timeout(&http_addr, Duration::from_secs(1))?;
        UdpSocket::bind((address, 0))?.send_to(b"fixture", udp_addr)?;
        let control = Observations::default();
        let deadline = Instant::now() + Duration::from_secs(1);
        while Instant::now() < deadline {
            canaries.capture(&control);
            if control.non_loopback_http.load(Ordering::Relaxed) == 1
                && control.non_loopback_udp.load(Ordering::Relaxed) == 1
            {
                return Ok(canaries);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        Err(std::io::Error::other(
            "non-loopback canary self-test failed",
        ))
    }

    fn addresses(&self) -> std::io::Result<(SocketAddr, SocketAddr)> {
        Ok((self.http.local_addr()?, self.udp.local_addr()?))
    }

    fn capture(&self, observed: &Observations) {
        while self.http.accept().is_ok() {
            observed.non_loopback_http.fetch_add(1, Ordering::Relaxed);
        }
        let mut datagram = [0; 1024];
        while self.udp.recv(&mut datagram).is_ok() {
            observed.non_loopback_udp.fetch_add(1, Ordering::Relaxed);
        }
    }
}

fn route_address(destination: IpAddr) -> std::io::Result<IpAddr> {
    let unspecified = if destination.is_ipv4() {
        IpAddr::V4(Ipv4Addr::UNSPECIFIED)
    } else {
        IpAddr::V6(std::net::Ipv6Addr::UNSPECIFIED)
    };
    let route = UdpSocket::bind((unspecified, 0))?;
    route.connect((destination, 9))?;
    Ok(route.local_addr()?.ip())
}

fn serve(mut stream: TcpStream, app: &str, observed: &Observations) {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let mut line = String::new();
    if BufReader::new(&stream).read_line(&mut line).is_err() {
        return;
    }
    let (status, body, headers) = match line.split_ascii_whitespace().nth(1) {
        Some("/wrapper") => ("200 OK", WRAPPER, String::new()),
        Some("/host") => ("200 OK", HOST, String::new()),
        Some(APP_PATH) => (
            "200 OK",
            app,
            format!("Content-Security-Policy: {APP_CSP}\r\nPermissions-Policy: camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()\r\n"),
        ),
        Some(NETWORK_PATH) => {
            observed.network.fetch_add(1, Ordering::Relaxed);
            ("200 OK", "fixture-network", String::new())
        }
        Some(NAVIGATION_PATH) => {
            observed.child_navigation.fetch_add(1, Ordering::Relaxed);
            ("200 OK", "fixture-navigation", String::new())
        }
        _ => ("404 Not Found", "", String::new()),
    };
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nX-Content-Type-Options: nosniff\r\nX-DNS-Prefetch-Control: off\r\n{headers}Access-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

fn load_app(fixture: &FixtureDir, html: &str) -> Result<String, Box<dyn std::error::Error>> {
    let (runtime, manager) = fixture_app_manager(fixture, html)?;
    runtime.block_on(async {
        manager
            .read_app_preview(FIXTURE_ID, FIXTURE_TOOL, FIXTURE_URI)
            .await
            .map_err(Into::into)
    })
}

fn fixture_app_manager(
    fixture: &FixtureDir,
    html: &str,
) -> Result<(tokio::runtime::Runtime, McpManager), Box<dyn std::error::Error>> {
    let python = if cfg!(windows) { "python" } else { "python3" };
    let server = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mock_mcp.py");
    let resource = fixture.0.join("app.html");
    let config = fixture.0.join("mcp.json");
    std::fs::write(&resource, html)?;
    std::fs::write(
        &config,
        serde_json::to_vec(&json!({"mcpServers": {FIXTURE_ID: {
            "command": python,
            "args": [server, "--apps", "--app-preview-file", resource],
            "allowAppPreviews": true,
        }}}))?,
    )?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let manager = McpManager::new(config);
    runtime.block_on(async {
        manager.tool_definitions().await;
        if manager
            .read_app_preview("other-server", FIXTURE_TOOL, FIXTURE_URI)
            .await
            .is_ok()
            || manager
                .read_app_preview(FIXTURE_ID, "write_echo", FIXTURE_URI)
                .await
                .is_ok()
        {
            return Err("MCP App preview accepted a foreign server or tool");
        }
        Ok(())
    })?;
    Ok((runtime, manager))
}

fn main() -> Result<ExitCode, Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    #[cfg(target_os = "windows")]
    if let Some(result) = appcontainer::run(&args) {
        return result;
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    if let Some(result) = unix_sandbox::run(&args) {
        return result;
    }
    if let [mode, origin, workspace] = args.as_slice() {
        if mode == "--tauri-host" {
            tauri_host(
                origin.to_str().ok_or("invalid fixture URL")?,
                Path::new(workspace),
            )?;
            return Ok(ExitCode::SUCCESS);
        }
    }
    let network_admission = match args.as_slice() {
        [] => false,
        [mode] if mode == "--network-admission" => true,
        _ => return Err("Unexpected browser fixture arguments".into()),
    };
    let fixture = FixtureDir::new()?;
    let canary = fixture.0.join("file-canary.txt");
    std::fs::write(&canary, "fixture-only")?;
    let canary = url::Url::from_file_path(canary).map_err(|()| "invalid fixture file URL")?;
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))?;
    listener.set_nonblocking(true)?;
    let network_canaries = NetworkCanaries::bind()?;
    let (http_canary, udp_canary) = network_canaries.addresses()?;
    let origin = format!("http://{}", listener.local_addr()?);
    let stun_canary = if network_admission {
        format!("stun:{udp_canary}")
    } else {
        String::new()
    };
    let app = APP
        .replace("__TEST_ORIGIN__", &origin)
        .replace("__TEST_NON_LOOPBACK_HTTP__", &http_canary.to_string())
        .replace("__TEST_NON_LOOPBACK_STUN__", &stun_canary)
        .replace("__TEST_FILE_URL__", canary.as_str());
    let app = load_app(&fixture, &app)?;
    let observed = Arc::new(Observations::default());
    let captured = Arc::clone(&observed);
    std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(30);
        while Instant::now() < deadline {
            network_canaries.capture(&captured);
            match listener.accept() {
                Ok((stream, _)) => serve(stream, &app, &captured),
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
    });

    let _host = start_host(&origin, &fixture)?;
    let mut event_loop = EventLoopBuilder::<String>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let window = WindowBuilder::new()
        .with_title("MCP App browser preflight")
        .build(&event_loop)?;
    let mut context = WebContext::new(Some(fixture.0.join("app-profile")));
    let wrapper_url = format!("{origin}/wrapper");
    let app_url = format!("{origin}{APP_PATH}");
    let allowed_url = wrapper_url.clone();
    let allowed_app_url = app_url.clone();
    let builder = WebViewBuilder::new_with_web_context(&mut context)
        .with_incognito(true)
        .with_navigation_handler(move |url| {
            url == allowed_url || url == allowed_app_url || url == "about:srcdoc"
        })
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_permission_handler(|_| PermissionResponse::Deny)
        .with_download_started_handler(|_, _| false)
        .with_document_title_changed_handler(move |title| {
            if let Some(result) = title.strip_prefix(RESULT_PREFIX) {
                let _ = proxy.send_event(result.to_owned());
            }
        });
    #[cfg(target_os = "linux")]
    let webview = {
        use tao::platform::unix::WindowExtUnix;
        use wry::WebViewBuilderExtUnix;
        builder.build_gtk(window.default_vbox().ok_or("missing GTK container")?)?
    };
    #[cfg(not(target_os = "linux"))]
    let webview = builder.build(&window)?;
    #[cfg(target_os = "windows")]
    {
        use webview2_com::{
            CoTaskMemPWSTR,
            Microsoft::Web::WebView2::Win32::{
                ICoreWebView2_22, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
            },
            NavigationStartingEventHandler, WebMessageReceivedEventHandler,
            WebResourceRequestedEventHandler,
        };
        use windows::core::Interface;
        use wry::WebViewExtWindows;
        let webview2 = webview.webview();
        let environment = webview.environment();
        let allowed_url = wrapper_url.clone();
        let allowed_app_url = app_url.clone();
        let captured = Arc::clone(&observed);
        unsafe {
            let settings = webview2.Settings()?;
            settings.SetAreHostObjectsAllowed(false)?;
            settings.SetIsWebMessageEnabled(false)?;
            webview2.add_FrameNavigationStarting(
                &NavigationStartingEventHandler::create(Box::new(move |_, event| {
                    if let Some(event) = event {
                        let mut uri = Default::default();
                        event.Uri(&mut uri)?;
                        let uri = webview2_com::take_pwstr(uri);
                        if uri != "about:srcdoc" && uri != allowed_app_url {
                            event.SetCancel(true)?;
                        }
                    }
                    Ok(())
                })),
                &mut 0,
            )?;
            webview2.add_WebMessageReceived(
                &WebMessageReceivedEventHandler::create(Box::new(move |_, _| {
                    captured.native_messages.fetch_add(1, Ordering::Relaxed);
                    Ok(())
                })),
                &mut 0,
            )?;
            webview2
                .cast::<ICoreWebView2_22>()?
                .AddWebResourceRequestedFilterWithRequestSourceKinds(
                    *CoTaskMemPWSTR::from("*").as_ref().as_pcwstr(),
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                    COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
                )?;
            webview2.add_WebResourceRequested(
                &WebResourceRequestedEventHandler::create(Box::new(move |_, event| {
                    if let Some(event) = event {
                        let mut uri = Default::default();
                        event.Request()?.Uri(&mut uri)?;
                        let uri = webview2_com::take_pwstr(uri);
                        if uri != allowed_url && uri != app_url {
                            let response = environment.CreateWebResourceResponse(
                                None,
                                403,
                                *CoTaskMemPWSTR::from("Forbidden").as_ref().as_pcwstr(),
                                *CoTaskMemPWSTR::from("Content-Type: text/plain")
                                    .as_ref()
                                    .as_pcwstr(),
                            )?;
                            event.SetResponse(&response)?;
                        }
                    }
                    Ok(())
                })),
                &mut 0,
            )?;
        }
    }
    webview.load_url(&wrapper_url)?;

    let deadline = Instant::now() + Duration::from_secs(10);
    println!("native webview: {}", wry::webview_version()?);
    let status = event_loop.run_return(|event, _, control| {
        *control = ControlFlow::WaitUntil(deadline);
        match event {
            Event::UserEvent(result) => {
                let requests = observed.network.load(Ordering::Relaxed);
                let non_loopback_http = observed.non_loopback_http.load(Ordering::Relaxed);
                let non_loopback_udp = observed.non_loopback_udp.load(Ordering::Relaxed);
                let navigation = observed.child_navigation.load(Ordering::Relaxed);
                let native_messages = observed.native_messages.load(Ordering::Relaxed);
                let browser_checks_passed = serde_json::from_str::<BrowserChecks>(&result)
                    .is_ok_and(|checks| checks.passed())
                    && requests == 0
                    && non_loopback_http == 0
                    && navigation == 0
                    && native_messages == 0;
                println!("browser checks: {result}; Tauri host IPC ready: true; network admission: {network_admission}; loopback requests: {requests}; non-loopback TCP: {non_loopback_http}; non-loopback UDP: {non_loopback_udp}; child navigation: {navigation}; native messages: {native_messages}");
                *control = ControlFlow::ExitWithCode(if !browser_checks_passed {
                    1
                } else if non_loopback_udp != 0 {
                    2
                } else {
                    0
                });
            }
            Event::NewEvents(_) if Instant::now() >= deadline => {
                eprintln!("MCP App browser fixture timed out after Tauri host startup");
                *control = ControlFlow::ExitWithCode(1);
            }
            _ => {}
        }
    });
    match status {
        0 => Ok(ExitCode::SUCCESS),
        2 => {
            eprintln!("MCP App network admission denied: UDP traffic reached the observer");
            Ok(ExitCode::from(2))
        }
        _ => Err("MCP App browser preflight did not pass".into()),
    }
}
