//! 免 Key 搜索源适配器：Yahoo、百度、搜狗、Mojeek、Startpage、Mwmbl。
//!
//! 仅使用普通 HTTP 搜索请求；遇到验证码或人机验证页时返回错误，不做挑战求解。
//! 链接只做本地直链/查询参数解码，不额外访问落地页或转发 Cookie。

use super::*;

/// Mwmbl 匿名 API 限制约每秒 1 次；进程内串行并按 1.1s 间隔节流。
const MWMBL_MIN_INTERVAL: std::time::Duration = std::time::Duration::from_millis(1100);

pub(super) async fn search(
    engine: WebSearchEngine,
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    match engine {
        WebSearchEngine::Yahoo => search_yahoo(client, params).await,
        WebSearchEngine::Baidu => search_baidu(client, params).await,
        WebSearchEngine::Sogou => search_sogou(client, params).await,
        WebSearchEngine::Mojeek => search_mojeek(client, params).await,
        WebSearchEngine::Startpage => search_startpage(client, params).await,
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
    let (_, status, html) = fetch_with_redirects(client, url, Some(accept_lang))
        .await
        .map_err(|e| format!("{engine} search failed: {e}"))?;
    if !status.is_success() {
        return Err(format!("{engine} HTTP {status}"));
    }
    Ok(html)
}

// ---------------------------------------------------------------------------
// 本地 URL / 标题 / 摘要解析
// ---------------------------------------------------------------------------

fn decode_entities(raw: &str) -> String {
    decode_html_entities(raw).trim().to_string()
}

fn parse_http_url(raw: &str) -> Option<Url> {
    let url = Url::parse(raw).ok()?;
    (matches!(url.scheme(), "http" | "https") && url.host_str().is_some()).then_some(url)
}

fn join_result_url(raw: &str, base: &str) -> Option<String> {
    let decoded = decode_entities(raw);
    if decoded.is_empty()
        || decoded.starts_with('#')
        || decoded.to_ascii_lowercase().starts_with("javascript:")
    {
        return None;
    }
    let joined = Url::parse(base).ok()?.join(&decoded).ok()?;
    (matches!(joined.scheme(), "http" | "https") && joined.host_str().is_some())
        .then(|| joined.to_string())
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = |b: u8| match b {
                b'0'..=b'9' => Some(b - b'0'),
                b'a'..=b'f' => Some(b - b'a' + 10),
                b'A'..=b'F' => Some(b - b'A' + 10),
                _ => None,
            };
            if let (Some(high), Some(low)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((high << 4) | low);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 读取属性值，如 `<a href="..." mu="...">` 中的 `href` 或 `mu`。
fn attr(attrs: &str, name: &str) -> Option<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r#"(?is)([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))"#,
        )
        .expect("valid regex")
    });
    re.captures_iter(attrs).find_map(|cap| {
        cap[1].eq_ignore_ascii_case(name).then(|| {
            cap.get(2)
                .or_else(|| cap.get(3))
                .or_else(|| cap.get(4))
                .map(|m| m.as_str().to_string())
        })?
    })
}

fn html_title(html: &str) -> String {
    let re = Regex::new(r"(?is)<title\b[^>]*>(.*?)</title>").expect("valid regex");
    re.captures(html)
        .map(|cap| clean_html_inline(&cap[1]))
        .unwrap_or_default()
}

fn snippet_re(classes: &str) -> Regex {
    let pattern = format!(
        r#"(?is)<(?:div|p|span)\b[^>]*class\s*=\s*["'][^"']*(?:{classes})[^"']*["'][^>]*>(.*?)</(?:div|p|span)>"#
    );
    Regex::new(&pattern).expect("valid regex")
}

fn paragraph_re() -> Regex {
    Regex::new(r"(?is)<p\b[^>]*>(.*?)</p>").expect("valid regex")
}

fn first_snippet(tail: &str, patterns: &[&Regex]) -> String {
    for re in patterns {
        if let Some(cap) = re.captures(tail) {
            if let Some(matched) = cap.get(1) {
                let text = clean_html_inline(matched.as_str());
                if !text.is_empty() {
                    return text;
                }
            }
        }
    }
    String::new()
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

struct HeadingEntry {
    url: String,
    title: String,
    attrs: String,
    heading_start: usize,
    body_start: usize,
    body_end: usize,
}

/// 提取 `<h3>` / `<h2>` 标题和内部或包裹它的链接；正文区段到下一个同级标题之前。
fn heading_entries(html: &str, tag: &str) -> Vec<HeadingEntry> {
    let heading_re =
        Regex::new(&format!(r"(?is)<{tag}\b([^>]*)>(.*?)</{tag}>")).expect("valid regex");
    let anchor_re = Regex::new(r#"(?is)<a\b([^>]*)>(.*?)</a>"#).expect("valid regex");
    let anchor_open_re = Regex::new(r#"(?is)<a\b([^>]*)>"#).expect("valid regex");
    let matches: Vec<_> = heading_re.captures_iter(html).take(64).collect();
    let mut entries = Vec::new();
    for (idx, cap) in matches.iter().enumerate() {
        let Some(whole) = cap.get(0) else { continue };
        let inner = cap.get(2).map_or("", |m| m.as_str());
        let (url, title, attrs) = if let Some(anchor) = anchor_re.captures(inner) {
            let attrs = anchor.get(1).map_or("", |m| m.as_str()).to_string();
            let Some(url) = attr(&attrs, "href") else {
                continue;
            };
            let title = clean_html_inline(anchor.get(2).map_or("", |m| m.as_str()));
            (url, title, attrs)
        } else {
            let start = html.ceil_char_boundary(whole.start().saturating_sub(4096));
            let before = &html[start..whole.start()];
            let Some(last) = anchor_open_re.captures_iter(before).last() else {
                continue;
            };
            let Some(tag) = last.get(0) else { continue };
            if before[tag.end()..].to_ascii_lowercase().contains("</a>") {
                continue;
            }
            let attrs = last.get(1).map_or("", |m| m.as_str()).to_string();
            let Some(url) = attr(&attrs, "href") else {
                continue;
            };
            (url, clean_html_inline(inner), attrs)
        };
        if url.trim().is_empty() || title.trim().is_empty() {
            continue;
        }
        let body_start = whole.end();
        let body_end = matches
            .get(idx + 1)
            .and_then(|next| next.get(0))
            .map_or(html.len(), |m| m.start());
        entries.push(HeadingEntry {
            url,
            title,
            attrs,
            heading_start: whole.start(),
            body_start,
            body_end,
        });
    }
    entries
}

fn tail<'a>(html: &'a str, entry: &HeadingEntry) -> &'a str {
    &html[entry.body_start..html.floor_char_boundary(entry.body_end.min(entry.body_start + 6000))]
}

// ---------------------------------------------------------------------------
// Yahoo
// ---------------------------------------------------------------------------

async fn search_yahoo(
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    let query = effective_query_with_domains(params);
    let url = query_url(
        "https://search.yahoo.com/search",
        &[("p", &query), ("ei", "UTF-8")],
    )?;
    let html = fetch_ok_page(client, url, "en-US,en;q=0.9", "Yahoo").await?;
    parse_yahoo_html(&html, params.max_results)
}

fn unwrap_yahoo_url(raw: &str) -> String {
    let decoded = decode_html_entities(raw);
    if let Some((_, rest)) = decoded.split_once("/RU=") {
        let end = rest
            .find("/RK=")
            .or_else(|| rest.find("/RS="))
            .unwrap_or(rest.len());
        let target = percent_decode(&rest[..end]);
        if parse_http_url(&target).is_some() {
            return target;
        }
    }
    decoded.trim().to_string()
}

fn parse_yahoo_html(html: &str, max: usize) -> Result<Vec<SearchResultItem>, String> {
    let lower = html.to_ascii_lowercase();
    if lower.contains("verify you are human")
        || (lower.contains("captcha") && !lower.contains("relsrch") && !lower.contains("algo"))
    {
        return Err("Yahoo returned a browser verification challenge.".to_string());
    }

    let snippet = snippet_re("compText|aAbs|fz-16|Text");
    let paragraph = paragraph_re();
    let mut items = Vec::new();
    for entry in heading_entries(html, "h3") {
        let joined = join_result_url(&entry.url, "https://search.yahoo.com/")
            .unwrap_or_else(|| entry.url.clone());
        let url = unwrap_yahoo_url(&joined);
        let Some(parsed) = parse_http_url(&url) else {
            continue;
        };
        let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
        if host.ends_with("yahoo.com") || host.ends_with("bing.com") {
            continue;
        }
        let snippet = first_snippet(tail(html, &entry), &[&snippet, &paragraph]);
        items.push(make_item("yahoo", entry.title, url, snippet));
        if items.len() >= max {
            break;
        }
    }
    Ok(items)
}

// ---------------------------------------------------------------------------
// Baidu
// ---------------------------------------------------------------------------

async fn search_baidu(
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    let query = effective_query_with_domains(params);
    let rn = params.max_results.clamp(1, 10).to_string();
    let url = query_url(
        "https://www.baidu.com/s",
        &[("wd", &query), ("ie", "utf-8"), ("rn", &rn)],
    )?;
    let html = fetch_ok_page(client, url, "zh-CN,zh;q=0.9,en;q=0.8", "Baidu").await?;
    parse_baidu_html(&html, params.max_results)
}

fn is_baidu_challenge(html: &str) -> bool {
    let lower = html.to_ascii_lowercase();
    let title = html_title(html);
    lower.contains("wappass")
        || lower.contains("seccaptcha")
        || lower.contains("antispider")
        || lower.contains("百度安全验证")
        || lower.contains("安全验证码")
        || lower.contains("请输入验证码")
        || title.contains("验证")
}

fn is_baidu_tracking(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    (host == "baidu.com" || host.ends_with(".baidu.com")) && url.path().starts_with("/link")
}

fn is_baidu_navigation(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    (host == "baidu.com" || host == "www.baidu.com" || host == "m.baidu.com")
        && !url.path().starts_with("/link")
}

fn direct_tracking_target(url: &Url, tracking: fn(&Url) -> bool) -> Option<String> {
    if !tracking(url) {
        return None;
    }
    url.query_pairs().find_map(|(key, value)| {
        (key == "url" && parse_http_url(&value).is_some()).then(|| value.into_owned())
    })
}

fn local_target(raw_url: &str, base: &str, tracking: fn(&Url) -> bool) -> Option<String> {
    let joined = join_result_url(raw_url, base)?;
    let parsed = parse_http_url(&joined)?;
    Some(direct_tracking_target(&parsed, tracking).unwrap_or(joined))
}

fn parse_baidu_html(html: &str, max: usize) -> Result<Vec<SearchResultItem>, String> {
    if is_baidu_challenge(html) {
        return Err("Baidu returned a security verification challenge.".to_string());
    }

    let snippet = snippet_re(
        "cos-row|c-abstract|content-right|c-color-text|c-font-normal|line-clamp|summary-text|cos-text",
    );
    let paragraph = paragraph_re();
    let mut items = Vec::new();
    // 百度把真实网址放在结果容器或链接的 mu 属性中。只在本条标题之前的区间寻找容器。
    let container = Regex::new(r#"(?is)<div\b[^>]*\bc-container\b[^>]*>"#).unwrap();
    let mut previous = 0;
    for entry in heading_entries(html, "h3") {
        let before = &html[previous..entry.heading_start];
        previous = entry.body_start;
        let from_mu = attr(&entry.attrs, "mu")
            .or_else(|| {
                container
                    .find_iter(before)
                    .last()
                    .and_then(|tag| attr(tag.as_str(), "mu"))
            })
            .filter(|raw| parse_http_url(raw).is_some())
            .and_then(|raw| join_result_url(&raw, "https://www.baidu.com/"));
        let target = from_mu
            .or_else(|| local_target(&entry.url, "https://www.baidu.com/", is_baidu_tracking));
        let Some(target) = target else { continue };
        let Some(parsed) = parse_http_url(&target) else {
            continue;
        };
        if is_baidu_navigation(&parsed) {
            continue;
        }
        let snippet = first_snippet(tail(html, &entry), &[&snippet, &paragraph]);
        items.push(make_item("baidu", entry.title, target, snippet));
        if items.len() >= max {
            break;
        }
    }
    Ok(items)
}

// ---------------------------------------------------------------------------
// Sogou
// ---------------------------------------------------------------------------

async fn search_sogou(
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    let query = effective_query_with_domains(params);
    let url = query_url(
        "https://www.sogou.com/web",
        &[("query", &query), ("page", "1"), ("ie", "utf8")],
    )?;
    let html = fetch_ok_page(client, url, "zh-CN,zh;q=0.9,en;q=0.8", "Sogou").await?;
    parse_sogou_html(&html, params.max_results)
}

fn is_sogou_challenge(html: &str) -> bool {
    let lower = html.to_ascii_lowercase();
    let title = html_title(html);
    lower.contains("sourceverifycode")
        || lower.contains("此验证码用于确认")
        || lower.contains("访问过于频繁")
        || lower.contains("请输入验证码")
        || title.contains("搜狗搜索验证")
        || title.contains("安全验证")
}

fn is_sogou_tracking(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    (host == "sogou.com" || host.ends_with(".sogou.com")) && url.path().starts_with("/link")
}

fn is_sogou_navigation(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    (host == "sogou.com" || host == "www.sogou.com" || host == "m.sogou.com")
        && !url.path().starts_with("/link")
}

fn parse_sogou_html(html: &str, max: usize) -> Result<Vec<SearchResultItem>, String> {
    if is_sogou_challenge(html) {
        return Err("Sogou returned a browser verification challenge.".to_string());
    }

    let snippet = snippet_re(r"\bft\b|str_info|text-layout|fz-mid|space-txt|text-lh|str-text");
    let paragraph = paragraph_re();
    let mut items = Vec::new();
    for entry in heading_entries(html, "h3") {
        let Some(target) = local_target(&entry.url, "https://www.sogou.com/", is_sogou_tracking)
        else {
            continue;
        };
        let Some(parsed) = parse_http_url(&target) else {
            continue;
        };
        if is_sogou_navigation(&parsed) {
            continue;
        }
        let snippet = first_snippet(tail(html, &entry), &[&snippet, &paragraph]);
        items.push(make_item("sogou", entry.title, target, snippet));
        if items.len() >= max {
            break;
        }
    }
    Ok(items)
}

// ---------------------------------------------------------------------------
// Mojeek
// ---------------------------------------------------------------------------

async fn search_mojeek(
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    let query = effective_query_with_domains(params);
    let url = query_url("https://www.mojeek.com/search", &[("q", &query)])?;
    let html = fetch_ok_page(client, url, "en-US,en;q=0.9", "Mojeek").await?;
    parse_mojeek_html(&html, params.max_results)
}

fn is_mojeek_challenge(html: &str) -> bool {
    let lower = html.to_ascii_lowercase();
    html_title(html).eq_ignore_ascii_case("captcha")
        || lower.contains("captcha-wrap")
        || lower.contains("javascript is required to complete this challenge")
        || lower.contains("request blocked")
}

fn parse_mojeek_html(html: &str, max: usize) -> Result<Vec<SearchResultItem>, String> {
    if is_mojeek_challenge(html) {
        return Err("Mojeek returned a bot verification challenge.".to_string());
    }

    let snippet = snippet_re(r"\bs\b");
    let paragraph = paragraph_re();
    let mut items = Vec::new();
    for entry in heading_entries(html, "h2") {
        let Some(target) = join_result_url(&entry.url, "https://www.mojeek.com/") else {
            continue;
        };
        let Some(parsed) = parse_http_url(&target) else {
            continue;
        };
        let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
        if host == "mojeek.com" || host.ends_with(".mojeek.com") {
            continue;
        }
        let snippet = first_snippet(tail(html, &entry), &[&snippet, &paragraph]);
        items.push(make_item("mojeek", entry.title, target, snippet));
        if items.len() >= max {
            break;
        }
    }
    Ok(items)
}

// ---------------------------------------------------------------------------
// Startpage
// ---------------------------------------------------------------------------

async fn search_startpage(
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    let query = effective_query_with_domains(params);
    let url = query_url(
        "https://www.startpage.com/sp/search",
        &[("query", &query), ("cat", "web"), ("language", "english")],
    )?;
    let html = fetch_ok_page(client, url, "en-US,en;q=0.9", "Startpage").await?;
    parse_startpage_html(&html, params.max_results)
}

fn is_startpage_challenge(html: &str) -> bool {
    let lower = html.to_ascii_lowercase();
    lower.contains("anubis_challenge")
        || lower.contains("anubis-main")
        || lower.contains("anubis_version")
        || lower.contains("challenge-platform")
        || lower.contains("verify you are human")
}

fn is_startpage_skip_host(host: &str) -> bool {
    host == "startpage.com"
        || host.ends_with(".startpage.com")
        || host == "google.com"
        || host.ends_with(".google.com")
        || host.ends_with(".googleusercontent.com")
}

fn parse_startpage_html(html: &str, max: usize) -> Result<Vec<SearchResultItem>, String> {
    if is_startpage_challenge(html) {
        return Err("Startpage returned a browser verification challenge.".to_string());
    }

    let result_start_re = Regex::new(
        r#"(?is)<div\b[^>]*class\s*=\s*["'][^"']*\bresult\b[^"']*\bcss\b[^"']*["'][^>]*>"#,
    )
    .expect("valid regex");
    let h2_re = Regex::new(r"(?is)<h2\b[^>]*>(.*?)</h2>").expect("valid regex");
    let anchor_re = Regex::new(r#"(?is)<a\b([^>]*)>(.*?)</a>"#).expect("valid regex");
    let paragraph = paragraph_re();
    let starts: Vec<usize> = result_start_re
        .find_iter(html)
        .map(|matched| matched.start())
        .collect();
    let mut items = Vec::new();
    for (idx, &start) in starts.iter().enumerate() {
        let end = starts.get(idx + 1).copied().unwrap_or(html.len());
        let segment = &html[start..end];

        let mut link = None;
        for cap in anchor_re.captures_iter(segment) {
            let Some(raw_href) = cap.get(1).and_then(|m| attr(m.as_str(), "href")) else {
                continue;
            };
            let Some(joined) = join_result_url(&raw_href, "https://www.startpage.com/") else {
                continue;
            };
            let Some(parsed) = parse_http_url(&joined) else {
                continue;
            };
            let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
            if is_startpage_skip_host(&host) {
                continue;
            }
            let text = cap
                .get(2)
                .map_or(String::new(), |m| clean_html_inline(m.as_str()));
            link = Some((joined, text));
            break;
        }
        let Some((url, anchor_text)) = link else {
            continue;
        };
        let heading = h2_re
            .captures(segment)
            .map(|cap| clean_html_inline(&cap[1]))
            .unwrap_or_default();
        let title = if heading.is_empty() {
            anchor_text
        } else {
            heading
        };
        if title.trim().is_empty() {
            continue;
        }
        let snippet = first_snippet(segment, &[&paragraph]);
        items.push(make_item("startpage", title, url, snippet));
        if items.len() >= max {
            break;
        }
    }
    Ok(items)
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
    fn baidu_prefers_the_current_containers_direct_link() {
        let page = r#"<div class="result c-container xpath-log" mu="https://article.juejin.cn/post/123">
            <h3><a href="https://www.baidu.com/link?url=abc">Vue3 响应式原理</a></h3></div>
            <div class="result c-container" mu="https://blog.csdn.net/user/article/details/1">
            <h3><a href="https://www.baidu.com/link?url=def">Rust 所有权</a></h3></div>"#;
        let hits = parse_baidu_html(page, 5).unwrap();
        assert_eq!(hits[0].url, "https://article.juejin.cn/post/123");
        assert_eq!(hits[1].url, "https://blog.csdn.net/user/article/details/1");
    }

    #[test]
    fn long_multibyte_snippet_ends_on_a_character_boundary() {
        let html = format!(
            r#"<h3><a href="https://example.org/">中文</a></h3><p>a{}</p>"#,
            "字".repeat(3000)
        );
        let entries = heading_entries(&html, "h3");
        let snippet = tail(&html, &entries[0]);
        assert!(snippet.len() <= 6000 && snippet.ends_with('字'));
    }

    #[test]
    fn parses_yahoo_html_and_unwraps_redirect_urls() {
        let html = r#"
        <div class="dd algo relsrch">
          <div class="compTitle">
            <a href="https://r.search.yahoo.com/_ylt=x/RV=2/RU=https%3A%2F%2Fdocs.rs%2Ftokio%2Flatest%2Ftokio%2F/RK=2/RS=abc">
              <h3 class="title">Tokio Atlas <b>Docs</b></h3>
            </a>
          </div>
          <div class="compText aAbs"><p>Asynchronous runtime &amp; docs.</p></div>
        </div>
        <div class="dd algo relsrch">
          <div class="compTitle">
            <h3 class="title"><a href="https://r.search.yahoo.com/_ylt=x/RU=https%3A%2F%2Fexample.com%2F%E4%B8%AD%E6%96%87%3Fa%3D1%26b%3D2/RK=2">中文结果</a></h3>
          </div>
          <div class="compText aAbs"><p>摘要 &lt;test&gt;.</p></div>
        </div>
        "#;

        let items = parse_yahoo_html(html, 5).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].title, "Tokio Atlas Docs");
        assert_eq!(items[0].url, "https://docs.rs/tokio/latest/tokio/");
        assert_eq!(items[0].snippet, "Asynchronous runtime & docs.");
        assert_eq!(items[0].source_engine.as_deref(), Some("yahoo"));
        assert_eq!(items[1].title, "中文结果");
        assert_eq!(items[1].url, "https://example.com/中文?a=1&b=2");
        assert_eq!(items[1].snippet, "摘要 <test>.");
        assert!(parse_yahoo_html("<html><body>Verify you are human</body></html>", 5).is_err());
    }

    #[test]
    fn parses_baidu_html_with_mu_direct_link_and_snippets() {
        let html = r#"
        <div id="content_left">
          <div class="result c-container new-pmd">
            <h3 class="t"><a href="http://www.baidu.com/link?url=abc" mu="https://docs.rs/tokio/">Tokio &amp; Docs</a></h3>
            <div class="c-abstract">异步 <em>运行时</em> &amp; 摘要</div>
          </div>
          <div class="result c-container new-pmd">
            <h3 class="t"><a href="https://example.com/guide">第二条</a></h3>
            <span class="content-right_8Zs40">第二条摘要</span>
          </div>
          <div class="result c-container new-pmd">
            <h3 class="t"><a href="https://www.baidu.com/s?wd=internal">站内导航</a></h3>
            <div class="c-abstract">skip</div>
          </div>
        </div>
        "#;

        let items = parse_baidu_html(html, 5).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].title, "Tokio & Docs");
        assert_eq!(items[0].url, "https://docs.rs/tokio/");
        assert_eq!(items[0].snippet, "异步 运行时 & 摘要");
        assert_eq!(items[1].title, "第二条");
        assert_eq!(items[1].url, "https://example.com/guide");
        assert_eq!(items[1].snippet, "第二条摘要");

        let challenge = r#"<html><head><title>安全验证码-独立验证</title></head>
        <body><script src="https://seccaptcha.baidu.com/static/sdk.js"></script></body></html>"#;
        assert!(parse_baidu_html(challenge, 5).is_err());
    }

    #[test]
    fn parses_sogou_html_and_local_direct_redirect_param() {
        let html = r#"
        <div id="main">
          <div class="vrwrap">
            <h3 class="vr-title"><a href="https://example.com/open"> Open-WebSearch </a></h3>
            <div class="str_info"> MCP 服务. </div>
          </div>
          <div class="vrwrap">
            <h3 class="vr-title"><a href="/link?url=https%3A%2F%2Fdocs.example.com%2Fguide"> Docs Guide </a></h3>
            <div class="fz-mid space-txt">项目文档 &amp; 指南</div>
          </div>
          <div class="vrwrap">
            <h3 class="vr-title"><a href="javascript:void(0)">Script</a></h3>
          </div>
        </div>
        "#;

        let items = parse_sogou_html(html, 5).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].title, "Open-WebSearch");
        assert_eq!(items[0].url, "https://example.com/open");
        assert_eq!(items[0].snippet, "MCP 服务.");
        assert_eq!(items[1].title, "Docs Guide");
        assert_eq!(items[1].url, "https://docs.example.com/guide");
        assert_eq!(items[1].snippet, "项目文档 & 指南");

        let opaque = r#"
        <h3 class="vr-title"><a href="/link?url=encrypted-token">Token Result</a></h3>
        <div class="str_info">摘要</div>
        "#;
        let items = parse_sogou_html(opaque, 5).unwrap();
        assert_eq!(
            items[0].url,
            "https://www.sogou.com/link?url=encrypted-token"
        );

        let challenge = r#"<html><body>SourceVerifyCode：abc 此验证码用于确认这些请求是您的正常行为</body></html>"#;
        assert!(parse_sogou_html(challenge, 5).is_err());
    }

    #[test]
    fn parses_mojeek_html_and_rejects_captcha_page() {
        let html = r#"
        <ul class="results-standard">
          <li><h2><a href="https://docs.rs/tokio">Tokio Docs</a></h2>
              <p class="s">Rust runtime &amp; ecosystem.</p></li>
          <li><h2><a href="https://example.com/zh">中文结果</a></h2>
              <p class="s">中文摘要</p></li>
          <li><h2><a href="https://www.mojeek.com/about">Internal</a></h2>
              <p class="s">skip</p></li>
        </ul>
        "#;

        let items = parse_mojeek_html(html, 5).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].title, "Tokio Docs");
        assert_eq!(items[0].url, "https://docs.rs/tokio");
        assert_eq!(items[0].snippet, "Rust runtime & ecosystem.");
        assert_eq!(items[1].title, "中文结果");
        assert_eq!(items[1].snippet, "中文摘要");

        let captcha = r#"<html><head><title>Captcha</title></head>
        <body><div class="captcha-wrap">JavaScript is required to complete this challenge.</div></body></html>"#;
        assert!(parse_mojeek_html(captcha, 5).is_err());
    }

    #[test]
    fn parses_startpage_html_and_rejects_anubis_page() {
        let html = r#"
        <div class="result css-abc">
          <a href="https://docs.rs/tokio/latest/tokio/" class="result-link"></a>
          <h2 class="result-title">Tokio Docs</h2>
          <p class="description">Asynchronous runtime &amp; docs.</p>
        </div>
        <div class="result css-def">
          <a href="https://www.google.com/url?q=x" class="result-link"></a>
          <h2 class="result-title">Google Internal</h2>
          <p>skip</p>
        </div>
        <div class="result css-ghi">
          <a href="https://example.com/guide" class="result-link"></a>
          <h2 class="result-title">Guide</h2>
          <p>中文摘要</p>
        </div>
        "#;

        let items = parse_startpage_html(html, 5).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].title, "Tokio Docs");
        assert_eq!(items[0].url, "https://docs.rs/tokio/latest/tokio/");
        assert_eq!(items[0].snippet, "Asynchronous runtime & docs.");
        assert_eq!(items[1].title, "Guide");
        assert_eq!(items[1].snippet, "中文摘要");

        let challenge = r#"<html><body><script id="anubis_challenge" type="application/json">{"difficulty":4}</script></body></html>"#;
        assert!(parse_startpage_html(challenge, 5).is_err());
    }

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

    #[test]
    fn percent_decode_and_direct_tracking_helpers_work() {
        assert_eq!(percent_decode("%E4%B8%AD%E6%96%87%2Fok"), "中文/ok");
        assert_eq!(
            unwrap_yahoo_url(
                "https://r.search.yahoo.com/x/RU=https%3A%2F%2Fexample.com%2F%3Fa%3D1%26b%3D2/RK=2/RS=x"
            ),
            "https://example.com/?a=1&b=2"
        );
        let url =
            Url::parse("https://www.sogou.com/link?url=https%3A%2F%2Fexample.com%2Fguide").unwrap();
        assert!(is_sogou_tracking(&url));
        assert_eq!(
            direct_tracking_target(&url, is_sogou_tracking).as_deref(),
            Some("https://example.com/guide")
        );
        let opaque = Url::parse("https://www.baidu.com/link?url=encrypted-token").unwrap();
        assert_eq!(direct_tracking_target(&opaque, is_baidu_tracking), None);
    }
}
