//! CU-0.3/1.2 本地模拟 Responses 服务能力样本。
//! 只连接 127.0.0.1 的合成端点，不访问真实供应商或用户桌面。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use pragent_lib::config::models::{ApiProtocol, ResolvedModel};
use pragent_lib::llm::desktop_probe::{
    DesktopProbe, ProbeFailure, ProbeOutcome, ProbeStatus, ProbeTarget,
};
use pragent_lib::llm::registry::ProviderRegistry;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;

const SCALE: u32 = 12;
const MARGIN: u32 = 3;
const GAP: u32 = 2;
const CELL_W: u32 = 5;
const CELL_H: u32 = 7;
const IMAGE_WIDTH: u32 = (2 * MARGIN + 6 * CELL_W + 5 * GAP) * SCALE;
const IMAGE_HEIGHT: u32 = (2 * MARGIN + CELL_H) * SCALE;
const GLYPHS: [[&str; 7]; 10] = [
    [
        "01110", "10001", "10011", "10101", "11001", "10001", "01110",
    ],
    [
        "00100", "01100", "00100", "00100", "00100", "00100", "01110",
    ],
    [
        "01110", "10001", "00001", "00010", "00100", "01000", "11111",
    ],
    [
        "11110", "00001", "00001", "01110", "00001", "00001", "11110",
    ],
    [
        "00010", "00110", "01010", "10010", "11111", "00010", "00010",
    ],
    [
        "11111", "10000", "11110", "00001", "00001", "10001", "01110",
    ],
    [
        "00110", "01000", "10000", "11110", "10001", "10001", "01110",
    ],
    [
        "11111", "00001", "00010", "00100", "01000", "01000", "01000",
    ],
    [
        "01110", "10001", "10001", "01110", "10001", "10001", "01110",
    ],
    [
        "01110", "10001", "10001", "01111", "00001", "00010", "01100",
    ],
];

#[derive(Clone, Copy)]
enum Scenario {
    Complete,
    WrongCode,
    MissingToolCall,
    WrongToolName,
    InvalidArgs,
    IncompleteLength,
    TruncatedStream,
    NonSse,
    Unauthorized,
    Forbidden,
    RequestRejected,
    RateLimited,
    ServerError,
    RejectFollowup,
    WrongFollowupTool,
    WrongReceipt,
    MissingToolCallEnd,
    ResponseFailed,
    OutOfOrderTool,
}

#[derive(Clone, Debug)]
struct MockRequest {
    headers: HashMap<String, String>,
    body: Value,
}

#[derive(Clone)]
enum MockReply {
    Events(Vec<Value>),
    Status {
        code: u16,
        body: &'static str,
        retry_after: Option<&'static str>,
    },
    Html,
}

impl MockReply {
    fn events(events: Vec<Value>) -> Self {
        Self::Events(events)
    }

    fn error(code: u16, body: &'static str) -> Self {
        Self::Status {
            code,
            body,
            retry_after: None,
        }
    }

    fn into_http(self) -> Vec<u8> {
        match self {
            Self::Events(events) => {
                let mut body = String::new();
                for event in events {
                    body.push_str("data: ");
                    body.push_str(&event.to_string());
                    body.push_str("\n\n");
                }
                http_response(200, "text/event-stream", &body, None)
            }
            Self::Status {
                code,
                body,
                retry_after,
            } => http_response(code, "application/json", body, retry_after),
            Self::Html => http_response(200, "text/html", "<html><body>proxy</body></html>", None),
        }
    }
}

fn http_response(code: u16, content_type: &str, body: &str, retry_after: Option<&str>) -> Vec<u8> {
    let reason = match code {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        429 => "Too Many Requests",
        503 => "Service Unavailable",
        _ => "Error",
    };
    let mut head = format!(
        "HTTP/1.1 {code} {reason}\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n",
        body.len()
    );
    if let Some(retry_after) = retry_after {
        head.push_str(&format!("retry-after: {retry_after}\r\n"));
    }
    head.push_str("\r\n");
    let mut out = head.into_bytes();
    out.extend_from_slice(body.as_bytes());
    out
}

struct MockServer {
    base_url: String,
    requests: Arc<Mutex<Vec<MockRequest>>>,
    stop: CancellationToken,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.stop.cancel();
        self.task.abort();
    }
}

impl MockServer {
    async fn start(scenario: Scenario, delay: Duration) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let requests: Arc<Mutex<Vec<MockRequest>>> = Arc::new(Mutex::new(Vec::new()));
        let stop = CancellationToken::new();
        let requests_ref = requests.clone();
        let stop_ref = stop.clone();
        let task = tokio::spawn(async move {
            loop {
                let accepted = tokio::select! {
                    _ = stop_ref.cancelled() => break,
                    result = listener.accept() => result,
                };
                let Ok((mut socket, _)) = accepted else { break };
                let requests_ref = requests_ref.clone();
                tokio::spawn(async move {
                    let Some((headers, body)) = read_request(&mut socket).await else {
                        return;
                    };
                    requests_ref.lock().unwrap().push(MockRequest {
                        headers,
                        body: body.clone(),
                    });
                    if !delay.is_zero() {
                        tokio::time::sleep(delay).await;
                    }
                    let reply = reply_for(scenario, &body);
                    let _ = socket.write_all(&reply.into_http()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });
        Self {
            base_url: format!("http://{addr}"),
            requests,
            stop,
            task,
        }
    }

    fn count(&self) -> usize {
        self.requests.lock().unwrap().len()
    }

    async fn wait_for_count(&self, expected: usize) {
        for _ in 0..200 {
            if self.count() >= expected {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!(
            "mock server expected at least {expected} requests, got {}",
            self.count()
        );
    }
}

async fn read_request(socket: &mut TcpStream) -> Option<(HashMap<String, String>, Value)> {
    let mut raw = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        let n = socket.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        raw.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&raw[..header_end - 4]);
    let mut headers = HashMap::new();
    for line in head.split("\r\n").skip(1) {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    let length = headers
        .get("content-length")
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0);
    let total = header_end + length;
    while raw.len() < total {
        let n = socket.read(&mut chunk).await.ok()?;
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&chunk[..n]);
    }
    let body = serde_json::from_slice(&raw[header_end..raw.len().min(total)]).ok()?;
    Some((headers, body))
}

fn reply_for(scenario: Scenario, body: &Value) -> MockReply {
    let followup = is_followup(body);
    match scenario {
        Scenario::Complete | Scenario::WrongReceipt if followup => match validate_followup(body) {
            Ok(_) if matches!(scenario, Scenario::WrongReceipt) => final_events("Received."),
            Ok(receipt) => final_events(&receipt),
            Err(message) => MockReply::error(400, message),
        },
        Scenario::RejectFollowup if followup => {
            MockReply::error(400, r#"{"error":{"message":"tool output rejected"}}"#)
        }
        // WrongFollowupTool 在第二轮仍回复工具调用，不能通过回执检查。
        Scenario::Complete
        | Scenario::WrongReceipt
        | Scenario::RejectFollowup
        | Scenario::WrongFollowupTool => match first_code(body) {
            Ok(code) => tool_call_events("probe_report", &code),
            Err(message) => MockReply::error(400, message),
        },
        Scenario::WrongCode => {
            if followup {
                return final_events("Received.");
            }
            match first_code(body) {
                Ok(code) => tool_call_events("probe_report", &different_code(&code)),
                Err(message) => MockReply::error(400, message),
            }
        }
        Scenario::MissingToolCall => {
            if let Err(message) = require_image(body) {
                return MockReply::error(400, message);
            }
            final_events("Received.")
        }
        Scenario::WrongToolName => match first_code(body) {
            Ok(code) => tool_call_events("probe_other", &code),
            Err(message) => MockReply::error(400, message),
        },
        Scenario::InvalidArgs => {
            if let Err(message) = require_image(body) {
                return MockReply::error(400, message);
            }
            tool_call_events_with_args("probe_report", r#"{"code":"12"}"#)
        }
        Scenario::IncompleteLength => {
            if let Err(message) = require_image(body) {
                return MockReply::error(400, message);
            }
            MockReply::events(vec![
                json!({"type":"response.output_item.added","output_index":0,"item":{"id":"msg_1","type":"message","role":"assistant","content":[]}}),
                json!({"type":"response.incomplete","response":{"id":"resp_truncated","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":100,"output_tokens":5,"total_tokens":105}}}),
            ])
        }
        Scenario::TruncatedStream => {
            if let Err(message) = require_image(body) {
                return MockReply::error(400, message);
            }
            MockReply::events(vec![
                json!({"type":"response.output_item.added","output_index":0,"item":{"id":"fc_probe","type":"function_call","call_id":"call_probe","name":"probe_report","arguments":""}}),
                json!({"type":"response.function_call_arguments.delta","item_id":"fc_probe","delta":"{\"code\":\"12"}),
            ])
        }
        Scenario::NonSse => MockReply::Html,
        Scenario::Unauthorized => MockReply::error(401, r#"{"error":{"message":"unauthorized"}}"#),
        Scenario::Forbidden => MockReply::error(403, r#"{"error":{"message":"forbidden"}}"#),
        Scenario::RequestRejected => MockReply::error(
            400,
            r#"{"error":{"message":"image input is not supported"}}"#,
        ),
        Scenario::RateLimited => MockReply::Status {
            code: 429,
            body: r#"{"error":{"message":"rate limited"}}"#,
            retry_after: Some("2"),
        },
        Scenario::ServerError => MockReply::error(503, r#"{"error":{"message":"server busy"}}"#),
        Scenario::MissingToolCallEnd => {
            if followup {
                return MockReply::error(400, "followup must not be sent without ToolCallEnd");
            }
            match first_code(body) {
                Ok(code) => tool_call_events_missing_item_done("probe_report", &code),
                Err(message) => MockReply::error(400, message),
            }
        }
        Scenario::ResponseFailed => {
            if let Err(message) = require_image(body) {
                return MockReply::error(400, message);
            }
            MockReply::events(vec![json!({
                "type": "response.failed",
                "response": {
                    "id": "resp_failed",
                    "status": "failed",
                    "error": {
                        "code": "invalid_request_error",
                        "type": "invalid_request_error",
                        "message": "synthetic failed response"
                    }
                }
            })])
        }
        Scenario::OutOfOrderTool => {
            if followup {
                return MockReply::error(
                    400,
                    "followup must not be sent for out-of-order tool item",
                );
            }
            let code = match first_code(body) {
                Ok(code) => code,
                Err(message) => return MockReply::error(400, message),
            };
            let arguments = json!({ "code": code }).to_string();
            MockReply::events(vec![
                json!({"type":"response.output_item.added","output_index":0,"item":{"id":"fc_probe","type":"function_call","call_id":"call_probe","name":"probe_report","arguments":""}}),
                json!({"type":"response.output_item.done","item":{"id":"fc_probe","type":"function_call","call_id":"call_probe","name":"probe_report","arguments":arguments}}),
                json!({"type":"response.function_call_arguments.delta","item_id":"fc_probe","output_index":0,"delta":"{\"code\":\"000000\"}"}),
                json!({"type":"response.completed","response":{"id":"resp_probe_1","status":"completed","usage":{"input_tokens":100,"output_tokens":20,"total_tokens":120}}}),
            ])
        }
    }
}

fn first_code(body: &Value) -> Result<String, &'static str> {
    if body["stream"] != json!(true) {
        return Err("expected streaming request");
    }
    let has_tool = body["tools"].as_array().is_some_and(|tools| {
        tools
            .iter()
            .any(|tool| tool["name"] == json!("probe_report"))
    });
    if !has_tool {
        return Err("probe_report tool missing");
    }
    image_code(body).ok_or("synthetic input_image missing or unreadable")
}

fn require_image(body: &Value) -> Result<(), &'static str> {
    if image_code(body).is_some() {
        Ok(())
    } else {
        Err("synthetic input_image missing or unreadable")
    }
}

fn is_followup(body: &Value) -> bool {
    body["input"].as_array().is_some_and(|items| {
        items
            .iter()
            .any(|item| item["type"] == json!("function_call_output"))
    })
}

fn validate_followup(body: &Value) -> Result<String, &'static str> {
    let items = body["input"].as_array().ok_or("input array missing")?;
    let call = items
        .iter()
        .find(|item| {
            item["type"] == json!("function_call") && item["name"] == json!("probe_report")
        })
        .ok_or("function_call missing in followup")?;
    let output = items
        .iter()
        .find(|item| item["type"] == json!("function_call_output"))
        .ok_or("function_call_output missing")?;
    if call["call_id"] != output["call_id"] || call["call_id"].as_str().unwrap_or("").is_empty() {
        return Err("function_call_output call_id mismatch");
    }
    let expected = image_code(body).ok_or("image missing in followup")?;
    let arguments: Value = serde_json::from_str(call["arguments"].as_str().unwrap_or("{}"))
        .map_err(|_| "function_call arguments invalid")?;
    if arguments["code"] != json!(expected) {
        return Err("followup image/tool mismatch");
    }
    let output_text = output["output"]
        .as_str()
        .ok_or("tool output text missing")?;
    let output_json: Value =
        serde_json::from_str(output_text).map_err(|_| "tool output invalid")?;
    if output_json["ok"] != json!(true) {
        return Err("tool output ok missing");
    }
    let receipt = output_json["receipt"]
        .as_str()
        .filter(|value| value.len() == 6 && value.bytes().all(|b| b.is_ascii_digit()))
        .ok_or("random receipt missing from tool output")?;
    Ok(receipt.to_string())
}

fn different_code(code: &str) -> String {
    let mut chars: Vec<char> = code.chars().collect();
    chars[0] = if chars[0] == '9' {
        '0'
    } else {
        ((chars[0] as u8) + 1) as char
    };
    chars.into_iter().collect()
}

fn tool_call_events(name: &str, code: &str) -> MockReply {
    tool_call_events_with_args(name, &json!({ "code": code }).to_string())
}

fn tool_call_events_with_args(name: &str, arguments: &str) -> MockReply {
    MockReply::events(vec![
        json!({"type":"response.output_item.added","output_index":0,"item":{"id":"fc_probe","type":"function_call","call_id":"call_probe","name":name,"arguments":""}}),
        json!({"type":"response.function_call_arguments.delta","item_id":"fc_probe","output_index":0,"delta":arguments}),
        json!({"type":"response.function_call_arguments.done","item_id":"fc_probe","arguments":arguments}),
        json!({"type":"response.output_item.done","item":{"id":"fc_probe","type":"function_call","call_id":"call_probe","name":name,"arguments":arguments}}),
        json!({"type":"response.completed","response":{"id":"resp_probe_1","status":"completed","usage":{"input_tokens":100,"output_tokens":20,"total_tokens":120}}}),
    ])
}

fn tool_call_events_missing_item_done(name: &str, code: &str) -> MockReply {
    let arguments = json!({ "code": code }).to_string();
    MockReply::events(vec![
        json!({"type":"response.output_item.added","output_index":0,"item":{"id":"fc_probe","type":"function_call","call_id":"call_probe","name":name,"arguments":""}}),
        json!({"type":"response.function_call_arguments.delta","item_id":"fc_probe","output_index":0,"delta":arguments}),
        json!({"type":"response.function_call_arguments.done","item_id":"fc_probe","arguments":arguments}),
        json!({"type":"response.completed","response":{"id":"resp_probe_1","status":"completed","usage":{"input_tokens":100,"output_tokens":20,"total_tokens":120}}}),
    ])
}

fn final_events(text: &str) -> MockReply {
    MockReply::events(vec![
        json!({"type":"response.output_text.delta","item_id":"msg_1","delta":text}),
        json!({"type":"response.completed","response":{"id":"resp_probe_2","status":"completed","usage":{"input_tokens":140,"output_tokens":8,"input_tokens_details":{"cached_tokens":30},"total_tokens":148}}}),
    ])
}

fn image_code(body: &Value) -> Option<String> {
    let items = body.get("input")?.as_array()?;
    for item in items {
        let content = item.get("content")?.as_array()?;
        for part in content {
            if part.get("type").and_then(Value::as_str) == Some("input_image") {
                let url = part.get("image_url")?.as_str()?;
                let encoded = url.split_once(',')?.1;
                let bytes = BASE64.decode(encoded).ok()?;
                return decode_code_from_png(&bytes);
            }
        }
    }
    None
}

fn decode_code_from_png(bytes: &[u8]) -> Option<String> {
    let image = image::load_from_memory_with_format(bytes, image::ImageFormat::Png)
        .ok()?
        .to_rgb8();
    if image.dimensions() != (IMAGE_WIDTH, IMAGE_HEIGHT) {
        return None;
    }
    let mut code = String::new();
    for digit in 0..6u32 {
        let mut rows = Vec::with_capacity(7);
        for row in 0..7u32 {
            let mut line = String::with_capacity(5);
            for col in 0..5u32 {
                let x = (MARGIN + digit * (CELL_W + GAP) + col) * SCALE + SCALE / 2;
                let y = (MARGIN + row) * SCALE + SCALE / 2;
                line.push(if image.get_pixel(x, y)[0] < 128 {
                    '1'
                } else {
                    '0'
                });
            }
            rows.push(line);
        }
        let digit = GLYPHS.iter().position(|glyph| {
            glyph
                .iter()
                .zip(rows.iter())
                .all(|(expected, actual)| *expected == actual.as_str())
        })?;
        code.push(char::from(b'0' + digit as u8));
    }
    Some(code)
}

fn model(base_url: &str, provider: &str, id: &str) -> ResolvedModel {
    ResolvedModel {
        id: id.to_string(),
        name: id.to_string(),
        provider: provider.to_string(),
        api: ApiProtocol::OpenaiResponses,
        base_url: base_url.to_string(),
        reasoning: false,
        reasoning_levels: Vec::new(),
        supports_image: true,
        desktop_profile: Default::default(),
        context_window: 128_000,
        max_tokens: 4096,
        compaction_keep_recent_tokens: None,
        headers: HashMap::new(),
        cost: None,
        auth_header: None,
        compat: None,
    }
}

fn target(server: &MockServer, version: &str) -> ProbeTarget {
    ProbeTarget::new(
        model(
            &format!("{}/v1", server.base_url),
            "probe-provider",
            "gpt-6.1-terra",
        ),
        None,
        version,
        "auth-v1",
    )
}

async fn verify(
    probe: &DesktopProbe,
    registry: &ProviderRegistry,
    target: &ProbeTarget,
) -> ProbeOutcome {
    probe
        .verify(registry, target, CancellationToken::new())
        .await
}

fn assert_failed(outcome: &ProbeOutcome, status: ProbeStatus, failure: ProbeFailure) {
    assert_eq!(outcome.status, status, "outcome: {outcome:?}");
    assert_eq!(outcome.failure, Some(failure), "outcome: {outcome:?}");
    assert!(!outcome.cached);
}

#[tokio::test]
async fn complete_roundtrip_verifies_and_caches_with_zero_reused_usage() {
    let server = MockServer::start(Scenario::Complete, Duration::ZERO).await;
    let probe = DesktopProbe::default();
    let registry = ProviderRegistry::new();
    let fake_key = "fake-local-probe-token";
    let target = ProbeTarget::new(
        model(
            &format!("{}/v1", server.base_url),
            "probe-provider",
            "gpt-6.1-terra",
        ),
        Some(fake_key.to_string()),
        "cfg-secret-marker",
        "auth-secret-marker",
    );
    let first = verify(&probe, &registry, &target).await;
    assert_eq!(first.status, ProbeStatus::Verified, "outcome: {first:?}");
    assert_eq!(first.failure, None);
    assert!(!first.cached);
    assert_eq!(first.requests, 2);
    assert_eq!(first.usage.input, 210);
    assert_eq!(first.usage.output, 28);
    assert_eq!(first.usage.cache_read, 30);
    assert_eq!(first.usage.cache_write, 0);
    assert_eq!(first.usage.total_tokens, 268);
    assert!(first.usage.duration_ms.is_some());

    let requests = server.requests.lock().unwrap().clone();
    assert_eq!(
        requests.len(),
        2,
        "first verification should use exactly two HTTP rounds"
    );
    assert_eq!(
        requests[0].headers.get("authorization").map(String::as_str),
        Some(format!("Bearer {fake_key}").as_str())
    );
    assert!(requests[0].body.to_string().contains("input_image"));
    assert!(requests[1]
        .body
        .to_string()
        .contains("function_call_output"));
    assert!(image_code(&requests[0].body).is_some());
    assert!(image_code(&requests[1].body).is_some());
    // 只使用最低 Responses 能力；WS、steer、原生 computer_call、连续视觉/音频均未出现在实际请求中。
    for request in &requests {
        for header in ["upgrade", "sec-websocket-key", "sec-websocket-version"] {
            assert!(!request.headers.contains_key(header));
        }
        assert!(request.body.get("computer").is_none());
        let tools = request.body["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["type"], "function");
        assert_eq!(tools[0]["name"], "probe_report");
        for item in request.body["input"].as_array().unwrap() {
            let kind = item["type"].as_str().unwrap_or("message");
            assert!(matches!(
                kind,
                "message" | "function_call" | "function_call_output"
            ));
            if kind == "function_call" {
                assert_eq!(item["name"], "probe_report");
            }
            if let Some(parts) = item.get("content").and_then(Value::as_array) {
                for part in parts {
                    let part_type = part["type"].as_str().unwrap_or("");
                    assert!(matches!(
                        part_type,
                        "input_text" | "input_image" | "output_text"
                    ));
                }
            }
        }
    }

    let second = verify(&probe, &registry, &target).await;
    assert_eq!(second.status, ProbeStatus::Verified);
    assert!(second.cached);
    assert_eq!(second.requests, 0);
    assert_eq!(second.usage.input, 0);
    assert_eq!(second.usage.output, 0);
    assert_eq!(second.usage.total_tokens, 0);
    assert_eq!(server.count(), 2, "cache hit must not issue HTTP requests");

    // 输出不含上游消息、密钥或配置版本原文；缓存 key 内的版本被哈希。
    let serialized = serde_json::to_string(&first).unwrap();
    let debug = format!("{target:?}");
    for secret in [fake_key, "cfg-secret-marker", "auth-secret-marker"] {
        assert!(
            !serialized.contains(secret),
            "secret leaked in outcome: {serialized}"
        );
        assert!(
            !debug.contains(secret),
            "raw version/key leaked in debug: {debug}"
        );
    }
    let json: Value = serde_json::from_str(&serialized).unwrap();
    let keys: Vec<&str> = json
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(keys, vec!["cached", "requests", "status", "usage"]);
    assert_eq!(json["status"], "verified");
}

#[tokio::test]
async fn image_and_tool_failures_are_unsupported_not_verified() {
    let registry = ProviderRegistry::new();
    for (scenario, failure, expected_requests) in [
        (Scenario::WrongCode, ProbeFailure::ToolCallMismatch, 1),
        (Scenario::MissingToolCall, ProbeFailure::ToolCallMismatch, 1),
        (Scenario::WrongToolName, ProbeFailure::ToolCallMismatch, 1),
        (Scenario::InvalidArgs, ProbeFailure::ToolCallMismatch, 1),
        (Scenario::IncompleteLength, ProbeFailure::InvalidResponse, 1),
        (Scenario::RequestRejected, ProbeFailure::RequestRejected, 1),
        (Scenario::RejectFollowup, ProbeFailure::RequestRejected, 2),
        (
            Scenario::WrongFollowupTool,
            ProbeFailure::ToolCallMismatch,
            2,
        ),
        (Scenario::WrongReceipt, ProbeFailure::ToolCallMismatch, 2),
        (
            Scenario::MissingToolCallEnd,
            ProbeFailure::ToolCallMismatch,
            1,
        ),
        (Scenario::ResponseFailed, ProbeFailure::InvalidResponse, 1),
        (Scenario::OutOfOrderTool, ProbeFailure::ToolCallMismatch, 1),
    ] {
        let server = MockServer::start(scenario, Duration::ZERO).await;
        let probe = DesktopProbe::default();
        let outcome = verify(&probe, &registry, &target(&server, "cfg")).await;
        assert_failed(&outcome, ProbeStatus::Unsupported, failure);
        assert_eq!(outcome.requests, expected_requests, "scenario requests");
        assert_eq!(server.count(), expected_requests as usize, "HTTP rounds");
        if matches!(scenario, Scenario::WrongToolName) {
            assert_eq!(outcome.usage.input, 100);
            assert_eq!(outcome.usage.output, 20);
            assert_eq!(outcome.usage.total_tokens, 120);
        }
    }
}

#[tokio::test]
async fn explicit_model_name_without_permission_is_unauthorized() {
    let server = MockServer::start(Scenario::Unauthorized, Duration::ZERO).await;
    let probe = DesktopProbe::default();
    let registry = ProviderRegistry::new();
    let target = ProbeTarget::new(
        model(
            &format!("{}/v1", server.base_url),
            "probe-provider",
            "gpt-6.1-terra",
        ),
        Some("fake-key".to_string()),
        "cfg",
        "auth",
    );
    let outcome = verify(&probe, &registry, &target).await;
    assert_failed(
        &outcome,
        ProbeStatus::Unauthorized,
        ProbeFailure::Unauthorized,
    );
    assert_eq!(outcome.requests, 1);
    let cached = verify(&probe, &registry, &target).await;
    assert!(cached.cached);
    assert_eq!(cached.status, ProbeStatus::Unauthorized);
    assert_eq!(cached.requests, 0);
    assert_eq!(cached.usage.input, 0);
}

#[tokio::test]
async fn unavailable_streams_are_separate_from_capability_mismatch() {
    let registry = ProviderRegistry::new();
    for (scenario, failure) in [
        (Scenario::TruncatedStream, ProbeFailure::InvalidResponse),
        (Scenario::NonSse, ProbeFailure::InvalidResponse),
        (Scenario::ServerError, ProbeFailure::ServerError),
        (Scenario::Forbidden, ProbeFailure::Unauthorized),
    ] {
        let server = MockServer::start(scenario, Duration::ZERO).await;
        let probe = DesktopProbe::default();
        let outcome = verify(&probe, &registry, &target(&server, "cfg")).await;
        let expected_status = if matches!(scenario, Scenario::NonSse) {
            ProbeStatus::Unsupported
        } else if matches!(scenario, Scenario::Forbidden) {
            ProbeStatus::Unauthorized
        } else {
            ProbeStatus::Unavailable
        };
        assert_failed(&outcome, expected_status, failure);
        assert_eq!(outcome.requests, 1);
    }
}

#[tokio::test]
async fn precheck_rejects_non_responses_text_only_and_missing_credentials_without_requests() {
    let server = MockServer::start(Scenario::Complete, Duration::ZERO).await;
    let probe = DesktopProbe::default();
    let registry = ProviderRegistry::new();

    let mut text_only = model(&format!("{}/v1", server.base_url), "p", "gpt-6.1-terra");
    text_only.supports_image = false;
    let outcome = verify(
        &probe,
        &registry,
        &ProbeTarget::new(text_only, None, "cfg", "auth"),
    )
    .await;
    assert_failed(
        &outcome,
        ProbeStatus::Unsupported,
        ProbeFailure::MissingImage,
    );
    assert_eq!(outcome.requests, 0);

    let mut chat_api = model(&format!("{}/v1", server.base_url), "p", "gpt-6.1-terra");
    chat_api.api = ApiProtocol::OpenaiCompletions;
    let outcome = verify(
        &probe,
        &registry,
        &ProbeTarget::new(chat_api, None, "cfg", "auth"),
    )
    .await;
    assert_failed(
        &outcome,
        ProbeStatus::Unsupported,
        ProbeFailure::UnsupportedProtocol,
    );
    assert_eq!(outcome.requests, 0);

    // 非 loopback 端点缺少凭证时不得发请求。
    let remote = model("https://example.invalid/v1", "p", "gpt-6.1-terra");
    let outcome = verify(
        &probe,
        &registry,
        &ProbeTarget::new(remote, None, "cfg", "auth"),
    )
    .await;
    assert_failed(
        &outcome,
        ProbeStatus::Unauthorized,
        ProbeFailure::MissingCredentials,
    );
    assert_eq!(outcome.requests, 0);
    assert_eq!(server.count(), 0);
}

#[tokio::test]
async fn cache_is_scoped_by_versions_model_provider_and_endpoint() {
    let server = MockServer::start(Scenario::Complete, Duration::ZERO).await;
    let probe = DesktopProbe::default();
    let registry = ProviderRegistry::new();
    let base = ProbeTarget::new(
        model(
            &format!("{}/v1", server.base_url),
            "provider-a",
            "gpt-6.1-terra",
        ),
        None,
        "cfg-a",
        "auth-a",
    );
    let first = verify(&probe, &registry, &base).await;
    assert_eq!(first.status, ProbeStatus::Verified);
    assert_eq!(server.count(), 2);

    // 缓存命中
    let cached = verify(&probe, &registry, &base).await;
    assert!(cached.cached);
    assert_eq!(cached.requests, 0);
    assert_eq!(server.count(), 2);

    // 尾部斜杠规范化为同一端点
    let same_endpoint = ProbeTarget::new(
        model(
            &format!("{}/v1/", server.base_url),
            "provider-a",
            "gpt-6.1-terra",
        ),
        None,
        "cfg-a",
        "auth-a",
    );
    let cached = verify(&probe, &registry, &same_endpoint).await;
    assert!(cached.cached);
    assert_eq!(server.count(), 2);

    for variant in [
        ProbeTarget::new(
            model(
                &format!("{}/v1", server.base_url),
                "provider-a",
                "gpt-6.1-terra",
            ),
            None,
            "cfg-b",
            "auth-a",
        ),
        ProbeTarget::new(
            model(
                &format!("{}/v1", server.base_url),
                "provider-a",
                "gpt-6.1-terra",
            ),
            None,
            "cfg-a",
            "auth-b",
        ),
        ProbeTarget::new(
            model(
                &format!("{}/v1", server.base_url),
                "provider-a",
                "gpt-6.2-sol",
            ),
            None,
            "cfg-a",
            "auth-a",
        ),
        ProbeTarget::new(
            model(
                &format!("{}/v1", server.base_url),
                "provider-b",
                "gpt-6.1-terra",
            ),
            None,
            "cfg-a",
            "auth-a",
        ),
    ] {
        let before = server.count();
        let outcome = verify(&probe, &registry, &variant).await;
        assert_eq!(outcome.status, ProbeStatus::Verified);
        assert!(!outcome.cached);
        assert_eq!(server.count(), before + 2);
    }
}

#[tokio::test]
async fn concurrent_verification_same_key_sends_one_probe_group() {
    let server = MockServer::start(Scenario::Complete, Duration::from_millis(120)).await;
    let probe = DesktopProbe::default();
    let registry = ProviderRegistry::new();
    let first_target = target(&server, "cfg");
    let second_target = target(&server, "cfg");
    let (first, second) = tokio::join!(
        probe.verify(&registry, &first_target, CancellationToken::new()),
        probe.verify(&registry, &second_target, CancellationToken::new())
    );
    assert_eq!(first.status, ProbeStatus::Verified);
    assert_eq!(second.status, ProbeStatus::Verified);
    let (leader, follower) = if first.cached {
        (second, first)
    } else {
        (first, second)
    };
    assert!(!leader.cached);
    assert_eq!(leader.requests, 2);
    assert!(leader.usage.total_tokens > 0);
    assert!(follower.cached);
    assert_eq!(follower.requests, 0);
    assert_eq!(follower.usage.total_tokens, 0);
    assert_eq!(
        server.count(),
        2,
        "one shared verification must send exactly 2 rounds"
    );
}

#[tokio::test]
async fn rate_limit_short_backoff_blocks_recheck_and_caches_without_charges() {
    let server = MockServer::start(Scenario::RateLimited, Duration::ZERO).await;
    let probe = DesktopProbe::default();
    let registry = ProviderRegistry::new();
    let target = target(&server, "cfg");
    let first = verify(&probe, &registry, &target).await;
    assert_failed(&first, ProbeStatus::Unavailable, ProbeFailure::RateLimited);
    assert_eq!(first.requests, 1);

    let second = verify(&probe, &registry, &target).await;
    assert!(second.cached);
    assert_eq!(second.status, ProbeStatus::Unavailable);
    assert_eq!(second.requests, 0);
    assert_eq!(second.usage.total_tokens, 0);
    assert_eq!(server.count(), 1);

    // 手动重测必须保留正在生效的短退避。
    let recheck = probe
        .recheck(&registry, &target, CancellationToken::new())
        .await;
    assert!(recheck.cached);
    assert_eq!(recheck.status, ProbeStatus::Unavailable);
    assert_eq!(recheck.requests, 0);
    assert_eq!(server.count(), 1);
}

#[tokio::test]
async fn recheck_clears_confirmed_result_but_merges_inflight_and_respects_cache() {
    let server = MockServer::start(Scenario::Complete, Duration::ZERO).await;
    let probe = DesktopProbe::default();
    let registry = ProviderRegistry::new();
    let probe_target = target(&server, "cfg");
    let first = verify(&probe, &registry, &probe_target).await;
    assert_eq!(first.status, ProbeStatus::Verified);
    assert_eq!(server.count(), 2);

    let recheck = probe
        .recheck(&registry, &probe_target, CancellationToken::new())
        .await;
    assert_eq!(recheck.status, ProbeStatus::Verified);
    assert!(!recheck.cached);
    assert_eq!(recheck.requests, 2);
    assert_eq!(server.count(), 4);

    let cached = verify(&probe, &registry, &probe_target).await;
    assert!(cached.cached);
    assert_eq!(server.count(), 4);

    // 在途验证与手动重测合并，不额外发送请求。
    let slow_server = MockServer::start(Scenario::Complete, Duration::from_millis(120)).await;
    let slow_target = target(&slow_server, "cfg-slow");
    let probe2 = DesktopProbe::default();
    let verify_future = probe2.verify(&registry, &slow_target, CancellationToken::new());
    let recheck_future = probe2.recheck(&registry, &slow_target, CancellationToken::new());
    let (verified, rechecked) = tokio::join!(verify_future, recheck_future);
    assert_eq!(verified.status, ProbeStatus::Verified);
    assert_eq!(rechecked.status, ProbeStatus::Verified);
    assert_eq!(
        slow_server.count(),
        2,
        "recheck while verification is in flight must merge"
    );
    let (leader, follower) = if verified.cached {
        (rechecked, verified)
    } else {
        (verified, rechecked)
    };
    assert_eq!(leader.requests, 2);
    assert_eq!(follower.requests, 0);
    assert!(follower.cached);
}

#[tokio::test]
async fn cancellation_is_immediate_uncached_and_stops_inflight_request() {
    let server = MockServer::start(Scenario::Complete, Duration::from_millis(150)).await;
    let probe = DesktopProbe::default();
    let registry = ProviderRegistry::new();
    let target = target(&server, "cfg");

    let already_cancelled = CancellationToken::new();
    already_cancelled.cancel();
    let outcome = probe.verify(&registry, &target, already_cancelled).await;
    assert_eq!(outcome.status, ProbeStatus::Cancelled);
    assert_eq!(outcome.failure, None);
    assert_eq!(outcome.requests, 0);
    assert_eq!(server.count(), 0);

    let cancel = CancellationToken::new();
    let task = tokio::spawn({
        let probe = probe.clone();
        let registry = ProviderRegistry::new();
        let target = target.clone();
        let cancel = cancel.clone();
        async move { probe.verify(&registry, &target, cancel).await }
    });
    server.wait_for_count(1).await;
    cancel.cancel();
    let outcome = tokio::time::timeout(Duration::from_secs(1), task)
        .await
        .expect("cancel must return promptly")
        .unwrap();
    assert_eq!(outcome.status, ProbeStatus::Cancelled);
    assert_eq!(outcome.failure, None);
    assert!(!outcome.cached);
    assert_eq!(server.count(), 1, "no second round after cancel");

    // 取消结果不入缓存：随后同 key 仍会重新验证。
    let again = verify(&probe, &registry, &target).await;
    assert_eq!(again.status, ProbeStatus::Verified);
    assert!(!again.cached);
    assert_eq!(again.requests, 2);
    assert_eq!(server.count(), 3);
}
