pub(super) mod typescript;

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use url::Url;

use super::{Language, Mode, NavigationResult, Source};
use crate::config::{paths::PiPaths, project_trust::ProjectTrust};
use crate::tools::bash::sanitize_child_env;

const MAX_HEADER: usize = 4096;
const MAX_MESSAGE: usize = 2 * 1024 * 1024;
const MAX_MESSAGES: usize = 2048;
fn rust_settings(diagnostics: bool) -> Value {
    json!({
        "cargo": {
            "buildScripts": {"enable":false},
            "extraArgs":["--offline"],
            // 离线查询仍可能改写 Cargo.lock；元数据查询不得生成或更新锁文件。
            "metadataExtraArgs":["--locked"],
            "extraEnv":{"CARGO_NET_OFFLINE":"true"}
        },
        "procMacro":{"enable":false},
        "checkOnSave":false,
        "cachePriming":{"enable":false},
        "diagnostics":{"enable":diagnostics},
        "numThreads":4
    })
}

const QUERY_TIMEOUT: Duration = Duration::from_secs(20);
const IDLE_TIMEOUT: Duration = Duration::from_secs(45);
const TRUST_INTERVAL: Duration = Duration::from_millis(400);

static SERVER_SLOT: Mutex<Option<Server>> = Mutex::const_new(None);
static STOP: LazyLock<CancellationToken> = LazyLock::new(CancellationToken::new);

#[cfg(unix)]
struct ProcessGroup(u32);

#[cfg(unix)]
impl Drop for ProcessGroup {
    fn drop(&mut self) {
        unsafe { libc::kill(-(self.0 as libc::pid_t), libc::SIGKILL) };
    }
}

struct Connection {
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    messages: usize,
    ready: bool,
    settings: Value,
    language: Language,
    next_id: u64,
}

#[derive(PartialEq, Eq)]
struct Binding {
    program: PathBuf,
    agent_dir: PathBuf,
    cwd: PathBuf,
    trust: ProjectTrust,
    language: Language,
    diagnostics: bool,
}

#[derive(Clone, Copy)]
pub(super) enum Operation<'a> {
    Query(Mode),
    Rename(&'a str),
}

struct Server {
    #[cfg(unix)]
    _group: ProcessGroup,
    #[cfg(windows)]
    _job: crate::tools::bash::win_job::Job,
    child: Child,
    connection: Connection,
    binding: Binding,
    watch: Option<RecommendedWatcher>,
    changed: Arc<AtomicBool>,
    idle_until: Instant,
}

fn watch_changes(path: &Path, changed: Arc<AtomicBool>) -> Option<RecommendedWatcher> {
    let root = crate::workspace::format_display_path(path);
    let mut watcher = RecommendedWatcher::new(
        move |event: notify::Result<notify::Event>| {
            let irrelevant = |event: notify::Event| {
                !event.need_rescan()
                    && (event.kind.is_access()
                        || (!event.paths.is_empty()
                            && event.paths.iter().all(|path| {
                                Path::new(&crate::workspace::format_display_path(path))
                                    .strip_prefix(&root)
                                    .is_ok_and(|relative| {
                                        relative.components().any(|part| {
                                            matches!(
                                                part.as_os_str().to_str(),
                                                Some(".git" | "target" | "__pycache__")
                                            )
                                        })
                                    })
                            })))
            };
            if !event.is_ok_and(irrelevant) {
                changed.store(true, Ordering::Release);
            }
        },
        notify::Config::default().with_follow_symlinks(false),
    )
    .ok()?;
    watcher.watch(path, RecursiveMode::Recursive).ok()?;
    Some(watcher)
}

async fn read_frame(reader: &mut (impl tokio::io::AsyncBufRead + Unpin)) -> std::io::Result<Value> {
    use std::io::{Error, ErrorKind};
    let invalid = || Error::new(ErrorKind::InvalidData, "Invalid language server frame");
    let mut header = Vec::new();
    let mut remaining = MAX_HEADER;
    let mut content_length = None;
    loop {
        header.clear();
        let count = (&mut *reader)
            .take(remaining as u64)
            .read_until(b'\n', &mut header)
            .await?;
        if count == 0 || !header.ends_with(b"\r\n") {
            return Err(invalid());
        }
        remaining -= count;
        if header == b"\r\n" {
            break;
        }
        let line = std::str::from_utf8(&header[..count - 2]).map_err(|_| invalid())?;
        let (key, value) = line.split_once(':').ok_or_else(invalid)?;
        if key.eq_ignore_ascii_case("Content-Length") {
            let length = value
                .trim()
                .parse::<usize>()
                .ok()
                .filter(|length| *length > 0 && *length <= MAX_MESSAGE)
                .ok_or_else(invalid)?;
            if content_length.replace(length).is_some() {
                return Err(invalid());
            }
        }
    }
    let mut body = vec![0; content_length.ok_or_else(invalid)?];
    reader.read_exact(&mut body).await?;
    serde_json::from_slice(&body).map_err(|_| invalid())
}

impl Connection {
    async fn send(&mut self, value: Value) -> Result<(), NavigationResult> {
        let body = serde_json::to_vec(&value).map_err(|_| NavigationResult::Unavailable)?;
        let frame = format!("Content-Length: {}\r\n\r\n", body.len());
        self.input
            .write_all(frame.as_bytes())
            .await
            .map_err(|_| NavigationResult::Unavailable)?;
        self.input
            .write_all(&body)
            .await
            .map_err(|_| NavigationResult::Unavailable)?;
        self.input
            .flush()
            .await
            .map_err(|_| NavigationResult::Unavailable)
    }

    async fn next(&mut self) -> Result<Value, NavigationResult> {
        self.messages += 1;
        if self.messages > MAX_MESSAGES {
            return Err(NavigationResult::Unavailable);
        }
        let message = read_frame(&mut self.output)
            .await
            .map_err(|_| NavigationResult::Unavailable)?;
        if message.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return Err(NavigationResult::Unavailable);
        }
        if let Some(method) = message.get("method").and_then(Value::as_str) {
            if method == "experimental/serverStatus" {
                if message.pointer("/params/health").and_then(Value::as_str) == Some("error") {
                    return Err(NavigationResult::Unavailable);
                }
                self.ready = message
                    .pointer("/params/quiescent")
                    .and_then(Value::as_bool)
                    == Some(true);
            }
            if let Some(id) = message.get("id") {
                let response = match method {
                    "workspace/configuration" => {
                        let results: Vec<_> = message
                            .pointer("/params/items")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                            .take(32)
                            .map(|item| {
                                item.get("section").and_then(Value::as_str).map_or(
                                    self.settings.clone(),
                                    |section| {
                                        let key = section
                                            .strip_prefix(self.language.program())
                                            .filter(|suffix| {
                                                suffix.is_empty() || suffix.starts_with('.')
                                            })
                                            .unwrap_or(section)
                                            .trim_start_matches('.');
                                        if key.is_empty() {
                                            self.settings.clone()
                                        } else {
                                            key.split('.')
                                                .try_fold(&self.settings, |value, part| {
                                                    value.get(part)
                                                })
                                                .cloned()
                                                .unwrap_or(Value::Null)
                                        }
                                    },
                                )
                            })
                            .collect();
                        json!({"jsonrpc":"2.0", "id":id, "result":results})
                    }
                    "window/workDoneProgress/create" => {
                        json!({"jsonrpc":"2.0", "id":id, "result":null})
                    }
                    _ => {
                        json!({"jsonrpc":"2.0", "id":id, "error":{"code":-32601,"message":"Unsupported client method"}})
                    }
                };
                self.send(response).await?;
            }
            return Ok(Value::Null);
        }
        Ok(message)
    }

    async fn reply(&mut self, id: u64) -> Result<Value, NavigationResult> {
        loop {
            let message = self.next().await?;
            if message.get("id").and_then(Value::as_u64) == Some(id) {
                if message.get("error").is_some() {
                    return Err(NavigationResult::Unavailable);
                }
                return message
                    .get("result")
                    .cloned()
                    .ok_or(NavigationResult::Unavailable);
            }
        }
    }
}

fn file_uri(path: &Path) -> Result<Url, NavigationResult> {
    Url::from_file_path(Path::new(&crate::workspace::format_display_path(path)))
        .map_err(|_| NavigationResult::Unavailable)
}

impl Server {
    async fn start(binding: Binding) -> Result<Self, NavigationResult> {
        let project = binding
            .trust
            .trusted_root()
            .ok_or(NavigationResult::Untrusted)?;
        let root_uri = file_uri(project)?;
        let language = binding.language;
        let settings = match language {
            Language::Rust => rust_settings(binding.diagnostics),
            _ => json!({}),
        };
        let changed = Arc::new(AtomicBool::new(false));
        let watch = watch_changes(project, Arc::clone(&changed));
        let mut command = if language == Language::TypeScript {
            typescript::command(project, &binding.program)?
        } else {
            Command::new(&binding.program)
        };
        sanitize_child_env(&mut command);
        command
            .current_dir(project)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        match language {
            Language::Rust => {
                command.env("CARGO_NET_OFFLINE", "true");
            }
            Language::Go => {
                command.envs([
                    ("GOPROXY", "off"),
                    ("GOSUMDB", "off"),
                    ("GOTOOLCHAIN", "local"),
                    ("GOTELEMETRY", "off"),
                ]);
            }
            Language::Python => {
                command.arg("--stdio");
            }
            Language::TypeScript => {}
        }
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        #[cfg(unix)]
        command.process_group(0);
        #[cfg(windows)]
        let job = crate::tools::bash::win_job::Job::new().ok_or(NavigationResult::Unavailable)?;
        let mut child = command.spawn().map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                NavigationResult::MissingServer
            } else {
                NavigationResult::Unavailable
            }
        })?;
        let pid = child.id().ok_or(NavigationResult::Unavailable)?;
        #[cfg(windows)]
        if !job.assign(pid) {
            return Err(NavigationResult::Unavailable);
        }
        #[cfg(unix)]
        let group = ProcessGroup(pid);
        let mut connection = Connection {
            input: child.stdin.take().ok_or(NavigationResult::Unavailable)?,
            output: BufReader::new(child.stdout.take().ok_or(NavigationResult::Unavailable)?),
            messages: 0,
            ready: language != Language::Rust,
            settings,
            language,
            next_id: 2,
        };
        if language != Language::TypeScript {
            let mut capabilities = json!({"definition":{"linkSupport":true}});
            if language == Language::Rust {
                capabilities["hover"] = json!({"contentFormat":["plaintext"]});
                capabilities["documentSymbol"] = json!({"hierarchicalDocumentSymbolSupport":true});
                if binding.diagnostics {
                    capabilities["diagnostic"] = json!({});
                }
            }
            connection.send(json!({"jsonrpc":"2.0", "id":1, "method":"initialize", "params":{
            "processId":std::process::id(), "rootUri":root_uri.as_str(),
            "workspaceFolders":[{"uri":root_uri.as_str(),"name":project.file_name().and_then(|name| name.to_str()).unwrap_or("workspace")}],
            "capabilities":{
                "experimental":{"serverStatusNotification":language == Language::Rust}, "general":{"positionEncodings":["utf-16"]},
                "workspace":{"configuration":true}, "window":{"workDoneProgress":true},
                "textDocument":capabilities
            }, "initializationOptions":connection.settings
        }})).await?;
            let initialized = connection.reply(1).await?;
            if initialized
                .pointer("/capabilities/positionEncoding")
                .and_then(Value::as_str)
                .is_some_and(|encoding| encoding != "utf-16")
            {
                return Err(NavigationResult::Unavailable);
            }
            connection
                .send(json!({"jsonrpc":"2.0", "method":"initialized", "params":{}}))
                .await?;
        }
        Ok(Self {
            #[cfg(unix)]
            _group: group,
            #[cfg(windows)]
            _job: job,
            child,
            connection,
            binding,
            watch,
            changed,
            idle_until: Instant::now() + IDLE_TIMEOUT,
        })
    }

    async fn request(
        &mut self,
        source: &Source,
        operation: Operation<'_>,
    ) -> Result<Value, NavigationResult> {
        let connection = &mut self.connection;
        connection.messages = 0;
        if source.language == Language::TypeScript {
            return connection.typescript_request(source, operation).await;
        }
        let file_url = file_uri(&source.file)?;
        connection
            .send(
                json!({"jsonrpc":"2.0", "method":"textDocument/didOpen", "params":{"textDocument":{
                    "uri":file_url.as_str(), "languageId":source.language.id(), "version":1, "text":source.text
                }}}),
            )
            .await?;
        while !connection.ready {
            connection.next().await?;
        }
        let (method, params) = match operation {
            Operation::Query(mode) => {
                let method = match mode {
                    Mode::Definition => "textDocument/definition",
                    Mode::References => "textDocument/references",
                    Mode::TypeDefinition => "textDocument/typeDefinition",
                    Mode::Hover => "textDocument/hover",
                    Mode::Symbols => "textDocument/documentSymbol",
                    Mode::Diagnostics => "textDocument/diagnostic",
                    Mode::Text => unreachable!(),
                };
                let mut params = json!({"textDocument":{"uri":file_url.as_str()}});
                if !matches!(mode, Mode::Symbols | Mode::Diagnostics) {
                    params["position"] =
                        json!({"line":source.position.line,"character":source.position.character});
                }
                if mode == Mode::References {
                    params["context"] = json!({"includeDeclaration":false});
                }
                (method, params)
            }
            Operation::Rename(new_name) => (
                "textDocument/rename",
                json!({
                    "textDocument":{"uri":file_url.as_str()},
                    "position":{"line":source.position.line,"character":source.position.character},
                    "newName":new_name
                }),
            ),
        };
        let id = connection.next_id;
        connection.next_id += 1;
        connection
            .send(json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params}))
            .await?;
        let result = connection.reply(id).await?;
        connection.send(json!({"jsonrpc":"2.0", "method":"textDocument/didClose", "params":{"textDocument":{"uri":file_url.as_str()}}})).await?;
        Ok(result)
    }

    fn reusable(&mut self) -> bool {
        self.watch.is_some()
            && Instant::now() < self.idle_until
            && !self.changed.load(Ordering::Acquire)
            && self.child.try_wait().is_ok_and(|status| status.is_none())
    }
}

#[cfg(test)]
pub(super) async fn cached_process(cwd: &Path) -> Option<u32> {
    SERVER_SLOT
        .lock()
        .await
        .as_ref()
        .filter(|server| server.binding.cwd == cwd)?
        .child
        .id()
}

async fn evict_when_invalid(marker: Arc<AtomicBool>, paths: PiPaths) {
    loop {
        tokio::time::sleep(TRUST_INTERVAL).await;
        let mut slot = SERVER_SLOT.lock().await;
        let Some(server) = slot
            .as_mut()
            .filter(|server| Arc::ptr_eq(&server.changed, &marker))
        else {
            return;
        };
        if !server.reusable()
            || !server
                .binding
                .trust
                .still_trusted(&paths, &server.binding.cwd)
        {
            *slot = None;
            return;
        }
    }
}

async fn execute(
    program: &Path,
    paths: &PiPaths,
    cwd: &Path,
    trust: &ProjectTrust,
    source: &Source,
    operation: Operation<'_>,
) -> Result<Value, NavigationResult> {
    let mut slot = SERVER_SLOT.lock().await;
    let diagnostics = match operation {
        Operation::Query(mode) => source.language == Language::Rust && mode == Mode::Diagnostics,
        Operation::Rename(_) => false,
    };
    let binding = Binding {
        program: program.to_path_buf(),
        agent_dir: paths.agent_dir.clone(),
        cwd: source.root.clone(),
        trust: trust.clone(),
        language: source.language,
        diagnostics,
    };
    let mut cached = slot.take().filter(|server| server.binding == binding);
    if !cached.as_mut().is_some_and(Server::reusable) {
        cached = None;
    }
    let existing = cached.is_some();
    let check_trust = async {
        while trust.still_trusted(paths, cwd) {
            tokio::time::sleep(TRUST_INTERVAL).await;
        }
    };
    let transaction = async {
        let mut server = match cached {
            Some(server) => server,
            None => Server::start(binding).await?,
        };
        let result = server.request(source, operation).await?;
        if existing && server.changed.load(Ordering::Acquire) {
            return Err(NavigationResult::Stale);
        }
        Ok((result, server))
    };
    let (result, mut server) = tokio::select! {
        biased;
        _ = STOP.cancelled() => return Err(NavigationResult::Unavailable),
        _ = check_trust => return Err(NavigationResult::Untrusted),
        result = tokio::time::timeout(QUERY_TIMEOUT, transaction) => result.map_err(|_| NavigationResult::TimedOut)??,
    };
    server.idle_until = Instant::now() + IDLE_TIMEOUT;
    if server.reusable() && trust.still_trusted(paths, cwd) {
        if !existing {
            tokio::spawn(evict_when_invalid(
                Arc::clone(&server.changed),
                paths.clone(),
            ));
        }
        *slot = Some(server);
    }
    Ok(result)
}

pub(super) async fn query(
    program: &Path,
    paths: &PiPaths,
    cwd: &Path,
    trust: &ProjectTrust,
    source: &Source,
    mode: Mode,
) -> Result<Value, NavigationResult> {
    execute(program, paths, cwd, trust, source, Operation::Query(mode)).await
}

pub(super) async fn rename(
    program: &Path,
    paths: &PiPaths,
    cwd: &Path,
    trust: &ProjectTrust,
    source: &Source,
    new_name: &str,
) -> Result<Value, NavigationResult> {
    execute(
        program,
        paths,
        cwd,
        trust,
        source,
        Operation::Rename(new_name),
    )
    .await
}

pub(super) async fn shutdown() {
    STOP.cancel();
    SERVER_SLOT.lock().await.take();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enabling_rust_diagnostics_keeps_cargo_offline_and_builds_disabled() {
        for enable in [false, true] {
            let options = rust_settings(enable);
            assert_eq!(options["diagnostics"]["enable"], enable);
            assert_eq!(options["cargo"]["extraArgs"], json!(["--offline"]));
            assert_eq!(options["cargo"]["metadataExtraArgs"], json!(["--locked"]));
            assert_eq!(options["cargo"]["extraEnv"]["CARGO_NET_OFFLINE"], "true");
            assert_eq!(options["checkOnSave"], false);
            assert_eq!(options["procMacro"]["enable"], false);
            assert_eq!(options["cargo"]["buildScripts"]["enable"], false);
        }
    }

    #[tokio::test]
    async fn frame_reads_utf8_body_by_byte_length_and_rejects_invalid_headers() {
        let body = r#"{"jsonrpc":"2.0","id":1,"result":"汉字😀"}"#;
        let frame = format!("Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: {}\r\n\r\n{body}", body.len());
        let result = read_frame(&mut BufReader::new(frame.as_bytes()))
            .await
            .unwrap();
        assert_eq!(result["result"], "汉字😀");
        for frame in [
            b"Content-Length: 9999999\r\n\r\n".as_slice(),
            b"Content-Length: 2\r\nContent-Length: 3\r\n\r\n{}",
            b"Content-Length: 2\n\n{}",
            b"Content-Length: 2\r\n\r\n{",
        ] {
            assert!(read_frame(&mut BufReader::new(frame)).await.is_err());
        }
    }
}
