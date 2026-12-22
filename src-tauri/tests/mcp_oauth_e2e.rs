use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use pragent_lib::config::pkce::compute_s256_challenge;
use pragent_lib::mcp::{McpManager, McpToolExposure};
use reqwest::Url;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Observed {
    paths: Vec<String>,
    registrations: usize,
    redirect: String,
    challenge: String,
    exchanges: usize,
    refreshes: usize,
    calls: Vec<String>,
}

const CONFIDENTIAL_ID: &str = "notes:+ desktop";
const CLIENT_SECRET: &str = "fixture s:+/%retained";

fn confidential_method(scenario: &str) -> Option<&str> {
    match scenario {
        "basic" | "bad-pin" | "redirect-token" | "bad-issuer" => Some("client_secret_basic"),
        "post" | "unsupported-method" => Some("client_secret_post"),
        _ => None,
    }
}

struct MockOAuth {
    base: String,
    observed: Arc<Mutex<Observed>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for MockOAuth {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl MockOAuth {
    async fn new(scenario: &'static str) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let origin = base.clone();
        let observed = Arc::new(Mutex::new(Observed::default()));
        let state = Arc::clone(&observed);
        let task = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let state = Arc::clone(&state);
                let origin = origin.clone();
                tokio::spawn(async move {
                    let (path, headers, body) = request(&mut socket).await;
                    let (status, challenge, value) =
                        reply(scenario, &origin, &path, &headers, &body, &state);
                    let payload = value.to_string();
                    let extra = if status.starts_with("302") {
                        format!("Location: {origin}/redirected\r\n")
                    } else if challenge.is_empty() {
                        String::new()
                    } else {
                        format!("WWW-Authenticate: {challenge}\r\n")
                    };
                    let response = format!("HTTP/1.1 {status}\r\n{extra}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}", payload.len());
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        Self {
            base,
            observed,
            task,
        }
    }

    fn resource(&self) -> String {
        format!("{}/notes/mcp", self.base)
    }
}

async fn request(socket: &mut TcpStream) -> (String, HashMap<String, String>, Vec<u8>) {
    let mut reader = BufReader::new(socket);
    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    let path = line
        .split_ascii_whitespace()
        .nth(1)
        .unwrap_or_default()
        .to_string();
    let mut headers = HashMap::new();
    loop {
        line.clear();
        if reader.read_line(&mut line).await.unwrap() == 0 || line == "\r\n" {
            break;
        }
        if let Some((key, val)) = line.split_once(':') {
            headers.insert(key.to_ascii_lowercase(), val.trim().to_string());
        }
    }
    let length = headers
        .get("content-length")
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or_default();
    let mut body = vec![0; length];
    reader.read_exact(&mut body).await.unwrap();
    (path, headers, body)
}

fn reply(
    scenario: &str,
    base: &str,
    path: &str,
    headers: &HashMap<String, String>,
    body: &[u8],
    state: &Mutex<Observed>,
) -> (&'static str, String, Value) {
    let resource = format!("{base}/notes/mcp");
    let issuer = format!("{base}/tenant");
    let ok = |value| ("200 OK", String::new(), value);
    let mut observed = state.lock().unwrap();
    observed.paths.push(path.to_string());
    let method = confidential_method(scenario);
    if path != "/notes/mcp" && !(path == "/token" && method == Some("client_secret_basic")) {
        assert!(!headers.contains_key("authorization"));
    }
    if path != "/notes/mcp" {
        assert!(!headers.contains_key("x-mcp-only"));
    }
    if path != "/token" {
        assert!(!String::from_utf8_lossy(body).contains("retained"));
    }
    match path {
        "/resource-info" | "/.well-known/oauth-protected-resource" => ok(json!({
            "resource": if scenario == "mismatch" { format!("{base}/wrong") } else { resource },
            "authorization_servers": [issuer], "scopes_supported": ["metadata"]
        })),
        "/tenant/.well-known/openid-configuration" => ok(json!({
            "issuer": issuer, "authorization_endpoint": format!("{base}/authorize"),
            "token_endpoint": if scenario == "private" { "https://169.254.169.254/token".to_string() } else if scenario == "bad-pin" { format!("{base}/unexpected-token") } else { format!("{base}/token") },
            "registration_endpoint": format!("{base}/register"),
            "token_endpoint_auth_methods_supported": if scenario == "unsupported-method" { Some(vec!["none"]) } else { method.map(|method| vec![method]) },
            "code_challenge_methods_supported": if scenario == "plain" { vec!["plain"] } else { vec!["S256"] },
            "authorization_response_iss_parameter_supported": true
        })),
        "/register" => {
            let params: Value = serde_json::from_slice(body).unwrap();
            assert_eq!(params["token_endpoint_auth_method"], "none");
            observed.redirect = params["redirect_uris"][0].as_str().unwrap().to_string();
            observed.registrations += 1;
            ok(json!({"client_id": "mock-public-client", "token_endpoint_auth_method": "none"}))
        }
        "/token" => {
            let params: HashMap<_, _> =
                Url::parse(&format!("{base}/?{}", std::str::from_utf8(body).unwrap()))
                    .unwrap()
                    .query_pairs()
                    .into_owned()
                    .collect();
            assert_eq!(params["resource"], resource);
            match method {
                Some("client_secret_basic") => {
                    assert!(
                        !params.contains_key("client_id") && !params.contains_key("client_secret")
                    );
                    let basic = headers["authorization"].strip_prefix("Basic ").unwrap();
                    assert_eq!(
                        STANDARD.decode(basic).unwrap(),
                        b"notes%3A%2B+desktop:fixture+s%3A%2B%2F%25retained"
                    );
                }
                Some("client_secret_post") => {
                    assert_eq!(params["client_id"], CONFIDENTIAL_ID);
                    assert_eq!(params["client_secret"], CLIENT_SECRET);
                }
                _ => {
                    assert_eq!(params["client_id"], "mock-public-client");
                    assert!(!params.contains_key("client_secret"));
                }
            }
            if params["grant_type"] == "authorization_code" {
                assert_eq!(params["code"], "fake-login-code");
                assert_eq!(params["redirect_uri"], observed.redirect);
                assert_eq!(
                    compute_s256_challenge(&params["code_verifier"]),
                    observed.challenge
                );
                observed.exchanges += 1;
                if scenario == "redirect-token" {
                    return ("302 Found", String::new(), json!({"error": CLIENT_SECRET}));
                }
                ok(
                    json!({"access_token": "mock-access-old", "token_type": "Bearer", "refresh_token": "mock-refresh-old", "expires_in": 1}),
                )
            } else {
                assert_eq!(params["grant_type"], "refresh_token");
                assert_eq!(params["refresh_token"], "mock-refresh-old");
                observed.refreshes += 1;
                ok(
                    json!({"access_token": "mock-access-new", "token_type": "Bearer", "refresh_token": "mock-refresh-new", "expires_in": 3600}),
                )
            }
        }
        "/notes/mcp" => {
            assert_eq!(
                headers.get("x-mcp-only").map(String::as_str),
                Some("configured")
            );
            if !headers.contains_key("authorization") {
                let challenge = if scenario == "fallback" {
                    "Bearer".to_string()
                } else {
                    format!("Basic realm=\"test\", bEaReR resource_metadata=\"{base}/resource-info\", scope=\"notes:read\"")
                };
                return ("401 Unauthorized", challenge, json!({}));
            }
            assert_eq!(headers["authorization"], "Bearer mock-access-new");
            let request: Value = serde_json::from_slice(body).unwrap();
            let id = &request["id"];
            let result = match request["method"].as_str().unwrap() {
                "initialize" => {
                    json!({"protocolVersion": "2025-03-26", "capabilities": {"tools": {}, "resources": {}}})
                }
                "tools/list" => {
                    json!({"tools": [{"name": "notes_lookup", "inputSchema": {"type": "object"}}]})
                }
                "resources/read" => {
                    let uri = &request["params"]["uri"];
                    json!({"contents": [{"uri": uri, "text": "private note"}]})
                }
                "tools/call" => {
                    let input = request["params"]["arguments"]["case"].as_str().unwrap();
                    observed.calls.push(input.to_string());
                    if input == "denied" {
                        return (
                            "403 Forbidden",
                            "Bearer error=\"insufficient_scope\"".into(),
                            json!({"error": "fake-secret-never-returned"}),
                        );
                    }
                    json!({"content": [{"type": "text", "text": "found"}]})
                }
                _ => return ("202 Accepted", String::new(), json!({})),
            };
            ok(json!({"jsonrpc": "2.0", "id": id, "result": result}))
        }
        _ => ("404 Not Found", String::new(), json!({})),
    }
}

fn confidential_config(server: &MockOAuth, scenario: &str) -> std::path::PathBuf {
    let path = config_file(server, Some(CONFIDENTIAL_ID));
    let mut config: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    config["mcpServers"]["notes"]["oauth"] = json!({
        "clientId": CONFIDENTIAL_ID,
        "tokenEndpointAuthMethod": confidential_method(scenario),
        "issuer": format!("{}/{}", server.base, if scenario == "bad-issuer" {"elsewhere"} else {"tenant"}),
        "tokenEndpoint": format!("{}/token", server.base),
    });
    std::fs::write(&path, config.to_string()).unwrap();
    path
}

async fn authorize_confidential(
    manager: &McpManager,
    server: &MockOAuth,
) -> pragent_lib::error::AppResult<()> {
    let issuer = format!("{}/tenant", server.base);
    tokio::time::timeout(
        Duration::from_secs(12),
        manager.oauth_login("notes", |url| {
            let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
            assert_eq!(params["client_id"], CONFIDENTIAL_ID);
            assert_eq!(params["code_challenge_method"], "S256");
            assert!(!params.contains_key("client_secret") && !url.as_str().contains("retained"));
            let redirect = Url::parse(&params["redirect_uri"]).unwrap();
            let state = params["state"].clone();
            {
                let mut observed = server.observed.lock().unwrap();
                observed.redirect = redirect.to_string();
                observed.challenge = params["code_challenge"].clone();
            }
            tokio::spawn(async move {
                assert_eq!(send_callback(&redirect, &state, &issuer).await, 200);
            });
            Ok(())
        }),
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn confidential_clients_exchange_refresh_and_keep_secrets_out_of_config_and_status() {
    for scenario in ["basic", "post"] {
        let server = MockOAuth::new(scenario).await;
        let path = confidential_config(&server, scenario);
        let manager = McpManager::new(path.clone());
        let initial = manager.snapshot().await.unwrap();
        let revision = initial.servers[0].oauth_client_revision.as_deref().unwrap();
        assert_eq!(
            initial.servers[0].oauth_client_secret_configured,
            Some(false)
        );
        assert!(manager
            .oauth_login("notes", |_| panic!("no secret; no browser"))
            .await
            .is_err());
        assert!(server.observed.lock().unwrap().paths.is_empty());
        assert!(manager
            .set_oauth_client_secret("notes", "stale-revision", Some(CLIENT_SECRET.into()))
            .await
            .is_err());
        manager
            .set_oauth_client_secret("notes", revision, Some(CLIENT_SECRET.into()))
            .await
            .unwrap();
        let state = manager.snapshot().await.unwrap();
        assert_eq!(state.servers[0].oauth_client_secret_configured, Some(true));
        assert_eq!(state.servers[0].oauth_status, Some("required"));
        assert!(!serde_json::to_string(&state)
            .unwrap()
            .contains(CLIENT_SECRET));
        assert!(!std::fs::read_to_string(&path)
            .unwrap()
            .contains(CLIENT_SECRET));
        let client_file = std::fs::read_dir(path.with_file_name("mcp-oauth"))
            .unwrap()
            .flatten()
            .map(|entry| entry.path())
            .find(|path| path.extension().is_some_and(|ext| ext == "client"))
            .unwrap();
        #[cfg(windows)]
        {
            let stored = std::fs::read_to_string(&client_file).unwrap();
            assert!(stored.starts_with("dpapi:v1:") && !stored.contains(CLIENT_SECRET));
        }
        #[cfg(unix)]
        {
            assert!(!std::fs::read_to_string(&client_file)
                .unwrap()
                .contains(CLIENT_SECRET));
            assert!(std::fs::read_to_string(&client_file)
                .unwrap()
                .starts_with("keyring:v1:"));
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(
                std::fs::metadata(&client_file)
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }

        authorize_confidential(&manager, &server).await.unwrap();
        let reopened = McpManager::new(path.clone());
        assert_eq!(
            reopened.tool_definitions().await[0].name,
            "mcp__notes__notes_lookup"
        );
        manager.oauth_logout("notes").await.unwrap();
        assert!(client_file.exists());
        assert_eq!(
            reopened.snapshot().await.unwrap().servers[0].oauth_status,
            Some("required")
        );
        authorize_confidential(&manager, &server).await.unwrap();
        manager
            .set_oauth_client_secret("notes", revision, Some(CLIENT_SECRET.into()))
            .await
            .unwrap();
        let changed = reopened.snapshot().await.unwrap();
        assert_eq!(
            changed.servers[0].oauth_client_secret_configured,
            Some(true)
        );
        assert_eq!(changed.servers[0].oauth_status, Some("required"));
        let mut config = changed.config;
        config
            .mcp_servers
            .get_mut("notes")
            .unwrap()
            .oauth
            .as_mut()
            .unwrap()
            .token_endpoint = Some(format!("{}/new-token", server.base));
        manager.save_config(config).await.unwrap();
        assert!(!client_file.exists());
        assert!(manager
            .set_oauth_client_secret("notes", revision, Some(CLIENT_SECRET.into()))
            .await
            .is_err());
        let observed = server.observed.lock().unwrap();
        assert_eq!(
            (
                observed.registrations,
                observed.exchanges,
                observed.refreshes
            ),
            (0, 2, 2)
        );
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}

#[tokio::test]
async fn confidential_clients_reject_discovery_mismatches_and_do_not_forward_secret_on_redirect() {
    for scenario in [
        "bad-issuer",
        "bad-pin",
        "unsupported-method",
        "redirect-token",
    ] {
        let server = MockOAuth::new(scenario).await;
        let path = confidential_config(&server, scenario);
        let manager = McpManager::new(path.clone());
        let state = manager.snapshot().await.unwrap();
        let revision = state.servers[0].oauth_client_revision.as_deref().unwrap();
        manager
            .set_oauth_client_secret("notes", revision, Some(CLIENT_SECRET.into()))
            .await
            .unwrap();
        let error = if scenario == "redirect-token" {
            authorize_confidential(&manager, &server).await.unwrap_err()
        } else {
            manager
                .oauth_login("notes", |_| {
                    panic!("mismatched metadata should not open the browser")
                })
                .await
                .unwrap_err()
        };
        assert!(!error.to_string().contains(CLIENT_SECRET));
        manager
            .set_oauth_client_secret("notes", revision, None)
            .await
            .unwrap();
        assert_eq!(
            manager.snapshot().await.unwrap().servers[0].oauth_client_secret_configured,
            Some(false)
        );
        let observed = server.observed.lock().unwrap();
        assert_eq!(
            observed.exchanges,
            usize::from(scenario == "redirect-token")
        );
        assert!(!observed.paths.iter().any(|path| matches!(
            path.as_str(),
            "/unexpected-token" | "/redirected" | "/register"
        )));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}

async fn credential_cli(
    path: &std::path::Path,
    action: &str,
    input: Option<&str>,
) -> std::process::Output {
    let mut child = tokio::process::Command::new(env!("CARGO_BIN_EXE_pragent-cli"))
        .env("PRAGENT_AGENT_DIR", path.parent().unwrap())
        .args(["mcp", action, "notes"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    if let Some(input) = input {
        stdin.write_all(input.as_bytes()).await.unwrap();
    }
    drop(stdin);
    tokio::time::timeout(Duration::from_secs(10), child.wait_with_output())
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn cli_manages_confidential_client_secret_without_echoing_it() {
    let server = MockOAuth::new("basic").await;
    let path = confidential_config(&server, "basic");
    let invalid = credential_cli(
        &path,
        "set-client-secret",
        Some("fixture\nnot-a-single-secret"),
    )
    .await;
    assert!(!invalid.status.success());
    assert!(!String::from_utf8_lossy(&invalid.stderr).contains("not-a-single-secret"));
    let set = credential_cli(
        &path,
        "set-client-secret",
        Some(&format!("{CLIENT_SECRET}\r\n")),
    )
    .await;
    let status = credential_cli(&path, "status", None).await;
    let cleared = credential_cli(&path, "clear-client-secret", None).await;
    for (output, configured) in [(&set, true), (&status, true), (&cleared, false)] {
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(!String::from_utf8_lossy(&output.stdout).contains(CLIENT_SECRET));
        assert!(!String::from_utf8_lossy(&output.stderr).contains(CLIENT_SECRET));
        let value: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(value["oauthClientSecretConfigured"], configured);
        assert_eq!(value["oauthStatus"], "required");
    }
    assert!(server.observed.lock().unwrap().paths.is_empty());
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

fn config_file(server: &MockOAuth, client: Option<&str>) -> std::path::PathBuf {
    let root = std::env::temp_dir().join(format!("pragent-mcp-oauth-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&root).unwrap();
    let path = root.join("mcp.json");
    std::fs::write(&path, json!({"mcpServers": {"notes": {"url": server.resource(), "headers": {"X-MCP-Only": "configured"}, "oauth": {"clientId": client}}}}).to_string()).unwrap();
    path
}

async fn send_callback(url: &Url, state: &str, issuer: &str) -> reqwest::StatusCode {
    let mut callback = url.clone();
    callback
        .query_pairs_mut()
        .append_pair("state", state)
        .append_pair("iss", issuer)
        .append_pair("code", "fake-login-code");
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap()
        .get(callback)
        .send()
        .await
        .unwrap()
        .status()
}

#[tokio::test]
async fn mcp_oauth_discovers_registers_refreshes_and_never_replays_denied_calls() {
    let server = MockOAuth::new("normal").await;
    let config_path = config_file(&server, None);
    let manager = McpManager::new(config_path.clone());
    assert_eq!(
        manager.snapshot().await.unwrap().servers[0].oauth_status,
        Some("required")
    );
    assert!(manager.tool_definitions().await.is_empty());
    manager.set_resources_enabled("notes", true).await.unwrap();
    assert!(manager
        .read_resource("notes", "notes://private")
        .await
        .is_err());
    assert!(server.observed.lock().unwrap().paths.is_empty());
    let issuer = format!("{}/tenant", server.base);
    tokio::time::timeout(
        Duration::from_secs(12),
        manager.oauth_login("notes", |url| {
            let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
            assert_eq!(params["resource"], server.resource());
            assert_eq!(params["scope"], "notes:read");
            assert_eq!(params["code_challenge_method"], "S256");
            assert_eq!(params["client_id"], "mock-public-client");
            server.observed.lock().unwrap().challenge = params["code_challenge"].clone();
            let redirect = Url::parse(&params["redirect_uri"]).unwrap();
            let state = params["state"].clone();
            tokio::spawn(async move {
                assert_eq!(
                    send_callback(&redirect, "invalid-state", &issuer).await,
                    400
                );
                assert_eq!(
                    send_callback(&redirect, &state, "http://other-issuer").await,
                    400
                );
                assert_eq!(send_callback(&redirect, &state, &issuer).await, 200);
            });
            Ok(())
        }),
    )
    .await
    .unwrap()
    .unwrap();
    let state = manager.snapshot().await.unwrap();
    assert_eq!(state.servers[0].oauth_status, Some("signedIn"));
    assert_eq!(state.servers[0].status, "running");
    assert!(state.servers[0].supports_resources);
    assert!(!serde_json::to_string(&state)
        .unwrap()
        .contains("mock-access"));
    let token_file = std::fs::read_dir(config_path.with_file_name("mcp-oauth"))
        .unwrap()
        .flatten()
        .find(|item| item.path().extension().is_some_and(|ext| ext == "token"))
        .unwrap()
        .path();
    #[cfg(windows)]
    {
        let raw = std::fs::read_to_string(&token_file).unwrap();
        assert!(raw.starts_with("dpapi:v1:") && !raw.contains("mock-refresh"));
    }
    #[cfg(unix)]
    {
        let raw = std::fs::read_to_string(&token_file).unwrap();
        assert!(raw.starts_with("keyring:v1:") && !raw.contains("mock-refresh"));
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&token_file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    manager
        .set_tool_exposure("notes", "notes_lookup", Some(McpToolExposure::Hidden))
        .await
        .unwrap();
    assert!(manager.tool_definitions().await.is_empty());
    manager
        .set_tool_exposure("notes", "notes_lookup", None)
        .await
        .unwrap();
    let reopened = McpManager::new(config_path.clone());
    assert_eq!(
        reopened.tool_definitions().await[0].name,
        "mcp__notes__notes_lookup"
    );
    let read = reopened
        .read_resource("notes", "notes://private")
        .await
        .unwrap();
    assert_eq!(read.contents[0].text.as_deref(), Some("private note"));
    assert!(reopened
        .execute_tool(
            "mcp__notes__notes_lookup",
            json!({"case": "allowed"}),
            CancellationToken::new()
        )
        .await
        .unwrap()
        .is_ok());
    let error = reopened
        .execute_tool(
            "mcp__notes__notes_lookup",
            json!({"case": "denied"}),
            CancellationToken::new(),
        )
        .await
        .unwrap()
        .unwrap_err();
    assert!(error.contains("authorization required") && !error.contains("fake-secret"));
    assert_eq!(
        reopened.snapshot().await.unwrap().servers[0].status,
        "authRequired"
    );
    let mut config = state.config;
    config
        .mcp_servers
        .get_mut("notes")
        .unwrap()
        .oauth
        .as_mut()
        .unwrap()
        .scopes = Some("new-scope".into());
    manager.save_config(config).await.unwrap();
    assert!(!token_file.exists());
    assert!(reopened.tool_definitions().await.is_empty());
    manager.oauth_logout("notes").await.unwrap();
    let observed = server.observed.lock().unwrap();
    assert_eq!(observed.registrations, 1);
    assert_eq!(observed.exchanges, 1);
    assert_eq!(observed.refreshes, 1);
    assert_eq!(observed.calls, ["allowed", "denied"]);
    assert!(observed
        .paths
        .iter()
        .any(|path| path == "/.well-known/openid-configuration/tenant"));
    let _ = std::fs::remove_dir_all(config_path.parent().unwrap());
}

#[tokio::test]
async fn mcp_oauth_checks_audience_pkce_and_discovery_endpoints_before_browser() {
    for (scenario, expected) in [
        ("mismatch", "does not match"),
        ("plain", "S256"),
        ("private", "non-public"),
    ] {
        let server = MockOAuth::new(scenario).await;
        let config = config_file(&server, Some("mock-public-client"));
        let manager = McpManager::new(config.clone());
        let error = manager
            .oauth_login("notes", |_| panic!("unsafe metadata opened the browser"))
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains(expected), "{scenario}: {error}");
        assert_eq!(server.observed.lock().unwrap().exchanges, 0);
        let _ = std::fs::remove_dir_all(config.parent().unwrap());
    }
    let server = MockOAuth::new("fallback").await;
    let config = config_file(&server, Some("mock-public-client"));
    let manager = McpManager::new(config.clone());
    let error = manager
        .oauth_login("notes", |url| {
            let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
            assert_eq!(params["scope"], "metadata");
            assert_eq!(params["client_id"], "mock-public-client");
            Err(pragent_lib::error::AppError::Aborted)
        })
        .await
        .unwrap_err();
    assert!(matches!(error, pragent_lib::error::AppError::Aborted));
    let observed = server.observed.lock().unwrap();
    assert_eq!(observed.registrations, 0);
    assert_eq!(observed.exchanges, 0);
    assert!(observed
        .paths
        .iter()
        .any(|path| path == "/.well-known/oauth-protected-resource/notes/mcp"));
    let _ = std::fs::remove_dir_all(config.parent().unwrap());
}
