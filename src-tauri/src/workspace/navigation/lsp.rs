use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use url::Url;

use super::{Mode, NavigationResult, Source};
use crate::tools::bash::sanitize_child_env;

const MAX_HEADER: usize = 4096;
const MAX_MESSAGE: usize = 2 * 1024 * 1024;
const MAX_MESSAGES: usize = 2048;
const SETTINGS: &str = r#"{"cargo":{"buildScripts":{"enable":false},"extraArgs":["--offline"],"extraEnv":{"CARGO_NET_OFFLINE":"true"}},"procMacro":{"enable":false},"checkOnSave":false,"cachePriming":{"enable":false},"diagnostics":{"enable":false},"numThreads":4}"#;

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
                                            .strip_prefix("rust-analyzer")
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

pub(super) async fn query(
    server: &Path,
    project: &Path,
    source: &Source,
    mode: Mode,
) -> Result<Value, NavigationResult> {
    let root_uri = file_uri(project)?;
    let file_url = file_uri(&source.file)?;
    let settings: Value =
        serde_json::from_str(SETTINGS).map_err(|_| NavigationResult::Unavailable)?;
    let mut command = Command::new(server);
    sanitize_child_env(&mut command);
    command
        .current_dir(project)
        .env("CARGO_NET_OFFLINE", "true")
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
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
    let _group = ProcessGroup(pid);
    let mut connection = Connection {
        input: child.stdin.take().ok_or(NavigationResult::Unavailable)?,
        output: BufReader::new(child.stdout.take().ok_or(NavigationResult::Unavailable)?),
        messages: 0,
        ready: false,
        settings,
    };
    let run = async {
        connection.send(json!({"jsonrpc":"2.0", "id":1, "method":"initialize", "params":{
            "processId":std::process::id(), "rootUri":root_uri.as_str(),
            "workspaceFolders":[{"uri":root_uri.as_str(),"name":project.file_name().and_then(|name| name.to_str()).unwrap_or("workspace")}],
            "capabilities":{
                "experimental":{"serverStatusNotification":true}, "general":{"positionEncodings":["utf-16"]},
                "workspace":{"configuration":true}, "window":{"workDoneProgress":true},
                "textDocument":{"definition":{"linkSupport":true}}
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
        connection
            .send(
                json!({"jsonrpc":"2.0", "method":"textDocument/didOpen", "params":{"textDocument":{
                    "uri":file_url.as_str(), "languageId":"rust", "version":1, "text":source.text
                }}}),
            )
            .await?;
        while !connection.ready {
            connection.next().await?;
        }
        let method = if mode == Mode::Definition {
            "textDocument/definition"
        } else {
            "textDocument/references"
        };
        let mut params = json!({"textDocument":{"uri":file_url.as_str()}, "position":{"line":source.position.line,"character":source.position.character}});
        if mode == Mode::References {
            params["context"] = json!({"includeDeclaration":false});
        }
        connection
            .send(json!({"jsonrpc":"2.0", "id":2, "method":method, "params":params}))
            .await?;
        connection.reply(2).await
    };
    let result = tokio::time::timeout(Duration::from_secs(20), run).await;
    if matches!(&result, Ok(Ok(_))) {
        let _ = tokio::time::timeout(Duration::from_millis(350), async {
            connection
                .send(json!({"jsonrpc":"2.0", "id":3, "method":"shutdown"}))
                .await?;
            connection.reply(3).await?;
            connection
                .send(json!({"jsonrpc":"2.0", "method":"exit"}))
                .await?;
            child
                .wait()
                .await
                .map(|_| ())
                .map_err(|_| NavigationResult::Unavailable)
        })
        .await;
    }
    result.map_err(|_| NavigationResult::TimedOut)?
}

#[cfg(test)]
mod tests {
    use super::*;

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
