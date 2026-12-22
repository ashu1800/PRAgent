mod community;
mod deep;
mod developer;
mod dispatch;
mod keyless;
mod rank;

use dispatch::execute_search_chain;
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use regex::Regex;
use reqwest::header::{ACCEPT, ACCEPT_LANGUAGE, CONTENT_TYPE, LOCATION};
use reqwest::{Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::config::auth::AuthStore;
use crate::config::paths::PiPaths;
use crate::config::settings::{load_settings, WebSearchEngine, WebSearchSettings};
use crate::error::AppResult;
use crate::llm::{ToolDefinition, ToolResultContentPart};

use super::{AgentTool, ToolContext, ToolExecutionOutput};

const DEFAULT_MAX_RESULTS: usize = 6;
const MAX_RESULTS_CAP: usize = 10;
const MAX_QUERY_CHARS: usize = 400;
const DEFAULT_FETCH_CHARS: usize = 24_000;
const MIN_FETCH_CHARS: usize = 500;
const MAX_FETCH_CHARS: usize = 50_000;
const MAX_FETCH_BYTES: usize = 2 * 1024 * 1024;
pub(crate) const MAX_REDIRECTS: usize = 5;
const FETCH_CACHE_TTL_SECS: u64 = 300;
const FETCH_CACHE_MAX_ENTRIES: usize = 32;
const DESKTOP_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResultItem {
    pub title: String,
    pub url: String,
    pub snippet: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_engine: Option<String>,
}

#[derive(Debug, Clone)]
pub struct WebSearchRuntimeConfig {
    pub engine: WebSearchEngine,
    pub fallback_enabled: bool,
    pub timeout_secs: u64,
    pub searxng_url: Option<String>,
    pub proxy_url: Option<String>,
    pub keys: HashMap<String, String>,
}

impl Default for WebSearchRuntimeConfig {
    fn default() -> Self {
        Self {
            engine: WebSearchEngine::Auto,
            fallback_enabled: true,
            timeout_secs: 15,
            searxng_url: None,
            proxy_url: None,
            keys: HashMap::new(),
        }
    }
}

impl WebSearchRuntimeConfig {
    pub fn from_settings_and_auth(
        settings: Option<&WebSearchSettings>,
        auth_store: Option<&AuthStore>,
    ) -> Self {
        let ws = settings.cloned().unwrap_or_default();
        let mut keys = HashMap::new();
        let fallback_store = AuthStore::default();
        let store = auth_store.unwrap_or(&fallback_store);
        for engine in WebSearchEngine::CONFIGURED {
            let engine = engine.as_str();
            if let Some((key, _)) = store.resolve_web_search_key(engine) {
                keys.insert(engine.to_string(), key);
            }
        }
        let searxng_url = ws
            .searxng_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| {
                std::env::var("SEARXNG_URL")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            });
        let proxy_url = ws
            .proxy_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        Self {
            engine: ws.effective_engine(),
            fallback_enabled: ws.is_fallback_enabled(),
            timeout_secs: ws.effective_timeout_secs(),
            searxng_url,
            proxy_url,
            keys,
        }
    }

    pub fn load_default() -> Self {
        let paths = PiPaths::resolve();
        let settings = load_settings(&paths.global_settings_path()).ok();
        let auth_store = AuthStore::load(&paths.auth_path()).ok();
        Self::from_settings_and_auth(
            settings.as_ref().and_then(|s| s.web_search.as_ref()),
            auth_store.as_ref(),
        )
    }

    fn key_for(&self, engine: WebSearchEngine) -> Option<&str> {
        self.keys
            .get(engine.as_str())
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    fn is_configured(&self, engine: WebSearchEngine) -> bool {
        match engine {
            WebSearchEngine::Tavily
            | WebSearchEngine::Bocha
            | WebSearchEngine::Brave
            | WebSearchEngine::Serper
            | WebSearchEngine::Exa => self.key_for(engine).is_some(),
            WebSearchEngine::Searxng => self
                .searxng_url
                .as_deref()
                .is_some_and(|u| !u.trim().is_empty()),
            _ => true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchTestReport {
    pub ok: bool,
    pub used_engine: Option<String>,
    pub engines: Vec<WebSearchEngine>,
    pub low_relevance_warning: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_from: Option<String>,
    pub latency_ms: u64,
    pub result_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sample_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Recency {
    Day,
    Week,
    Month,
    Year,
}

impl Recency {
    fn parse(raw: Option<&str>) -> Result<Option<Self>, String> {
        let Some(v) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        match v.to_ascii_lowercase().as_str() {
            "day" | "1d" | "24h" => Ok(Some(Self::Day)),
            "week" | "1w" | "7d" => Ok(Some(Self::Week)),
            "month" | "1m" | "30d" => Ok(Some(Self::Month)),
            "year" | "1y" | "365d" => Ok(Some(Self::Year)),
            other => Err(format!(
                "Invalid recency `{other}`; expected one of: day, week, month, year."
            )),
        }
    }
}

#[derive(Debug, Clone, Hash)]
struct SearchParams {
    deep: bool,
    query: String,
    engine_override: Option<WebSearchEngine>,
    max_results: usize,
    recency: Option<Recency>,
    include_domains: Vec<String>,
    exclude_domains: Vec<String>,
}

const ENGINE_NAMES: &[&str] = &[
    "auto",
    "bing",
    "duckduckgo",
    "yahoo",
    "baidu",
    "sogou",
    "juejin",
    "csdn",
    "mojeek",
    "startpage",
    "mwmbl",
    "github",
    "github_issues",
    "stackoverflow",
    "crates",
    "npm",
    "pypi",
    "tavily",
    "bocha",
    "brave",
    "serper",
    "exa",
    "searxng",
];

fn parse_engine_str(raw: &str) -> Result<WebSearchEngine, String> {
    let name = raw.trim().to_ascii_lowercase();
    match name.as_str() {
        "ddg" => Ok(WebSearchEngine::DuckDuckGo),
        "google" => Ok(WebSearchEngine::Serper),
        "rustxng" => Ok(WebSearchEngine::Searxng),
        _ => serde_json::from_value(Value::String(name)).map_err(|_| {
            format!(
                "Unsupported search engine `{raw}`. Supported: {}.",
                ENGINE_NAMES.join(", ")
            )
        }),
    }
}

fn normalize_domain_list(val: Option<&Value>) -> Result<Vec<String>, String> {
    let Some(arr) = val else {
        return Ok(Vec::new());
    };
    let items = arr
        .as_array()
        .ok_or_else(|| "Domain filter must be an array of hostnames.".to_string())?;
    let mut out = Vec::new();
    for item in items.iter().take(10) {
        let raw = item
            .as_str()
            .ok_or_else(|| "Domain filter entries must be strings.".to_string())?
            .trim()
            .trim_start_matches("https://")
            .trim_start_matches("http://")
            .trim_matches('/')
            .to_ascii_lowercase();
        if !raw.is_empty() && !out.contains(&raw) {
            out.push(raw);
        }
    }
    Ok(out)
}

fn ok_output(text: String, details: Value) -> ToolExecutionOutput {
    ToolExecutionOutput {
        content: vec![ToolResultContentPart::Text { text }],
        is_error: false,
        details: Some(details),
    }
}

fn err_output(msg: impl Into<String>) -> ToolExecutionOutput {
    ToolExecutionOutput::error(msg)
}

// ---------------------------------------------------------------------------
// SSRF & HTTP Client helpers
// ---------------------------------------------------------------------------

pub fn is_disallowed_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_disallowed_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_disallowed_v4(mapped);
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || is_ipv6_unique_local(v6)
                || is_ipv6_unicast_link_local(v6)
        }
    }
}

fn is_disallowed_v4(v4: Ipv4Addr) -> bool {
    let [a, b, c, _d] = v4.octets();
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_multicast()
        || v4.is_broadcast()
        || a == 0 // 0.0.0.0/8 "this host on this network"
        || (a == 100 && (64..=127).contains(&b)) // CGNAT 100.64.0.0/10
        || (a == 192 && b == 0 && c == 0) // IETF protocol assignments
        || (a == 192 && b == 0 && c == 2) // TEST-NET-1
        || (a == 198 && (b == 18 || b == 19)) // Benchmarking
        || (a == 198 && b == 51 && c == 100) // TEST-NET-2
        || (a == 203 && b == 0 && c == 113) // TEST-NET-3
        || a >= 240
}

fn is_ipv6_unique_local(v6: Ipv6Addr) -> bool {
    (v6.segments()[0] & 0xfe00) == 0xfc00
}

fn is_ipv6_unicast_link_local(v6: Ipv6Addr) -> bool {
    (v6.segments()[0] & 0xffc0) == 0xfe80
}

pub fn validate_public_http_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw.trim()).map_err(|e| format!("Invalid URL `{raw}`: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => {
            return Err(format!(
                "Unsupported URL scheme `{other}`; only http:// and https:// are allowed."
            ))
        }
    }
    let host = parsed
        .host_str()
        .map(|h| h.trim().trim_matches(['[', ']']).to_ascii_lowercase())
        .filter(|h| !h.is_empty())
        .ok_or_else(|| "URL must include a hostname.".to_string())?;

    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
    {
        return Err(format!("Blocked access to local/internal host `{host}`."));
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        if is_disallowed_ip(ip) {
            return Err(format!("Blocked access to private or loopback IP `{ip}`."));
        }
    }
    Ok(parsed)
}

pub(crate) struct PublicWebDns;

impl reqwest::dns::Resolve for PublicWebDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((name.as_str(), 0))
                .await
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?
                .collect();
            if addrs.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "DNS returned no addresses",
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            if let Some(blocked) = addrs.iter().find(|a| is_disallowed_ip(a.ip())) {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!("Blocked private/loopback IP resolution: {}", blocked.ip()),
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

fn build_http_client(
    timeout_secs: u64,
    proxy_url: Option<&str>,
    enforce_public_dns: bool,
) -> Result<Client, String> {
    let mut builder = Client::builder()
        .timeout(Duration::from_secs(timeout_secs.clamp(3, 60)))
        .connect_timeout(Duration::from_secs(timeout_secs.clamp(3, 12)))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(DESKTOP_UA);

    if let Some(proxy) = proxy_url.map(str::trim).filter(|s| !s.is_empty()) {
        let p =
            reqwest::Proxy::all(proxy).map_err(|e| format!("Invalid proxy URL `{proxy}`: {e}"))?;
        builder = builder.proxy(p);
    } else if enforce_public_dns {
        builder = builder.dns_resolver(std::sync::Arc::new(PublicWebDns));
    }

    builder
        .build()
        .map_err(|e| format!("Failed to construct HTTP client: {e}"))
}

// ---------------------------------------------------------------------------
// Engine Chain & Execution
// ---------------------------------------------------------------------------

pub async fn test_web_search(
    cfg: &WebSearchRuntimeConfig,
    query: Option<&str>,
    cancel: CancellationToken,
) -> WebSearchTestReport {
    let started = Instant::now();
    let params = SearchParams {
        deep: false,
        query: query
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(match cfg.engine {
                WebSearchEngine::Baidu
                | WebSearchEngine::Sogou
                | WebSearchEngine::Csdn
                | WebSearchEngine::Juejin => "Rust 编程语言",
                WebSearchEngine::Github => "rust-lang/rust",
                WebSearchEngine::GithubIssues => "repo:tokio-rs/tokio panic",
                WebSearchEngine::Stackoverflow => "rust borrow checker",
                WebSearchEngine::Pypi => "requests",
                WebSearchEngine::Crates => "tokio",
                WebSearchEngine::Npm => "react",
                _ => "Rust programming language",
            })
            .to_string(),
        engine_override: None,
        max_results: 3,
        recency: None,
        include_domains: Vec::new(),
        exclude_domains: Vec::new(),
    };
    match execute_search_chain(&params, cfg, cancel, true).await {
        Ok(outcome) => WebSearchTestReport {
            ok: !outcome.hits.is_empty(),
            engines: outcome.engines,
            low_relevance_warning: rank::weak(&outcome.hits),
            used_engine: Some(outcome.used_engine.as_str().to_string()),
            fallback_from: outcome.fallback_from.map(|e| e.as_str().to_string()),
            latency_ms: started.elapsed().as_millis() as u64,
            result_count: outcome.hits.len(),
            sample_title: outcome.hits.first().map(|r| r.item.title.clone()),
            error: outcome
                .hits
                .is_empty()
                .then(|| "No matching results.".into()),
        },
        Err(err) => WebSearchTestReport {
            ok: false,
            engines: vec![],
            low_relevance_warning: false,
            used_engine: None,
            fallback_from: None,
            latency_ms: started.elapsed().as_millis() as u64,
            result_count: 0,
            sample_title: None,
            error: Some(err),
        },
    }
}

fn effective_query_with_domains(params: &SearchParams) -> String {
    let mut q = params.query.clone();
    if params.include_domains.len() == 1 {
        q = format!("{q} site:{}", params.include_domains[0]);
    } else if params.include_domains.len() > 1 {
        let clause = params
            .include_domains
            .iter()
            .take(5)
            .map(|d| format!("site:{d}"))
            .collect::<Vec<_>>()
            .join(" OR ");
        q = format!("{q} ({clause})");
    }
    for d in &params.exclude_domains {
        q = format!("{q} -site:{d}");
    }
    q
}

async fn run_single_engine(
    engine: WebSearchEngine,
    params: &SearchParams,
    cfg: &WebSearchRuntimeConfig,
) -> Result<Vec<SearchResultItem>, String> {
    let allow_private = engine == WebSearchEngine::Searxng;
    let client = build_http_client(cfg.timeout_secs, cfg.proxy_url.as_deref(), !allow_private)?;

    match engine {
        WebSearchEngine::Auto => Err("auto is a meta engine".into()),
        WebSearchEngine::Yahoo
        | WebSearchEngine::Baidu
        | WebSearchEngine::Sogou
        | WebSearchEngine::Mojeek
        | WebSearchEngine::Mwmbl
        | WebSearchEngine::Startpage => keyless::search(engine, &client, params).await,
        WebSearchEngine::Github
        | WebSearchEngine::GithubIssues
        | WebSearchEngine::Stackoverflow
        | WebSearchEngine::Crates
        | WebSearchEngine::Npm
        | WebSearchEngine::Pypi => developer::search(engine, &client, params).await,
        WebSearchEngine::Tavily => search_tavily(&client, params, cfg).await,
        WebSearchEngine::Bocha => search_bocha(&client, params, cfg).await,
        WebSearchEngine::Brave => search_brave(&client, params, cfg).await,
        WebSearchEngine::Serper => search_serper(&client, params, cfg).await,
        WebSearchEngine::Exa => search_exa(&client, params, cfg).await,
        WebSearchEngine::Searxng => search_searxng(&client, params, cfg).await,
        WebSearchEngine::Bing => search_bing(&client, params).await,
        WebSearchEngine::Juejin | WebSearchEngine::Csdn => {
            community::search(engine, &client, params).await
        }
        WebSearchEngine::DuckDuckGo => search_duckduckgo(&client, params).await,
    }
}

async fn read_bounded_text(resp: reqwest::Response) -> Result<(StatusCode, String), String> {
    use futures::StreamExt;
    let status = resp.status();
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let gzip = resp
        .headers()
        .get(reqwest::header::CONTENT_ENCODING)
        .is_some_and(|v| v == "gzip");
    let mut stream = resp.bytes_stream();
    let mut bytes: Vec<u8> = Vec::new();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|e| format!("Failed reading response body: {e}"))?;
        let remaining = MAX_FETCH_BYTES.saturating_sub(bytes.len());
        if remaining == 0 {
            break;
        }
        if chunk.len() > remaining {
            bytes.extend_from_slice(&chunk[..remaining]);
            break;
        }
        bytes.extend_from_slice(&chunk);
    }
    if gzip {
        use std::io::Read;
        let mut decoded = Vec::new();
        flate2::read::GzDecoder::new(&bytes[..])
            .take(MAX_FETCH_BYTES as u64)
            .read_to_end(&mut decoded)
            .map_err(|e| format!("Failed to decode gzip: {e}"))?;
        bytes = decoded;
    }
    let text = decode_search_text(&content_type, &bytes);
    Ok((status, text))
}

fn decode_search_text(content_type: &str, bytes: &[u8]) -> String {
    static CHARSET: OnceLock<Regex> = OnceLock::new();
    let re = CHARSET.get_or_init(|| Regex::new(r#"(?i)charset\s*=\s*["']?([a-z0-9_-]+)"#).unwrap());
    let encoding = |s: &str| {
        re.captures(s)
            .and_then(|c| encoding_rs::Encoding::for_label(c[1].as_bytes()))
    };
    let enc = encoding(content_type)
        .or_else(|| {
            if content_type.contains("json") {
                return None;
            }
            encoding(&String::from_utf8_lossy(&bytes[..bytes.len().min(2048)]))
        })
        .unwrap_or(encoding_rs::UTF_8);
    enc.decode(bytes).0.into_owned()
}

// ---------------------------------------------------------------------------
// API Search Engines
// ---------------------------------------------------------------------------

async fn search_tavily(
    client: &Client,
    params: &SearchParams,
    cfg: &WebSearchRuntimeConfig,
) -> Result<Vec<SearchResultItem>, String> {
    let key = cfg
        .key_for(WebSearchEngine::Tavily)
        .ok_or_else(|| "Missing Tavily API key.".to_string())?;
    let mut body = json!({
        "api_key": key,
        "query": params.query,
        "max_results": params.max_results,
        "search_depth": "basic",
    });
    if let Some(rec) = params.recency {
        body["time_range"] = json!(match rec {
            Recency::Day => "day",
            Recency::Week => "week",
            Recency::Month => "month",
            Recency::Year => "year",
        });
    }
    if !params.include_domains.is_empty() {
        body["include_domains"] = json!(params.include_domains);
    }
    if !params.exclude_domains.is_empty() {
        body["exclude_domains"] = json!(params.exclude_domains);
    }

    let resp = client
        .post("https://api.tavily.com/search")
        .header(CONTENT_TYPE, "application/json")
        .bearer_auth(key)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Tavily request error: {e}"))?;
    let (status, text) = read_bounded_text(resp).await?;
    if !status.is_success() {
        return Err(format!(
            "Tavily HTTP {status}: {}",
            truncate_chars(&text, 240)
        ));
    }
    let val: Value =
        serde_json::from_str(&text).map_err(|e| format!("Invalid Tavily JSON: {e}"))?;
    parse_tavily_results(&val, params.max_results)
}

pub fn parse_tavily_results(val: &Value, max: usize) -> Result<Vec<SearchResultItem>, String> {
    let arr = val
        .get("results")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Tavily response missing `results` array.".to_string())?;
    Ok(arr
        .iter()
        .filter_map(|item| {
            let url = item.get("url")?.as_str()?.trim().to_string();
            let title = item
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or(&url)
                .trim()
                .to_string();
            let snippet = item
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let published_at = item
                .get("published_date")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            Some(SearchResultItem {
                title,
                url,
                snippet: truncate_chars(&snippet, 500),
                published_at,
                source_engine: Some("tavily".to_string()),
            })
        })
        .take(max)
        .collect())
}

async fn search_bocha(
    client: &Client,
    params: &SearchParams,
    cfg: &WebSearchRuntimeConfig,
) -> Result<Vec<SearchResultItem>, String> {
    let key = cfg
        .key_for(WebSearchEngine::Bocha)
        .ok_or_else(|| "Missing Bocha API key.".to_string())?;
    let freshness = match params.recency {
        Some(Recency::Day) => "oneDay",
        Some(Recency::Week) => "oneWeek",
        Some(Recency::Month) => "oneMonth",
        Some(Recency::Year) => "oneYear",
        None => "noLimit",
    };
    let body = json!({
        "query": effective_query_with_domains(params),
        "count": params.max_results,
        "summary": true,
        "freshness": freshness,
    });
    let resp = client
        .post("https://api.bochaai.com/v1/web-search")
        .header(CONTENT_TYPE, "application/json")
        .bearer_auth(key)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Bocha request error: {e}"))?;
    let (status, text) = read_bounded_text(resp).await?;
    if !status.is_success() {
        return Err(format!(
            "Bocha HTTP {status}: {}",
            truncate_chars(&text, 240)
        ));
    }
    let val: Value = serde_json::from_str(&text).map_err(|e| format!("Invalid Bocha JSON: {e}"))?;
    parse_bocha_results(&val, params.max_results)
}

pub fn parse_bocha_results(val: &Value, max: usize) -> Result<Vec<SearchResultItem>, String> {
    let arr = val
        .pointer("/data/webPages/value")
        .or_else(|| val.pointer("/webPages/value"))
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Bocha response missing `webPages.value` array.".to_string())?;
    Ok(arr
        .iter()
        .filter_map(|item| {
            let url = item.get("url")?.as_str()?.trim().to_string();
            let title = item
                .get("name")
                .or_else(|| item.get("title"))
                .and_then(|v| v.as_str())
                .unwrap_or(&url)
                .trim()
                .to_string();
            let snippet = item
                .get("summary")
                .or_else(|| item.get("snippet"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let published_at = item
                .get("datePublished")
                .or_else(|| item.get("dateLastCrawled"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            Some(SearchResultItem {
                title,
                url,
                snippet: truncate_chars(&snippet, 500),
                published_at,
                source_engine: Some("bocha".to_string()),
            })
        })
        .take(max)
        .collect())
}

async fn search_brave(
    client: &Client,
    params: &SearchParams,
    cfg: &WebSearchRuntimeConfig,
) -> Result<Vec<SearchResultItem>, String> {
    let key = cfg
        .key_for(WebSearchEngine::Brave)
        .ok_or_else(|| "Missing Brave Search API key.".to_string())?;
    let mut url = Url::parse("https://api.search.brave.com/res/v1/web/search")
        .map_err(|e| format!("URL error: {e}"))?;
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("q", &effective_query_with_domains(params));
        qp.append_pair("count", &params.max_results.to_string());
        if let Some(rec) = params.recency {
            qp.append_pair(
                "freshness",
                match rec {
                    Recency::Day => "pd",
                    Recency::Week => "pw",
                    Recency::Month => "pm",
                    Recency::Year => "py",
                },
            );
        }
    }
    let resp = client
        .get(url)
        .header(ACCEPT, "application/json")
        .header("X-Subscription-Token", key)
        .send()
        .await
        .map_err(|e| format!("Brave request error: {e}"))?;
    let (status, text) = read_bounded_text(resp).await?;
    if !status.is_success() {
        return Err(format!(
            "Brave HTTP {status}: {}",
            truncate_chars(&text, 240)
        ));
    }
    let val: Value = serde_json::from_str(&text).map_err(|e| format!("Invalid Brave JSON: {e}"))?;
    parse_brave_results(&val, params.max_results)
}

pub fn parse_brave_results(val: &Value, max: usize) -> Result<Vec<SearchResultItem>, String> {
    let arr = val
        .pointer("/web/results")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Brave response missing `web.results` array.".to_string())?;
    Ok(arr
        .iter()
        .filter_map(|item| {
            let url = item.get("url")?.as_str()?.trim().to_string();
            let title = item
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or(&url)
                .trim()
                .to_string();
            let snippet = item
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let published_at = item
                .get("page_age")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            Some(SearchResultItem {
                title,
                url,
                snippet: truncate_chars(&snippet, 500),
                published_at,
                source_engine: Some("brave".to_string()),
            })
        })
        .take(max)
        .collect())
}

async fn search_serper(
    client: &Client,
    params: &SearchParams,
    cfg: &WebSearchRuntimeConfig,
) -> Result<Vec<SearchResultItem>, String> {
    let key = cfg
        .key_for(WebSearchEngine::Serper)
        .ok_or_else(|| "Missing Serper API key.".to_string())?;
    let mut body = json!({
        "q": effective_query_with_domains(params),
        "num": params.max_results,
    });
    if let Some(rec) = params.recency {
        body["tbs"] = json!(match rec {
            Recency::Day => "qdr:d",
            Recency::Week => "qdr:w",
            Recency::Month => "qdr:m",
            Recency::Year => "qdr:y",
        });
    }
    let resp = client
        .post("https://google.serper.dev/search")
        .header(CONTENT_TYPE, "application/json")
        .header("X-API-KEY", key)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Serper request error: {e}"))?;
    let (status, text) = read_bounded_text(resp).await?;
    if !status.is_success() {
        return Err(format!(
            "Serper HTTP {status}: {}",
            truncate_chars(&text, 240)
        ));
    }
    let val: Value =
        serde_json::from_str(&text).map_err(|e| format!("Invalid Serper JSON: {e}"))?;
    parse_serper_results(&val, params.max_results)
}

pub fn parse_serper_results(val: &Value, max: usize) -> Result<Vec<SearchResultItem>, String> {
    let arr = val
        .get("organic")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Serper response missing `organic` array.".to_string())?;
    Ok(arr
        .iter()
        .filter_map(|item| {
            let url = item.get("link")?.as_str()?.trim().to_string();
            let title = item
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or(&url)
                .trim()
                .to_string();
            let snippet = item
                .get("snippet")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let published_at = item
                .get("date")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            Some(SearchResultItem {
                title,
                url,
                snippet: truncate_chars(&snippet, 500),
                published_at,
                source_engine: Some("serper".to_string()),
            })
        })
        .take(max)
        .collect())
}

async fn search_exa(
    client: &Client,
    params: &SearchParams,
    cfg: &WebSearchRuntimeConfig,
) -> Result<Vec<SearchResultItem>, String> {
    let key = cfg
        .key_for(WebSearchEngine::Exa)
        .ok_or_else(|| "Missing Exa API key.".to_string())?;
    let mut body = json!({
        "query": params.query,
        "numResults": params.max_results,
        "contents": { "highlights": { "maxCharacters": 420 } }
    });
    if !params.include_domains.is_empty() {
        body["includeDomains"] = json!(params.include_domains);
    }
    if !params.exclude_domains.is_empty() {
        body["excludeDomains"] = json!(params.exclude_domains);
    }
    if let Some(rec) = params.recency {
        let days = match rec {
            Recency::Day => 1,
            Recency::Week => 7,
            Recency::Month => 30,
            Recency::Year => 365,
        };
        let cutoff = chrono::Utc::now() - chrono::Duration::days(days);
        body["startPublishedDate"] = json!(cutoff.to_rfc3339());
    }
    let resp = client
        .post("https://api.exa.ai/search")
        .header(CONTENT_TYPE, "application/json")
        .header("x-api-key", key)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Exa request error: {e}"))?;
    let (status, text) = read_bounded_text(resp).await?;
    if !status.is_success() {
        return Err(format!("Exa HTTP {status}: {}", truncate_chars(&text, 240)));
    }
    let val: Value = serde_json::from_str(&text).map_err(|e| format!("Invalid Exa JSON: {e}"))?;
    parse_exa_results(&val, params.max_results)
}

pub fn parse_exa_results(val: &Value, max: usize) -> Result<Vec<SearchResultItem>, String> {
    let arr = val
        .get("results")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Exa response missing `results` array.".to_string())?;
    Ok(arr
        .iter()
        .filter_map(|item| {
            let url = item.get("url")?.as_str()?.trim().to_string();
            let title = item
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or(&url)
                .trim()
                .to_string();
            let highlights = item
                .get("highlights")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|s| s.as_str())
                        .collect::<Vec<_>>()
                        .join(" ... ")
                })
                .filter(|s| !s.trim().is_empty());
            let snippet = highlights
                .or_else(|| {
                    item.get("text")
                        .and_then(|v| v.as_str())
                        .map(|s| s.trim().to_string())
                })
                .unwrap_or_default();
            let published_at = item
                .get("publishedDate")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            Some(SearchResultItem {
                title,
                url,
                snippet: truncate_chars(&snippet, 500),
                published_at,
                source_engine: Some("exa".to_string()),
            })
        })
        .take(max)
        .collect())
}

async fn search_searxng(
    client: &Client,
    params: &SearchParams,
    cfg: &WebSearchRuntimeConfig,
) -> Result<Vec<SearchResultItem>, String> {
    let raw_base = cfg
        .searxng_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Missing SearXNG URL.".to_string())?;
    let base = raw_base.trim_end_matches('/');
    let endpoint = if base.ends_with("/search") {
        base.to_string()
    } else {
        format!("{base}/search")
    };
    let mut url = Url::parse(&endpoint).map_err(|e| format!("Invalid SearXNG URL: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("SearXNG URL must use http:// or https://.".to_string());
    }
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("q", &effective_query_with_domains(params));
        qp.append_pair("format", "json");
        if let Some(rec) = params.recency {
            qp.append_pair(
                "time_range",
                match rec {
                    Recency::Day => "day",
                    Recency::Week => "week",
                    Recency::Month => "month",
                    Recency::Year => "year",
                },
            );
        }
    }
    let mut req = client.get(url).header(ACCEPT, "application/json");
    if let Some(key) = cfg.key_for(WebSearchEngine::Searxng) {
        req = req.bearer_auth(key);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("SearXNG request error: {e}"))?;
    let (status, text) = read_bounded_text(resp).await?;
    if !status.is_success() {
        return Err(format!(
            "SearXNG HTTP {status}: {}",
            truncate_chars(&text, 240)
        ));
    }
    let val: Value =
        serde_json::from_str(&text).map_err(|e| format!("Invalid SearXNG JSON: {e}"))?;
    parse_searxng_results(&val, params.max_results)
}

pub fn parse_searxng_results(val: &Value, max: usize) -> Result<Vec<SearchResultItem>, String> {
    let arr = val
        .get("results")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "SearXNG response missing `results` array.".to_string())?;
    Ok(arr
        .iter()
        .filter_map(|item| {
            let url = item.get("url")?.as_str()?.trim().to_string();
            let title = item
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or(&url)
                .trim()
                .to_string();
            let snippet = item
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let published_at = item
                .get("publishedDate")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            Some(SearchResultItem {
                title,
                url,
                snippet: truncate_chars(&snippet, 500),
                published_at,
                source_engine: Some("searxng".to_string()),
            })
        })
        .take(max)
        .collect())
}

// ---------------------------------------------------------------------------
// Keyless Search Engines (Bing + DuckDuckGo)
// ---------------------------------------------------------------------------

async fn fetch_with_redirects(
    client: &Client,
    initial_url: Url,
    accept_lang: Option<&str>,
) -> Result<(Url, StatusCode, String), String> {
    let mut current = initial_url;
    for _ in 0..=MAX_REDIRECTS {
        let mut req = client.get(current.clone()).header(
            ACCEPT,
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        );
        if let Some(lang) = accept_lang {
            req = req.header(ACCEPT_LANGUAGE, lang);
        }
        let resp = req.send().await.map_err(|e| format!("HTTP error: {e}"))?;
        let status = resp.status();
        if status.is_redirection() {
            let loc = resp
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| format!("Redirect HTTP {status} missing Location header"))?;
            let next = current
                .join(loc)
                .map_err(|e| format!("Invalid redirect URL `{loc}`: {e}"))?;
            validate_public_http_url(next.as_str())?;
            current = next;
            continue;
        }
        let (_, body) = read_bounded_text(resp).await?;
        return Ok((current, status, body));
    }
    Err("Too many redirects.".to_string())
}

async fn search_bing(
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    let q = effective_query_with_domains(params);
    let mut last_err = String::new();
    for base in ["https://www.bing.com/search", "https://cn.bing.com/search"] {
        let mut url = Url::parse(base).map_err(|e| format!("URL error: {e}"))?;
        {
            let mut qp = url.query_pairs_mut();
            qp.append_pair("q", &q);
            qp.append_pair("count", &params.max_results.clamp(5, 10).to_string());
        }
        match fetch_with_redirects(client, url, Some("zh-CN,zh;q=0.9,en;q=0.8")).await {
            Ok((_final_url, status, html)) => {
                if !status.is_success() {
                    last_err = format!("Bing HTTP {status}");
                    continue;
                }
                match parse_bing_html(&html, params.max_results) {
                    Ok(items) if !items.is_empty() => return Ok(items),
                    Ok(_) => last_err = "Bing returned no organic results".to_string(),
                    Err(err) => last_err = err,
                }
            }
            Err(err) => last_err = err,
        }
    }
    Err(if last_err.is_empty() {
        "Bing search failed.".to_string()
    } else {
        last_err
    })
}

pub fn unwrap_bing_redirect_url(raw_href: &str) -> String {
    let decoded = decode_html_entities(raw_href);
    let Ok(parsed) = Url::parse(&decoded) else {
        return decoded;
    };
    if parsed.host_str().is_some_and(|h| h.ends_with("bing.com"))
        && parsed.path().starts_with("/ck/a")
    {
        for (k, v) in parsed.query_pairs() {
            if k == "u" {
                if let Some(b64) = v.strip_prefix("a1") {
                    if let Ok(bytes) = URL_SAFE_NO_PAD.decode(b64.trim_end_matches('=')) {
                        if let Ok(target) = String::from_utf8(bytes) {
                            if target.starts_with("http://") || target.starts_with("https://") {
                                return target;
                            }
                        }
                    }
                }
            }
        }
    }
    decoded
}

pub fn parse_bing_html(html: &str, max: usize) -> Result<Vec<SearchResultItem>, String> {
    let lower = html.to_ascii_lowercase();
    if lower.contains("b_captcha")
        || lower.contains("captcha") && !lower.contains("b_algo")
        || lower.contains("verify you are human")
    {
        return Err("Bing requested a bot verification challenge.".to_string());
    }

    static ALGO_RE: OnceLock<Regex> = OnceLock::new();
    static LINK_RE: OnceLock<Regex> = OnceLock::new();
    static SNIP_P_RE: OnceLock<Regex> = OnceLock::new();
    static SNIP_DIV_RE: OnceLock<Regex> = OnceLock::new();

    let algo_re = ALGO_RE.get_or_init(|| {
        Regex::new(r#"(?is)<li\b[^>]*class\s*=\s*["'][^"']*\bb_algo\b[^"']*["'][^>]*>(.*?)</li>"#)
            .expect("valid regex")
    });
    let link_re = LINK_RE.get_or_init(|| {
        Regex::new(
            r#"(?is)<h2\b[^>]*>.*?<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>(.*?)</a>.*?</h2>"#,
        )
        .expect("valid regex")
    });
    let snip_p_re =
        SNIP_P_RE.get_or_init(|| Regex::new(r#"(?is)<p\b[^>]*>(.*?)</p>"#).expect("valid regex"));
    let snip_div_re = SNIP_DIV_RE.get_or_init(|| {
        Regex::new(
            r#"(?is)<div\b[^>]*class\s*=\s*["'][^"']*\bb_caption\b[^"']*["'][^>]*>(.*?)</div>"#,
        )
        .expect("valid regex")
    });

    let mut items = Vec::new();
    for cap in algo_re.captures_iter(html) {
        let block = &cap[1];
        let Some(link_cap) = link_re.captures(block) else {
            continue;
        };
        let url = unwrap_bing_redirect_url(&link_cap[1]);
        let title = clean_html_inline(&link_cap[2]);
        if url.is_empty() || title.is_empty() {
            continue;
        }
        let snippet = snip_p_re
            .captures(block)
            .map(|c| clean_html_inline(&c[1]))
            .filter(|s| !s.is_empty())
            .or_else(|| {
                snip_div_re
                    .captures(block)
                    .map(|c| clean_html_inline(&c[1]))
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or_default();
        items.push(SearchResultItem {
            title,
            url,
            snippet: truncate_chars(&snippet, 500),
            published_at: None,
            source_engine: Some("bing".to_string()),
        });
        if items.len() >= max {
            break;
        }
    }
    Ok(items)
}

async fn search_duckduckgo(
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    let q = effective_query_with_domains(params);
    let mut last_err = String::new();
    for base in [
        "https://html.duckduckgo.com/html/",
        "https://lite.duckduckgo.com/lite/",
    ] {
        let mut url = Url::parse(base).map_err(|e| format!("URL error: {e}"))?;
        url.query_pairs_mut().append_pair("q", &q);
        match fetch_with_redirects(client, url, Some("en-US,en;q=0.9,zh-CN;q=0.8")).await {
            Ok((_final_url, status, html)) => {
                if status == StatusCode::ACCEPTED || status == StatusCode::FORBIDDEN {
                    last_err = format!("DuckDuckGo challenge HTTP {status}");
                    continue;
                }
                if !status.is_success() {
                    last_err = format!("DuckDuckGo HTTP {status}");
                    continue;
                }
                match parse_duckduckgo_html(&html, params.max_results) {
                    Ok(items) if !items.is_empty() => return Ok(items),
                    Ok(_) => last_err = "DuckDuckGo returned no results".to_string(),
                    Err(err) => last_err = err,
                }
            }
            Err(err) => last_err = err,
        }
    }
    Err(if last_err.is_empty() {
        "DuckDuckGo search failed.".to_string()
    } else {
        last_err
    })
}

pub fn unwrap_ddg_redirect_url(raw_href: &str) -> String {
    let decoded = decode_html_entities(raw_href);
    let normalized = if decoded.starts_with("//") {
        format!("https:{decoded}")
    } else if decoded.starts_with('/') {
        format!("https://duckduckgo.com{decoded}")
    } else {
        decoded.clone()
    };
    if let Ok(parsed) = Url::parse(&normalized) {
        if parsed
            .host_str()
            .is_some_and(|h| h.ends_with("duckduckgo.com"))
            && parsed.path().starts_with("/l/")
        {
            for (k, v) in parsed.query_pairs() {
                if k == "uddg" && (v.starts_with("http://") || v.starts_with("https://")) {
                    return v.into_owned();
                }
            }
        }
    }
    normalized
}

pub fn parse_duckduckgo_html(html: &str, max: usize) -> Result<Vec<SearchResultItem>, String> {
    let lower = html.to_ascii_lowercase();
    if lower.contains("anomaly-modal")
        || lower.contains("challenge-form")
        || lower.contains("bots use duckduckgo")
    {
        return Err("DuckDuckGo returned an anti-bot challenge.".to_string());
    }

    static DDG_HTML_LINK_RE: OnceLock<Regex> = OnceLock::new();
    static DDG_HTML_SNIP_RE: OnceLock<Regex> = OnceLock::new();
    static DDG_LITE_LINK_RE: OnceLock<Regex> = OnceLock::new();
    static DDG_LITE_SNIP_RE: OnceLock<Regex> = OnceLock::new();

    let html_link_re = DDG_HTML_LINK_RE.get_or_init(|| {
        Regex::new(r#"(?is)<a\b[^>]*class\s*=\s*["'][^"']*\bresult__a\b[^"']*["'][^>]*href\s*=\s*["']([^"']+)["'][^>]*>(.*?)</a>"#)
            .expect("valid regex")
    });
    let html_snip_re = DDG_HTML_SNIP_RE.get_or_init(|| {
        Regex::new(r#"(?is)<(?:a|div)\b[^>]*class\s*=\s*["'][^"']*\bresult__snippet\b[^"']*["'][^>]*>(.*?)</(?:a|div)>"#)
            .expect("valid regex")
    });

    let mut items = Vec::new();
    let links: Vec<_> = html_link_re.captures_iter(html).collect();
    if !links.is_empty() {
        let snips: Vec<String> = html_snip_re
            .captures_iter(html)
            .map(|c| clean_html_inline(&c[1]))
            .collect();
        for (idx, cap) in links.iter().enumerate() {
            let url = unwrap_ddg_redirect_url(&cap[1]);
            let title = clean_html_inline(&cap[2]);
            if url.is_empty() || title.is_empty() {
                continue;
            }
            let snippet = snips.get(idx).cloned().unwrap_or_default();
            items.push(SearchResultItem {
                title,
                url,
                snippet: truncate_chars(&snippet, 500),
                published_at: None,
                source_engine: Some("duckduckgo".to_string()),
            });
            if items.len() >= max {
                break;
            }
        }
        return Ok(items);
    }

    // Fallback: DuckDuckGo Lite markup
    let lite_link_re = DDG_LITE_LINK_RE.get_or_init(|| {
        Regex::new(r#"(?is)<a\b[^>]*class\s*=\s*["'][^"']*\bresult-link\b[^"']*["'][^>]*href\s*=\s*["']([^"']+)["'][^>]*>(.*?)</a>"#)
            .expect("valid regex")
    });
    let lite_snip_re = DDG_LITE_SNIP_RE.get_or_init(|| {
        Regex::new(
            r#"(?is)<td\b[^>]*class\s*=\s*["'][^"']*\bresult-snippet\b[^"']*["'][^>]*>(.*?)</td>"#,
        )
        .expect("valid regex")
    });
    let lite_snips: Vec<String> = lite_snip_re
        .captures_iter(html)
        .map(|c| clean_html_inline(&c[1]))
        .collect();
    for (idx, cap) in lite_link_re.captures_iter(html).enumerate() {
        let url = unwrap_ddg_redirect_url(&cap[1]);
        let title = clean_html_inline(&cap[2]);
        if url.is_empty() || title.is_empty() {
            continue;
        }
        let snippet = lite_snips.get(idx).cloned().unwrap_or_default();
        items.push(SearchResultItem {
            title,
            url,
            snippet: truncate_chars(&snippet, 500),
            published_at: None,
            source_engine: Some("duckduckgo".to_string()),
        });
        if items.len() >= max {
            break;
        }
    }
    Ok(items)
}

// ---------------------------------------------------------------------------
// HTML Cleaning, Markdown Extraction & Cache (for web_fetch)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct CachedPage {
    url: String,
    final_url: String,
    title: Option<String>,
    content_type: String,
    text: String,
    cached_at: Instant,
}

static FETCH_CACHE: OnceLock<Mutex<Vec<CachedPage>>> = OnceLock::new();

fn fetch_cache() -> &'static Mutex<Vec<CachedPage>> {
    FETCH_CACHE.get_or_init(|| Mutex::new(Vec::new()))
}

fn get_cached_page(url: &str) -> Option<CachedPage> {
    let mut guard = fetch_cache().lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    guard.retain(|entry| now.duration_since(entry.cached_at).as_secs() < FETCH_CACHE_TTL_SECS);
    guard.iter().find(|entry| entry.url == url).cloned()
}

fn put_cached_page(page: CachedPage) {
    let mut guard = fetch_cache().lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    guard.retain(|entry| {
        entry.url != page.url
            && now.duration_since(entry.cached_at).as_secs() < FETCH_CACHE_TTL_SECS
    });
    if guard.len() >= FETCH_CACHE_MAX_ENTRIES {
        guard.remove(0);
    }
    guard.push(page);
}

pub fn decode_html_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp..];
        if let Some(semi) = after.find(';') {
            if semi <= 12 {
                let entity = &after[1..semi];
                if let Some(decoded) = decode_single_entity(entity) {
                    out.push(decoded);
                    rest = &after[semi + 1..];
                    continue;
                }
            }
        }
        out.push('&');
        rest = &after[1..];
    }
    out.push_str(rest);
    out
}

fn decode_single_entity(entity: &str) -> Option<char> {
    match entity {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" | "#39" | "#x27" => Some('\''),
        "nbsp" => Some(' '),
        "ndash" => Some('–'),
        "mdash" => Some('—'),
        "hellip" => Some('…'),
        "copy" => Some('©'),
        _ => {
            if let Some(hex) = entity
                .strip_prefix("#x")
                .or_else(|| entity.strip_prefix("#X"))
            {
                u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)
            } else if let Some(dec) = entity.strip_prefix('#') {
                dec.parse::<u32>().ok().and_then(char::from_u32)
            } else {
                None
            }
        }
    }
}

fn strip_all_tags(s: &str) -> String {
    static TAG_RE: OnceLock<Regex> = OnceLock::new();
    let tag_re = TAG_RE.get_or_init(|| Regex::new(r"(?is)<[^>]+>").expect("valid regex"));
    tag_re.replace_all(s, "").into_owned()
}

fn clean_html_inline(s: &str) -> String {
    let text = decode_html_entities(&strip_all_tags(s));
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn extract_readable_from_html(html: &str) -> (Option<String>, String) {
    static TITLE_RE: OnceLock<Regex> = OnceLock::new();
    static NOISE_RES: OnceLock<Vec<Regex>> = OnceLock::new();
    static CHROME_RES: OnceLock<Vec<Regex>> = OnceLock::new();
    static MAIN_RE: OnceLock<Regex> = OnceLock::new();
    static ARTICLE_RE: OnceLock<Regex> = OnceLock::new();
    static BODY_RE: OnceLock<Regex> = OnceLock::new();
    static PRE_RE: OnceLock<Regex> = OnceLock::new();
    static HEADING_RE: OnceLock<Regex> = OnceLock::new();
    static LINK_RE: OnceLock<Regex> = OnceLock::new();
    static LI_RE: OnceLock<Regex> = OnceLock::new();
    static BLOCK_BREAK_RE: OnceLock<Regex> = OnceLock::new();

    let title = TITLE_RE
        .get_or_init(|| Regex::new(r"(?is)<title\b[^>]*>(.*?)</title>").expect("valid regex"))
        .captures(html)
        .map(|c| clean_html_inline(&c[1]))
        .filter(|t| !t.is_empty());

    let noise_res = NOISE_RES.get_or_init(|| {
        ["script", "style", "noscript", "svg", "template", "iframe"]
            .into_iter()
            .map(|tag| {
                Regex::new(&format!(r"(?is)<{tag}\b[^>]*>.*?</{tag}>")).expect("valid regex")
            })
            .collect()
    });
    let mut denoised = html.to_string();
    for re in noise_res {
        denoised = re.replace_all(&denoised, "\n").into_owned();
    }

    let chrome_res = CHROME_RES.get_or_init(|| {
        ["nav", "footer", "header", "aside"]
            .into_iter()
            .map(|tag| {
                Regex::new(&format!(r"(?is)<{tag}\b[^>]*>.*?</{tag}>")).expect("valid regex")
            })
            .collect()
    });
    let strip_chrome = |input: &str| -> String {
        let mut out = input.to_string();
        for re in chrome_res {
            out = re.replace_all(&out, "\n").into_owned();
        }
        out
    };

    let select_region = |re: &Regex| -> Option<String> {
        let mut best: Option<String> = None;
        for cap in re.captures_iter(&denoised) {
            let chunk = strip_chrome(&cap[1]);
            let plain_len = clean_html_inline(&chunk).chars().count();
            if plain_len >= 180
                && best
                    .as_ref()
                    .is_none_or(|b| clean_html_inline(b).chars().count() < plain_len)
            {
                best = Some(chunk);
            }
        }
        best
    };

    let region = select_region(
        MAIN_RE.get_or_init(|| Regex::new(r"(?is)<main\b[^>]*>(.*?)</main>").expect("valid regex")),
    )
    .or_else(|| {
        select_region(ARTICLE_RE.get_or_init(|| {
            Regex::new(r"(?is)<article\b[^>]*>(.*?)</article>").expect("valid regex")
        }))
    })
    .unwrap_or_else(|| {
        let body = BODY_RE
            .get_or_init(|| Regex::new(r"(?is)<body\b[^>]*>(.*?)</body>").expect("valid regex"))
            .captures(&denoised)
            .map(|c| c[1].to_string())
            .unwrap_or_else(|| denoised.clone());
        strip_chrome(&body)
    });

    static HTML_TAG_NAME_RE: OnceLock<Regex> = OnceLock::new();
    let html_tag_name_re = HTML_TAG_NAME_RE.get_or_init(|| {
        Regex::new(r"(?is)</?[a-z][a-z0-9:_-]*(?:\s[^>]*)?>").expect("valid regex")
    });
    let safe_region = region.replace(['\u{E000}', '\u{E001}'], "");
    let mut pre_blocks: Vec<String> = Vec::new();
    let with_pre = PRE_RE
        .get_or_init(|| Regex::new(r"(?is)<pre\b[^>]*>(.*?)</pre>").expect("valid regex"))
        .replace_all(&safe_region, |caps: &regex::Captures<'_>| {
            let stripped = html_tag_name_re.replace_all(&caps[1], "");
            let inner = decode_html_entities(&stripped);
            let idx = pre_blocks.len();
            pre_blocks.push(format!("\n```\n{}\n```\n", inner.trim()));
            format!("\u{E000}PRAGENT_PRE_{idx}\u{E001}")
        });

    let with_headings = HEADING_RE
        .get_or_init(|| Regex::new(r"(?is)<h([1-6])\b[^>]*>(.*?)</h[1-6]>").expect("valid regex"))
        .replace_all(&with_pre, |caps: &regex::Captures<'_>| {
            let level = caps[1].parse::<usize>().unwrap_or(2).clamp(1, 6);
            let text = clean_html_inline(&caps[2]);
            if text.is_empty() {
                String::new()
            } else {
                format!("\n\n{} {}\n\n", "#".repeat(level), text)
            }
        });

    let with_links = LINK_RE
        .get_or_init(|| {
            Regex::new(r#"(?is)<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>(.*?)</a>"#)
                .expect("valid regex")
        })
        .replace_all(&with_headings, |caps: &regex::Captures<'_>| {
            let href = decode_html_entities(caps[1].trim());
            let label = clean_html_inline(&caps[2]);
            if label.is_empty() {
                String::new()
            } else if href.starts_with("http://") || href.starts_with("https://") {
                format!("[{label}]({href})")
            } else {
                label
            }
        });

    let with_lists = LI_RE
        .get_or_init(|| Regex::new(r"(?is)<li\b[^>]*>(.*?)</li>").expect("valid regex"))
        .replace_all(&with_links, |caps: &regex::Captures<'_>| {
            let text = clean_html_inline(&caps[1]);
            if text.is_empty() {
                String::new()
            } else {
                format!("\n- {text}")
            }
        });

    let with_breaks = BLOCK_BREAK_RE
        .get_or_init(|| {
            Regex::new(r"(?is)<br\b[^>]*/?>|</?(?:p|div|section|blockquote|tr|table|ul|ol|dl|dt|dd)\b[^>]*>")
                .expect("valid regex")
        })
        .replace_all(&with_lists, "\n");

    let mut raw_plain = decode_html_entities(&strip_all_tags(&with_breaks));
    for (idx, block) in pre_blocks.into_iter().enumerate() {
        let token = format!("\u{E000}PRAGENT_PRE_{idx}\u{E001}");
        raw_plain = raw_plain.replace(&token, &block);
    }
    let mut lines = Vec::new();
    let mut blank_run = 0usize;
    for line in raw_plain.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            blank_run += 1;
            if blank_run <= 1 && !lines.is_empty() {
                lines.push(String::new());
            }
        } else {
            blank_run = 0;
            lines.push(trimmed.to_string());
        }
    }
    while lines.last().is_some_and(String::is_empty) {
        lines.pop();
    }
    (title, lines.join("\n"))
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    let count = input.chars().count();
    if count <= max_chars {
        return input.to_string();
    }
    let mut end = 0;
    for (idx, ch) in input.char_indices().take(max_chars) {
        end = idx + ch.len_utf8();
    }
    format!("{}…", input[..end].trim_end())
}

fn slice_chars(input: &str, offset: usize, max_chars: usize) -> (String, usize, usize, bool) {
    let total = input.chars().count();
    if offset >= total {
        return (String::new(), total, total, false);
    }
    let start_byte = input
        .char_indices()
        .nth(offset)
        .map(|(i, _)| i)
        .unwrap_or(input.len());
    let tail = &input[start_byte..];
    let remaining = total - offset;
    let take_chars = remaining.min(max_chars);
    let end_byte = tail
        .char_indices()
        .nth(take_chars)
        .map(|(i, _)| i)
        .unwrap_or(tail.len());
    let next_offset = offset + take_chars;
    (
        tail[..end_byte].to_string(),
        total,
        next_offset,
        next_offset < total,
    )
}

async fn load_page(
    raw_url: &str,
    raw_html: bool,
    cfg: &WebSearchRuntimeConfig,
    cancel: CancellationToken,
    scope: Option<&SearchParams>,
) -> Result<CachedPage, String> {
    let initial_url = validate_public_http_url(raw_url)?;
    let allowed = |url: &Url| {
        scope.is_none_or(|p| {
            rank::allows(url.host_str().unwrap_or_default(), p)
                && url.username().is_empty()
                && url.password().is_none()
        })
    };
    if !allowed(&initial_url) {
        return Err("Outside search domain filters".into());
    }
    let cache_key = format!("{}|raw={raw_html}", initial_url.as_str());
    let cached = get_cached_page(&cache_key)
        .filter(|page| Url::parse(&page.final_url).is_ok_and(|u| allowed(&u)));

    let page = if let Some(hit) = cached {
        hit
    } else {
        let client = build_http_client(cfg.timeout_secs, cfg.proxy_url.as_deref(), true)?;
        let mut current = initial_url;
        let mut fetched_opt = None;

        for _ in 0..=MAX_REDIRECTS {
            if cancel.is_cancelled() {
                return Err("Cancelled.".to_string());
            }
            let send_fut = client
                .get(current.clone())
                .header(
                    ACCEPT,
                    "text/markdown, text/html;q=0.9, text/plain;q=0.8, application/json;q=0.8",
                )
                .header(ACCEPT_LANGUAGE, "zh-CN,zh;q=0.9,en;q=0.8")
                .send();
            let resp = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err("Cancelled.".to_string()),
                r = send_fut => r.map_err(|e| format!("Fetch failed for `{current}`: {e}"))?,
            };
            let status = resp.status();
            if status.is_redirection() {
                let loc = resp
                    .headers()
                    .get(LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| format!("Redirect HTTP {status} missing Location header"))?;
                let next = current
                    .join(loc)
                    .map_err(|e| format!("Invalid redirect URL `{loc}`: {e}"))?;
                validate_public_http_url(next.as_str())?;
                if !allowed(&next) {
                    return Err("Redirect outside search domain filters".into());
                }
                current = next;
                continue;
            }
            if !status.is_success() {
                return Err(format!("HTTP {status} when fetching `{current}`."));
            }
            let content_type = resp
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("text/plain")
                .split(';')
                .next()
                .unwrap_or("text/plain")
                .trim()
                .to_ascii_lowercase();

            let is_supported = content_type.starts_with("text/")
                || content_type.contains("json")
                || content_type.contains("xml")
                || content_type.contains("javascript")
                || content_type.contains("xhtml");
            if !is_supported {
                return Err(format!(
                    "Unsupported binary/non-text content type `{content_type}` at `{current}`."
                ));
            }

            let mut bytes = Vec::new();
            let mut stream = resp.bytes_stream();
            use futures::StreamExt;
            while let Some(chunk_res) = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err("Cancelled.".to_string()),
                next = stream.next() => next,
            } {
                let chunk = chunk_res.map_err(|e| format!("Stream read error: {e}"))?;
                let remaining = MAX_FETCH_BYTES.saturating_sub(bytes.len());
                if remaining == 0 {
                    break;
                }
                if chunk.len() > remaining {
                    bytes.extend_from_slice(&chunk[..remaining]);
                    break;
                }
                bytes.extend_from_slice(&chunk);
            }

            let raw_text = String::from_utf8_lossy(&bytes).into_owned();
            let (title, extracted) = if !raw_html && content_type.contains("html") {
                extract_readable_from_html(&raw_text)
            } else {
                (None, raw_text)
            };

            let built = CachedPage {
                url: cache_key.clone(),
                final_url: current.to_string(),
                title,
                content_type,
                text: extracted,
                cached_at: Instant::now(),
            };
            put_cached_page(built.clone());
            fetched_opt = Some(built);
            break;
        }

        fetched_opt.ok_or_else(|| "Too many redirects.".to_string())?
    };

    Ok(page)
}

async fn execute_fetch(
    raw_url: &str,
    max_chars: usize,
    offset: usize,
    raw_html: bool,
    cfg: &WebSearchRuntimeConfig,
    cancel: CancellationToken,
) -> Result<(String, Value), String> {
    let page = load_page(raw_url, raw_html, cfg, cancel, None).await?;
    let (slice, total_chars, next_offset, has_more) = slice_chars(&page.text, offset, max_chars);
    let title_attr = page
        .title
        .as_deref()
        .map(|t| format!(" title=\"{}\"", t.replace('"', "'")))
        .unwrap_or_default();
    let pagination_note = if has_more {
        format!(
            "\n\n[Truncated: showing chars {offset}..{next_offset} of {total_chars}. Call `web_fetch` with offset={next_offset} to read more.]"
        )
    } else {
        String::new()
    };

    let text = format!(
        "<web_content url=\"{}\"{title_attr} content_type=\"{}\" chars=\"{total_chars}\">\n{slice}\n</web_content>{pagination_note}",
        page.final_url, page.content_type
    );
    let details = json!({
        "webFetch": {
            "url": page.final_url,
            "title": page.title,
            "contentType": page.content_type,
            "totalChars": total_chars,
            "returnedChars": slice.chars().count(),
            "offset": offset,
            "nextOffset": has_more.then_some(next_offset),
            "truncated": has_more,
        }
    });
    Ok((text, details))
}

// ---------------------------------------------------------------------------
// AgentTool Implementations
// ---------------------------------------------------------------------------

pub struct WebSearchTool;

#[async_trait]
impl AgentTool for WebSearchTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "web_search".to_string(),
            description: "Search the public web for up-to-date information, documentation, error messages, or external references. Auto routes by language and developer intent and fuses ranked results. Returns titles, URLs, and snippets; follow up with `web_fetch` to read a specific page in full.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Search query string (1–400 characters)."
                    },
                    "engine": {
                        "type": "string",
                        "enum": ENGINE_NAMES,
                        "description": "Optional override. Omit for configured default. github searches repositories, github_issues searches issues, pypi expects an exact package name. juejin and csdn are domain-scoped web searches."
                    },
                    "deep": {
                        "type": "boolean",
                        "description": "Optional deeper search. May query additional sources and read up to three public result pages to improve snippets and rerank locally. Default false."
                    },
                    "max_results": {
                        "type": "integer",
                        "description": "Maximum results to return (1–10, default 6)."
                    },
                    "recency": {
                        "type": "string",
                        "enum": ["day", "week", "month", "year"],
                        "description": "Optional freshness filter."
                    },
                    "include_domains": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Optional list of hostnames to restrict results to (e.g. [\"docs.rs\", \"github.com\"])."
                    },
                    "exclude_domains": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Optional list of hostnames to exclude."
                    }
                },
                "required": ["query"]
            }),
        }
    }

    async fn execute(
        &self,
        args: Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        let query = match args.get("query").and_then(|v| v.as_str()) {
            Some(q) if !q.trim().is_empty() => q.trim().to_string(),
            _ => return Ok(err_output("`query` must be a non-empty string.")),
        };
        if query.chars().count() > MAX_QUERY_CHARS {
            return Ok(err_output(format!(
                "`query` exceeds {MAX_QUERY_CHARS} characters."
            )));
        }
        let engine_override = match args.get("engine").and_then(|v| v.as_str()) {
            Some(raw) if !raw.trim().is_empty() => match parse_engine_str(raw) {
                Ok(e) => Some(e),
                Err(e) => return Ok(err_output(e)),
            },
            _ => None,
        };
        let max_results = args
            .get("max_results")
            .and_then(|v| v.as_u64())
            .map(|n| (n as usize).clamp(1, MAX_RESULTS_CAP))
            .unwrap_or(DEFAULT_MAX_RESULTS);
        let recency = match Recency::parse(args.get("recency").and_then(|v| v.as_str())) {
            Ok(r) => r,
            Err(e) => return Ok(err_output(e)),
        };
        let include_domains = match normalize_domain_list(args.get("include_domains")) {
            Ok(d) => d,
            Err(e) => return Ok(err_output(e)),
        };
        let exclude_domains = match normalize_domain_list(args.get("exclude_domains")) {
            Ok(d) => d,
            Err(e) => return Ok(err_output(e)),
        };

        let cfg = ctx
            .web_search
            .clone()
            .unwrap_or_else(WebSearchRuntimeConfig::load_default);
        let params = SearchParams {
            deep: args.get("deep").and_then(Value::as_bool).unwrap_or(false),
            query: query.clone(),
            engine_override,
            max_results,
            recency,
            include_domains,
            exclude_domains,
        };

        match execute_search_chain(&params, &cfg, cancel, false).await {
            Ok(outcome) => {
                let engine_name = outcome.used_engine.as_str();
                let fallback_note = outcome
                    .fallback_from
                    .map(|f| format!(" (fallback from {})", f.as_str()))
                    .unwrap_or_default();
                let low_relevance_warning = rank::weak(&outcome.hits);
                let results = outcome.hits.iter().map(|h| &h.item).collect::<Vec<_>>();
                let sources = outcome
                    .engines
                    .iter()
                    .map(|e| e.as_str())
                    .collect::<Vec<_>>()
                    .join(", ");
                let sources = if sources.is_empty() {
                    engine_name
                } else {
                    &sources
                };
                let cache_note = if outcome.cached { " (cached)" } else { "" };
                let mut lines = vec![format!(
                    "Search engine: {sources}{fallback_note}{cache_note} · {} result(s) for \"{}\"\n",
                    results.len(),
                    query
                )];
                if low_relevance_warning {
                    lines.push(
                        "[Warning: Low query match. Try a more specific query or another source.]\n"
                            .to_string(),
                    );
                }
                if results.is_empty() {
                    lines.push("No matching results found.".to_string());
                } else {
                    for (i, item) in results.iter().enumerate() {
                        let date_part = item
                            .published_at
                            .as_deref()
                            .map(|d| format!(" ({d})"))
                            .unwrap_or_default();
                        lines.push(format!(
                            "{}. [{}]({}){date_part}",
                            i + 1,
                            item.title,
                            item.url
                        ));
                        lines.push(format!("   URL: {}", item.url));
                        if !item.snippet.is_empty() {
                            lines.push(format!("   {}", item.snippet));
                        }
                        lines.push(String::new());
                    }
                }
                let details = json!({
                    "webSearch": {
                        "query": query,
                        "engine": engine_name,
                        "fallbackFrom": outcome.fallback_from.map(|f| f.as_str()),
                        "lowRelevanceWarning": low_relevance_warning,
                        "engines": outcome.engines,
                        "attemptedEngines": outcome.attempted,
                        "cached": outcome.cached,
                        "deep": params.deep,
                        "results": results,
                        "ranking": outcome.hits.iter().map(|h| json!({"sources": h.sources, "score":h.score, "coverage":h.coverage})).collect::<Vec<_>>(),
                    }
                });
                Ok(ok_output(lines.join("\n").trim_end().to_string(), details))
            }
            Err(err) => Ok(err_output(err)),
        }
    }
}

pub struct WebFetchTool;

#[async_trait]
impl AgentTool for WebFetchTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "web_fetch".to_string(),
            description: "Fetch a public http:// or https:// web page or text/JSON/Markdown document and extract clean readable content. Blocks localhost and private network addresses. Supports `offset` and `max_chars` pagination for long pages.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "url": {
                        "type": "string",
                        "description": "Public http:// or https:// URL to fetch."
                    },
                    "max_chars": {
                        "type": "integer",
                        "description": "Maximum characters to return (500–50000, default 24000)."
                    },
                    "offset": {
                        "type": "integer",
                        "description": "Zero-based character offset for reading subsequent sections (default 0)."
                    },
                    "raw_html": {
                        "type": "boolean",
                        "description": "Set true only when raw HTML markup is specifically needed (default false)."
                    }
                },
                "required": ["url"]
            }),
        }
    }

    async fn execute(
        &self,
        args: Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        let Some(raw_url) = args
            .get("url")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Ok(err_output("`url` must be a non-empty string."));
        };
        let max_chars = args
            .get("max_chars")
            .and_then(|v| v.as_u64())
            .map(|n| (n as usize).clamp(MIN_FETCH_CHARS, MAX_FETCH_CHARS))
            .unwrap_or(DEFAULT_FETCH_CHARS);
        let offset = args
            .get("offset")
            .and_then(|v| v.as_u64())
            .map(|n| n as usize)
            .unwrap_or(0);
        let raw_html = args
            .get("raw_html")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let cfg = ctx
            .web_search
            .clone()
            .unwrap_or_else(WebSearchRuntimeConfig::load_default);

        match execute_fetch(raw_url, max_chars, offset, raw_html, &cfg, cancel).await {
            Ok((text, details)) => Ok(ok_output(text, details)),
            Err(err) => Ok(err_output(err)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_public_urls_and_blocks_private_targets() {
        assert!(validate_public_http_url("https://docs.rs/reqwest").is_ok());
        assert!(validate_public_http_url("file:///etc/passwd").is_err());
        assert!(validate_public_http_url("http://localhost:8080/api").is_err());
        assert!(validate_public_http_url("http://127.0.0.1:3000").is_err());
        assert!(validate_public_http_url("http://169.254.169.254/latest/meta-data").is_err());
        assert!(validate_public_http_url("http://192.168.1.1/").is_err());
        assert!(validate_public_http_url("http://10.0.0.5/").is_err());
        assert!(validate_public_http_url("http://[::1]:8080/").is_err());
        assert!(is_disallowed_ip("::ffff:127.0.0.1".parse().unwrap()));
        assert!(!is_disallowed_ip("8.8.8.8".parse().unwrap()));
    }

    #[test]
    fn parses_bing_html_and_unwraps_ck_redirect() {
        let b64 = URL_SAFE_NO_PAD.encode("https://docs.rs/tokio/latest/tokio/");
        let html = format!(
            r#"
            <ol id="b_results">
              <li class="b_algo">
                <h2><a href="https://www.bing.com/ck/a?!&&p=123&u=a1{b64}&ntb=1">Tokio &amp; Docs</a></h2>
                <div class="b_caption"><p>Asynchronous runtime for &lt;Rust&gt;.</p></div>
              </li>
            </ol>
            "#
        );
        let results = parse_bing_html(&html, 5).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].title, "Tokio & Docs");
        assert_eq!(results[0].url, "https://docs.rs/tokio/latest/tokio/");
        assert_eq!(results[0].snippet, "Asynchronous runtime for <Rust>.");
    }

    #[test]
    fn parses_duckduckgo_html_and_detects_challenge() {
        let html = r#"
        <div class="result">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Frust-lang.org%2F&rut=abc">Rust Language</a>
          <a class="result__snippet">Empowering everyone to build reliable software.</a>
        </div>
        "#;
        let items = parse_duckduckgo_html(html, 5).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].url, "https://rust-lang.org/");
        assert_eq!(items[0].title, "Rust Language");

        let challenge = r#"<form id="challenge-form" class="anomaly-modal">Verify</form>"#;
        assert!(parse_duckduckgo_html(challenge, 5).is_err());
    }

    #[test]
    fn parses_api_engine_payloads_uniformly() {
        let tavily = json!({
            "results": [{ "title": "T1", "url": "https://a.com", "content": "Snippet T", "published_date": "2026-01-01" }]
        });
        assert_eq!(parse_tavily_results(&tavily, 5).unwrap()[0].title, "T1");

        let bocha = json!({
            "data": { "webPages": { "value": [{ "name": "B1", "url": "https://b.com", "summary": "中文摘要" }] } }
        });
        assert_eq!(
            parse_bocha_results(&bocha, 5).unwrap()[0].snippet,
            "中文摘要"
        );

        let brave = json!({
            "web": { "results": [{ "title": "Br1", "url": "https://c.com", "description": "Brave desc" }] }
        });
        assert_eq!(parse_brave_results(&brave, 5).unwrap()[0].title, "Br1");

        let serper = json!({
            "organic": [{ "title": "S1", "link": "https://d.com", "snippet": "Google snip" }]
        });
        assert_eq!(
            parse_serper_results(&serper, 5).unwrap()[0].url,
            "https://d.com"
        );

        let exa = json!({
            "results": [{ "title": "E1", "url": "https://e.com", "highlights": ["First highlight"] }]
        });
        assert_eq!(
            parse_exa_results(&exa, 5).unwrap()[0].snippet,
            "First highlight"
        );

        let searxng = json!({
            "results": [{ "title": "X1", "url": "https://f.com", "content": "Meta result" }]
        });
        assert_eq!(parse_searxng_results(&searxng, 5).unwrap()[0].title, "X1");
    }

    #[test]
    fn extracts_clean_markdown_from_html_and_strips_noise() {
        let html = r#"
        <html>
          <head><title>Example &amp; Guide</title><style>.hidden{display:none}</style></head>
          <body>
            <nav><a href="/home">Home</a></nav>
            <main>
              <h1>Getting Started</h1>
              <p>Install via <a href="https://crates.io/crates/reqwest">reqwest</a>.</p>
              <pre><code>cargo add reqwest</code></pre>
              <ul><li>Item one</li><li>Item two</li></ul>
            </main>
            <script>console.log("secret noise");</script>
            <footer>Copyright 2026</footer>
          </body>
        </html>
        "#;
        let (title, md) = extract_readable_from_html(html);
        assert_eq!(title.as_deref(), Some("Example & Guide"));
        assert!(md.contains("# Getting Started"), "md: {md}");
        assert!(
            md.contains("[reqwest](https://crates.io/crates/reqwest)"),
            "md: {md}"
        );
        assert!(md.contains("cargo add reqwest"), "md: {md}");
        assert!(md.contains("- Item one"), "md: {md}");
        assert!(!md.contains("secret noise"));
        assert!(!md.contains("Copyright 2026"));
    }

    #[test]
    fn engine_names_match_settings_and_tool_schema() {
        for &name in ENGINE_NAMES {
            let engine = parse_engine_str(name).unwrap();
            assert_eq!(engine.as_str(), name);
            assert_eq!(json!(engine), name);
        }
    }

    #[tokio::test]
    async fn web_fetch_rejects_private_loopback_and_web_search_queries_local_searxng() {
        let ctx = ToolContext::default();
        let blocked = WebFetchTool
            .execute(
                json!({ "url": "http://127.0.0.1:9999/secret" }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(blocked.is_error);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut buf = [0u8; 2048];
            let _ = stream.read(&mut buf).await;
            let body = serde_json::json!({
                "results": [{
                    "title": "Local SearXNG Result",
                    "url": "https://docs.rs/reqwest/latest/reqwest/",
                    "content": "Async HTTP client for Rust."
                }]
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes()).await;
        });

        let ws_ctx = ToolContext {
            web_search: Some(WebSearchRuntimeConfig {
                engine: WebSearchEngine::Searxng,
                fallback_enabled: false,
                searxng_url: Some(format!("http://{addr}")),
                ..Default::default()
            }),
            ..Default::default()
        };
        let out = WebSearchTool
            .execute(
                json!({ "query": "reqwest docs" }),
                &ws_ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!out.is_error, "{:?}", out.content);
        let details = out.details.unwrap();
        assert_eq!(details["webSearch"]["engine"], "searxng");
        assert_eq!(
            details["webSearch"]["results"][0]["title"],
            "Local SearXNG Result"
        );
        server.await.unwrap();
        assert_eq!(details["webSearch"]["cached"], false);
        assert_eq!(details["webSearch"]["engines"], json!(["searxng"]));
        let cached = WebSearchTool
            .execute(
                json!({"query":"reqwest docs"}),
                &ws_ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(cached.details.unwrap()["webSearch"]["cached"], true);
        let probe = test_web_search(
            ws_ctx.web_search.as_ref().unwrap(),
            Some("reqwest docs"),
            CancellationToken::new(),
        )
        .await;
        assert!(!probe.ok);
        let different = WebSearchTool
            .execute(
                json!({"query":"reqwest docs", "exclude_domains":["docs.rs"]}),
                &ws_ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(different.is_error);
    }

    #[test]
    fn domain_query_supports_multiple_include_domains_and_pre_preserves_generics() {
        let params = SearchParams {
            deep: false,
            query: "axum middleware".to_string(),
            engine_override: None,
            max_results: 5,
            recency: None,
            include_domains: vec!["docs.rs".to_string(), "github.com".to_string()],
            exclude_domains: vec!["spam.example".to_string()],
        };
        assert_eq!(
            effective_query_with_domains(&params),
            "axum middleware (site:docs.rs OR site:github.com) -site:spam.example"
        );

        let html = r#"<html><body><main><p>Use error downcasting carefully in Rust libraries.</p><p>Example method call below:</p><pre><code class="language-rust">root.downcast_ref::&lt;DataStoreError&gt;()</code></pre><p>Notice how generic types stay intact when converted to readable Markdown.</p></main></body></html>"#;
        let (_title, md) = extract_readable_from_html(html);
        assert!(
            md.contains("root.downcast_ref::<DataStoreError>()"),
            "unexpected markdown: {md}"
        );
    }

    #[test]
    fn decodes_search_html_using_declared_chinese_encoding() {
        let (bytes, _, _) = encoding_rs::GBK.encode("中文网页");
        assert_eq!(
            decode_search_text("text/html;charset=gbk", &bytes),
            "中文网页"
        );
    }

    #[tokio::test]
    #[ignore = "需要连接公开搜索服务"]
    async fn live_repository_search() {
        let ctx = ToolContext {
            web_search: Some(WebSearchRuntimeConfig::default()),
            ..Default::default()
        };
        let args = json!({
            "query":"github ddgs searxng open source metasearch result ranking fusion parallel search engines",
            "include_domains":["github.com"], "max_results":5
        });
        let out = WebSearchTool
            .execute(args, &ctx, CancellationToken::new())
            .await
            .unwrap();
        println!("{:?}", out.content);
        let results = out.details.as_ref().unwrap()["webSearch"]["results"]
            .as_array()
            .unwrap();
        assert!(results.iter().all(|item| item["url"]
            .as_str()
            .is_some_and(|url| url.starts_with("https://github.com/")
                && url.trim_end_matches('/').split('/').count() >= 5)));
        assert!(results.iter().any(|item| ["ddgs", "searxng", "metasearch"]
            .iter()
            .any(|word| item.to_string().to_lowercase().contains(word))));
    }

    #[tokio::test]
    #[ignore = "需要连接公开搜索服务"]
    async fn live_chinese_and_deep_search() {
        let ctx = ToolContext {
            web_search: Some(WebSearchRuntimeConfig::default()),
            ..Default::default()
        };
        for (args, domain) in [
            (
                json!({"query":"有没有优秀的WebSearch开源项目", "max_results":4}),
                "",
            ),
            (json!({"query":"Rust 编程语言", "max_results":3}), ""),
            (
                json!({"query":"Vue3 响应式原理", "engine":"juejin"}),
                "juejin.cn",
            ),
            (json!({"query":"Rust 所有权", "engine":"csdn"}), "csdn.net"),
            (
                json!({"query":"tokio", "engine":"crates", "deep":true,"max_results":1}),
                "crates.io",
            ),
        ] {
            let out = WebSearchTool
                .execute(args.clone(), &ctx, CancellationToken::new())
                .await
                .unwrap();
            let details = out.details.unwrap();
            let hits = details["webSearch"]["results"].as_array().unwrap();
            println!(
                "{}: {:?}",
                args,
                hits.iter().map(|hit| &hit["title"]).collect::<Vec<_>>()
            );
            assert!(!hits.is_empty());
            if args["query"].as_str().unwrap().contains("WebSearch") {
                assert!(hits.iter().any(|hit| hit["sourceEngine"] == "github"));
            }
            if !domain.is_empty() {
                for hit in hits {
                    let url = Url::parse(hit["url"].as_str().unwrap()).unwrap();
                    let host = url.host_str().unwrap();
                    assert!(host == domain || host.ends_with(&format!(".{domain}")));
                }
            }
        }
    }

    #[tokio::test]
    #[ignore = "需要连接公开搜索服务"]
    async fn live_keyless_sources() {
        use futures::{stream, StreamExt};
        use WebSearchEngine::*;
        let cases = [
            (Baidu, "Rust 编程语言"),
            (Sogou, "Rust 编程语言"),
            (Yahoo, "tokio rust"),
            (Mojeek, "tokio rust"),
            (Startpage, "tokio rust"),
            (Mwmbl, "rust"),
            (GithubIssues, "repo:tokio-rs/tokio panic"),
            (Stackoverflow, "rust borrow checker"),
            (Npm, "react"),
            (Crates, "tokio"),
            (Pypi, "requests"),
        ];
        let reports = stream::iter(cases)
            .map(|(engine, query)| async move {
                let cfg = WebSearchRuntimeConfig {
                    engine,
                    fallback_enabled: false,
                    timeout_secs: 8,
                    ..Default::default()
                };
                let report = test_web_search(&cfg, Some(query), CancellationToken::new()).await;
                println!(
                    "{engine:?} {} ms, {} results, {:?}",
                    report.latency_ms,
                    report.result_count,
                    report.sample_title.or(report.error)
                );
                (engine, report.ok)
            })
            .buffer_unordered(3)
            .collect::<Vec<_>>()
            .await;
        assert!(reports
            .iter()
            .any(|(engine, ok)| matches!(engine, Npm | Crates | Pypi) && *ok));
        assert!(reports.iter().any(|(engine, ok)| matches!(
            engine,
            Baidu | Sogou | Mojeek | Yahoo | Startpage | Mwmbl
        ) && *ok));
    }

    #[test]
    fn disallowed_v4_blocks_entire_zero_slash_8() {
        assert!(is_disallowed_v4(Ipv4Addr::new(0, 0, 0, 0)));
        assert!(is_disallowed_v4(Ipv4Addr::new(0, 1, 2, 3)));
        assert!(!is_disallowed_v4(Ipv4Addr::new(1, 1, 1, 1)));
    }
}
