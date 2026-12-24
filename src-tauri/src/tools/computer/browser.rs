//! 轻量级本地浏览器标签页桥接（Chrome / Edge CDP HTTP API）。
//! 仅连接 `127.0.0.1:<port>` 回环调试端口，无额外 Node / Playwright 依赖。

use std::time::Duration;

use serde_json::{json, Value};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_JSON_RESPONSE: usize = 512 * 1024;

async fn read_json(mut response: reqwest::Response) -> Result<Value, String> {
    if !response.status().is_success() {
        return Err(format!(
            "Browser CDP request failed: HTTP {}",
            response.status()
        ));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
        if chunk.len() > MAX_JSON_RESPONSE.saturating_sub(body.len()) {
            return Err("Browser CDP response is too large".into());
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|e| format!("Invalid CDP JSON response: {e}"))
}

fn parse_port(params: &Value) -> Result<u16, String> {
    let Some(port) = params.get("port").filter(|port| !port.is_null()) else {
        return Ok(9222);
    };
    let raw = port.as_u64().ok_or("Expected a numeric CDP port")?;
    if !(1024..=65535).contains(&raw) {
        return Err(format!("Invalid CDP port {raw}; expected 1024..=65535"));
    }
    Ok(raw as u16)
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
        .map_err(|e| format!("browser CDP client error: {e}"))
}

fn hint(port: u16) -> String {
    format!(
        "Cannot connect to Chrome/Edge remote debugging at http://127.0.0.1:{port}. Launch browser with --remote-debugging-port={port}, or control the browser window via cua.getApp('chrome')."
    )
}

/// 分发本地 CDP 标签页操作。`method` 为 `browser_tabs` / `browser_open_tab` /
/// `browser_activate_tab` / `browser_close_tab`。
pub(super) fn cdp_dispatch(
    method: &str,
    params: &Value,
    rt_handle: Option<&tokio::runtime::Handle>,
) -> Result<Value, String> {
    let Some(handle) = rt_handle else {
        return Err("Async runtime handle unavailable for browser CDP".into());
    };
    let port = parse_port(params)?;
    let base = format!("http://127.0.0.1:{port}");
    handle.block_on(async {
        let http = client()?;
        match method {
            "browser_tabs" => {
                let resp = http
                    .get(format!("{base}/json/list"))
                    .send()
                    .await
                    .map_err(|_| hint(port))?;
                let list = read_json(resp).await?;
                let list = list.as_array().ok_or("Expected a CDP tab list")?;
                let tabs: Vec<Value> = list
                    .iter()
                    .filter(|t| t["type"] == "page")
                    .map(|t| {
                        json!({
                            "id": t["id"],
                            "title": t["title"],
                            "url": t["url"],
                        })
                    })
                    .collect();
                Ok(json!({ "port": port, "count": tabs.len(), "tabs": tabs }))
            }
            "browser_open_tab" => {
                let raw_url = params["url"].as_str().unwrap_or_default().trim();
                let parsed = url::Url::parse(raw_url)
                    .map_err(|e| format!("Invalid URL '{raw_url}': {e}"))?;
                if !matches!(parsed.scheme(), "http" | "https") {
                    return Err(format!(
                        "Unsupported URL scheme '{}' for browser tab",
                        parsed.scheme()
                    ));
                }
                let encoded = url::form_urlencoded::byte_serialize(parsed.as_str().as_bytes())
                    .collect::<String>();
                let resp = http
                    .put(format!("{base}/json/new?{encoded}"))
                    .send()
                    .await
                    .map_err(|_| hint(port))?;
                let tab = read_json(resp).await?;
                Ok(json!({ "id": tab["id"], "title": tab["title"], "url": tab["url"] }))
            }
            "browser_activate_tab" => {
                let id = params["id"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| {
                        !s.is_empty()
                            && s.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                    })
                    .ok_or("browser_activate_tab requires a valid tab id")?;
                let resp = http
                    .get(format!("{base}/json/activate/{id}"))
                    .send()
                    .await
                    .map_err(|_| hint(port))?;
                if !resp.status().is_success() {
                    return Err(format!("CDP /json/activate failed: HTTP {}", resp.status()));
                }
                Ok(json!({ "ok": true, "id": id }))
            }
            "browser_close_tab" => {
                let id = params["id"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| {
                        !s.is_empty()
                            && s.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                    })
                    .ok_or("browser_close_tab requires a valid tab id")?;
                let resp = http
                    .get(format!("{base}/json/close/{id}"))
                    .send()
                    .await
                    .map_err(|_| hint(port))?;
                if !resp.status().is_success() {
                    return Err(format!("CDP /json/close failed: HTTP {}", resp.status()));
                }
                Ok(json!({ "ok": true, "id": id }))
            }
            other => Err(format!("unknown browser CDP method: {other}")),
        }
    })
}
