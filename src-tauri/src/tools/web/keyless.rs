//! 免 Key 通用搜索源适配器：Mwmbl。
//!
//! 仅使用公开匿名 API；不做验证码或人机验证绕过，不额外访问落地页或转发 Cookie。

use super::*;

/// Mwmbl 匿名 API 限制约每秒 1 次；进程内串行并按 1.1s 间隔节流。
const MWMBL_MIN_INTERVAL: std::time::Duration = std::time::Duration::from_millis(1100);

pub(super) async fn search(
    engine: WebSearchEngine,
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    match engine {
        WebSearchEngine::Mwmbl => search_mwmbl(client, params).await,
        other => Err(format!(
            "Unsupported keyless search engine `{}`.",
            other.as_str()
        )),
    }
}

fn query_url(base: &str, pairs: &[(&str, &str)]) -> Result<Url, String> {
    let mut url = Url::parse(base).map_err(|e| format!("Invalid search URL `{base}`: {e}"))?;
    {
        let mut query = url.query_pairs_mut();
        for (key, value) in pairs {
            query.append_pair(key, value);
        }
    }
    Ok(url)
}

async fn fetch_ok_page(
    client: &Client,
    url: Url,
    accept_lang: &str,
    engine: &str,
) -> Result<String, String> {
    let (_, status, body) = fetch_with_redirects(client, url, Some(accept_lang))
        .await
        .map_err(|e| format!("{engine} search failed: {e}"))?;
    if !status.is_success() {
        return Err(format!("{engine} HTTP {status}"));
    }
    Ok(body)
}

fn make_item(engine: &str, title: String, url: String, snippet: String) -> SearchResultItem {
    SearchResultItem {
        title,
        url,
        snippet: truncate_chars(&snippet, 500),
        published_at: None,
        source_engine: Some(engine.to_string()),
    }
}

// ---------------------------------------------------------------------------
// Mwmbl
// ---------------------------------------------------------------------------

async fn acquire_mwmbl_slot() -> tokio::sync::MutexGuard<'static, Option<std::time::Instant>> {
    static GATE: OnceLock<tokio::sync::Mutex<Option<std::time::Instant>>> = OnceLock::new();
    let gate = GATE.get_or_init(|| tokio::sync::Mutex::new(None));
    let mut guard = gate.lock().await;
    let now = std::time::Instant::now();
    if let Some(last) = *guard {
        let next = last + MWMBL_MIN_INTERVAL;
        if next > now {
            tokio::time::sleep(next - now).await;
        }
    }
    *guard = Some(std::time::Instant::now());
    guard
}

async fn search_mwmbl(
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    let query = effective_query_with_domains(params);
    let url = query_url("https://mwmbl.org/api/v1/search/", &[("s", &query)])?;
    let _slot = acquire_mwmbl_slot().await;
    let body = fetch_ok_page(client, url, "en-US,en;q=0.9,zh-CN;q=0.8", "Mwmbl").await?;
    parse_mwmbl_json(&body, params.max_results)
}

fn mwmbl_segments(value: Option<&serde_json::Value>) -> String {
    let Some(parts) = value.and_then(|v| v.as_array()) else {
        return String::new();
    };
    let joined: String = parts
        .iter()
        .filter_map(|part| part.get("value").and_then(|v| v.as_str()))
        .collect();
    joined.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn parse_mwmbl_json(body: &str, max: usize) -> Result<Vec<SearchResultItem>, String> {
    let value: serde_json::Value =
        serde_json::from_str(body).map_err(|e| format!("Invalid Mwmbl JSON: {e}"))?;
    let arr = value
        .as_array()
        .ok_or_else(|| "Mwmbl response was not a JSON array.".to_string())?;
    Ok(arr
        .iter()
        .filter_map(|item| {
            let url = item
                .get("url")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            let title = mwmbl_segments(item.get("title"));
            let title = if title.is_empty() {
                url.to_string()
            } else {
                title
            };
            let snippet = mwmbl_segments(item.get("extract"));
            Some(make_item("mwmbl", title, url.to_string(), snippet))
        })
        .take(max)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_mwmbl_json_and_handles_empty_extract() {
        let body = r#"[
          {"url":"http://tokio.rs","title":[{"value":"Tokio","is_bold":true},{"value":" - asynchronous runtime","is_bold":false}],"extract":[{"value":"Rust 异步 ","is_bold":false},{"value":"运行时","is_bold":true}]},
          {"url":"https://example.com","title":[{"value":"Example","is_bold":false}],"extract":[]}
        ]"#;

        let items = parse_mwmbl_json(body, 5).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].title, "Tokio - asynchronous runtime");
        assert_eq!(items[0].snippet, "Rust 异步 运行时");
        assert_eq!(items[0].source_engine.as_deref(), Some("mwmbl"));
        assert_eq!(items[1].snippet, "");
        assert!(parse_mwmbl_json("not json", 5).is_err());
        assert_eq!(parse_mwmbl_json(body, 1).unwrap().len(), 1);
    }
}
