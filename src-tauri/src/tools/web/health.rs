use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::config::paths::PiPaths;
use crate::error::AppResult;

const MAX_ERROR_CHARS: usize = 240;
const MAX_LATENCY_MS: u64 = 10 * 60 * 1000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchEngineHealth {
    pub engine: String,
    pub attempts: u64,
    pub successes: u64,
    pub failures: u64,
    pub consecutive_failures: u32,
    pub average_latency_ms: u64,
    pub last_latency_ms: Option<u64>,
    pub last_error: Option<String>,
    pub last_used_at: Option<i64>,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct EngineStats {
    attempts: u64,
    successes: u64,
    failures: u64,
    consecutive_failures: u32,
    average_latency_ms: u64,
    last_latency_ms: Option<u64>,
    last_error: Option<String>,
    last_used_at: Option<i64>,
}

impl EngineStats {
    fn record(&mut self, success: bool, latency_ms: u64, error: Option<&str>) {
        let latency_ms = latency_ms.min(MAX_LATENCY_MS);
        self.attempts = self.attempts.saturating_add(1);
        self.last_latency_ms = Some(latency_ms);
        self.average_latency_ms = self
            .average_latency_ms
            .saturating_mul(self.attempts - 1)
            .saturating_add(latency_ms)
            / self.attempts;
        self.last_used_at = Some(now_millis());
        if success {
            self.successes = self.successes.saturating_add(1);
            self.consecutive_failures = 0;
            self.last_error = None;
        } else {
            self.failures = self.failures.saturating_add(1);
            self.consecutive_failures = self.consecutive_failures.saturating_add(1);
            self.last_error = error.map(sanitize_error).filter(|text| !text.is_empty());
        }
    }

    fn status(&self) -> &'static str {
        if self.attempts == 0 {
            return "unknown";
        }
        if self.consecutive_failures >= 2 || self.successes.saturating_mul(2) < self.attempts {
            return "failing";
        }
        if self.failures > 0 && self.successes.saturating_mul(5) < self.attempts.saturating_mul(4) {
            return "degraded";
        }
        "healthy"
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct HealthFile {
    version: u8,
    engines: BTreeMap<String, EngineStats>,
}

#[derive(Debug, Default)]
struct HealthStore {
    engines: BTreeMap<String, EngineStats>,
}

impl HealthStore {
    fn record(&mut self, engine: &str, success: bool, latency_ms: u64, error: Option<&str>) {
        let engine = engine.trim().to_ascii_lowercase();
        if engine.is_empty() || engine == "auto" {
            return;
        }
        self.engines
            .entry(engine)
            .or_default()
            .record(success, latency_ms, error);
    }

    fn snapshot(&self) -> Vec<SearchEngineHealth> {
        self.engines
            .iter()
            .map(|(engine, stats)| SearchEngineHealth {
                engine: engine.clone(),
                attempts: stats.attempts,
                successes: stats.successes,
                failures: stats.failures,
                consecutive_failures: stats.consecutive_failures,
                average_latency_ms: stats.average_latency_ms,
                last_latency_ms: stats.last_latency_ms,
                last_error: stats.last_error.clone(),
                last_used_at: stats.last_used_at,
                status: stats.status().to_string(),
            })
            .collect()
    }

    fn file(&self) -> HealthFile {
        HealthFile {
            version: 1,
            engines: self.engines.clone(),
        }
    }
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

fn sanitize_error(error: &str) -> String {
    let flattened: String = error
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let redacted = redact_urls(&flattened);
    let trimmed = strip_http_response_body(&redacted);
    trimmed
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(MAX_ERROR_CHARS)
        .collect::<String>()
        .trim()
        .to_string()
}

/// Removes URL credentials, query strings, and fragments from error text so proxy or API keys
/// echoed by transport errors are never persisted in the health file or shown in the UI.
fn redact_urls(text: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;
    while cursor < text.len() {
        let next = ["http://", "https://"]
            .iter()
            .filter_map(|scheme| {
                lower[cursor..]
                    .find(scheme)
                    .map(|relative| (cursor + relative, scheme.len()))
            })
            .min_by_key(|(start, _)| *start);
        let Some((start, scheme_len)) = next else {
            out.push_str(&text[cursor..]);
            break;
        };
        out.push_str(&text[cursor..start]);
        let mut end = start + scheme_len;
        while end < text.len() {
            let Some(ch) = text[end..].chars().next() else {
                break;
            };
            if ch.is_whitespace() || matches!(ch, '`' | '\'' | '"' | ')' | ']' | '}' | '<' | '>') {
                break;
            }
            end += ch.len_utf8();
        }
        out.push_str(&redact_one_url(&text[start..end]));
        cursor = end;
    }
    out
}

fn redact_one_url(raw: &str) -> String {
    let Ok(mut url) = url::Url::parse(raw) else {
        return "[redacted-url]".to_string();
    };
    let _ = url.set_username("");
    let _ = url.set_password(None);
    url.set_query(None);
    url.set_fragment(None);
    url.to_string()
}

/// Drops HTTP response bodies attached as `HTTP 401: <body>` to keep only the error category.
fn strip_http_response_body(text: &str) -> &str {
    let bytes = text.as_bytes();
    let mut search = 0usize;
    while let Some(relative) = text[search..].find("HTTP ") {
        let pos = search + relative + 5;
        let digits = bytes[pos..]
            .iter()
            .take_while(|byte| byte.is_ascii_digit())
            .count();
        if digits == 3 && text[pos + digits..].starts_with(':') {
            return &text[..pos + digits];
        }
        search = pos;
        if search >= text.len() {
            break;
        }
    }
    text
}

fn health_path() -> PathBuf {
    PiPaths::resolve().agent_dir.join("web-search-health.json")
}

fn store() -> &'static Mutex<HealthStore> {
    static STORE: OnceLock<Mutex<HealthStore>> = OnceLock::new();
    STORE.get_or_init(|| {
        let loaded = std::fs::read(health_path())
            .ok()
            .and_then(|bytes| serde_json::from_slice::<HealthFile>(&bytes).ok())
            .unwrap_or_default();
        Mutex::new(HealthStore {
            engines: loaded.engines,
        })
    })
}

pub(super) fn record_engine(engine: &str, success: bool, latency_ms: u64, error: Option<&str>) {
    let mut guard = store().lock().unwrap_or_else(|e| e.into_inner());
    guard.record(engine, success, latency_ms, error);
    if cfg!(test) {
        return;
    }
    match serde_json::to_vec_pretty(&guard.file()) {
        Ok(bytes) => {
            if let Err(error) = crate::config::write_file_atomic_private(&health_path(), &bytes) {
                eprintln!("failed to persist web search health: {error}");
            }
        }
        Err(error) => eprintln!("failed to encode web search health: {error}"),
    }
}

pub(super) fn snapshot() -> Vec<SearchEngineHealth> {
    store().lock().unwrap_or_else(|e| e.into_inner()).snapshot()
}

pub(super) fn reset() -> AppResult<()> {
    let mut guard = store().lock().unwrap_or_else(|e| e.into_inner());
    guard.engines.clear();
    if !cfg!(test) {
        let bytes = serde_json::to_vec_pretty(&guard.file())
            .map_err(|error| crate::error::AppError::Internal(error.to_string()))?;
        crate::config::write_file_atomic_private(&health_path(), &bytes)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_success_rate_latency_and_status() {
        let mut store = HealthStore::default();
        store.record("mwmbl", true, 100, None);
        store.record("mwmbl", false, 300, Some("challenge\nHTTP 202"));
        let entry = &store.snapshot()[0];
        assert_eq!(entry.engine, "mwmbl");
        assert_eq!((entry.attempts, entry.successes, entry.failures), (2, 1, 1));
        assert_eq!(entry.average_latency_ms, 200);
        assert_eq!(entry.last_latency_ms, Some(300));
        assert_eq!(entry.status, "degraded");
        assert!(entry.last_error.as_deref().unwrap().contains("challenge"));

        store.record("mwmbl", false, 500, Some("timeout"));
        let entry = &store.snapshot()[0];
        assert_eq!(entry.consecutive_failures, 2);
        assert_eq!(entry.status, "failing");
        store.record("mwmbl", true, 100, None);
        let entry = &store.snapshot()[0];
        assert_eq!(entry.consecutive_failures, 0);
        assert_eq!(entry.last_error, None);
        assert_eq!(entry.status, "degraded");
        for _ in 0..6 {
            store.record("mwmbl", true, 100, None);
        }
        assert_eq!(store.snapshot()[0].status, "healthy");
        assert!(store.file().engines.contains_key("mwmbl"));
    }

    #[test]
    fn ignores_auto_and_empty_engine_names() {
        let mut store = HealthStore::default();
        store.record("", true, 1, None);
        store.record("auto", true, 1, None);
        assert!(store.snapshot().is_empty());
    }

    #[test]
    fn truncates_and_sanitizes_error_text() {
        let mut store = HealthStore::default();
        store.record(
            "github",
            false,
            10,
            Some(&format!("a\nb{}", "x".repeat(400))),
        );
        let error = store.snapshot()[0].last_error.clone().unwrap();
        assert!(!error.contains('\n'));
        assert!(error.chars().count() <= MAX_ERROR_CHARS);
    }

    #[test]
    fn redacts_url_credentials_queries_and_http_response_bodies() {
        let proxy = sanitize_error(
            "proxy error for http://user:secret@proxy.example:8080/path?token=abc#frag",
        );
        assert!(!proxy.contains("user"), "{proxy}");
        assert!(!proxy.contains("secret"), "{proxy}");
        assert!(!proxy.contains("token"), "{proxy}");
        assert!(!proxy.contains("frag"), "{proxy}");
        assert!(proxy.contains("proxy.example:8080"), "{proxy}");

        let body = sanitize_error("Tavily HTTP 401: {\"api_key\":\"leaked\"}");
        assert_eq!(body, "Tavily HTTP 401");

        let invalid = sanitize_error("Invalid proxy URL `http://user:pass@bad host`: error");
        assert!(!invalid.contains("pass"), "{invalid}");
    }
}
