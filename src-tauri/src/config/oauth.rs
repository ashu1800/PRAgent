use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::config::auth::{is_usable_secret, AuthCredential, AuthStore};
use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthLoginParams {
    pub provider_id: String,
    pub auth_url: String,
    pub token_url: String,
    pub client_id: String,
    #[serde(default)]
    pub client_secret: Option<String>,
    #[serde(default)]
    pub scopes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthLoginResult {
    pub provider: String,
    pub expires_at: Option<i64>,
    pub has_refresh_token: bool,
}

pub fn generate_pkce_verifier() -> String {
    let raw = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    URL_SAFE_NO_PAD.encode(raw.as_bytes())
}

pub fn compute_s256_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

fn validate_oauth_endpoint_url(raw: &str, label: &str) -> AppResult<reqwest::Url> {
    let url = reqwest::Url::parse(raw.trim())
        .map_err(|e| AppError::InvalidArg(format!("Invalid {label}: {e}")))?;
    match url.scheme() {
        "https" => Ok(url),
        "http"
            if matches!(
                url.host_str(),
                Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
            ) =>
        {
            Ok(url)
        }
        scheme => Err(AppError::InvalidArg(format!(
            "Unsupported {label} scheme '{scheme}': only https:// or loopback http:// is allowed."
        ))),
    }
}

/// Runs an RFC 6749 + RFC 7636 (PKCE S256) loopback OAuth authorization code login flow.
/// Invokes `on_auth_url` with the full browser URL once the local callback server is listening.
pub async fn run_oauth_pkce_login<F>(
    auth_path: &Path,
    params: &OAuthLoginParams,
    on_auth_url: F,
) -> AppResult<OAuthLoginResult>
where
    F: FnOnce(&str),
{
    let mut url = validate_oauth_endpoint_url(&params.auth_url, "authUrl")?;
    let token_url = validate_oauth_endpoint_url(&params.token_url, "tokenUrl")?;

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");
    let state_token = uuid::Uuid::new_v4().simple().to_string();
    let verifier = generate_pkce_verifier();
    let challenge = compute_s256_challenge(&verifier);

    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("response_type", "code");
        qp.append_pair("client_id", params.client_id.trim());
        qp.append_pair("redirect_uri", &redirect_uri);
        qp.append_pair("state", &state_token);
        qp.append_pair("code_challenge", &challenge);
        qp.append_pair("code_challenge_method", "S256");
        if let Some(ref sc) = params.scopes {
            if !sc.trim().is_empty() {
                qp.append_pair("scope", sc.trim());
            }
        }
    }

    on_auth_url(url.as_str());

    let code = tokio::time::timeout(Duration::from_secs(180), async {
        loop {
            let (mut socket, _) = listener.accept().await?;
            let mut buf = [0u8; 8192];
            // Any local process can connect; never let a silent or slow client pin the only
            // accept loop for the whole 180s window.
            let n = match tokio::time::timeout(Duration::from_secs(5), socket.read(&mut buf)).await {
                Ok(Ok(n)) => n,
                Ok(Err(_)) | Err(_) => 0,
            };
            if n == 0 {
                continue;
            }
            let req_text = String::from_utf8_lossy(&buf[..n]);
            let first_line = req_text.lines().next().unwrap_or("");
            let path_part = first_line.split_whitespace().nth(1).unwrap_or("/");
            let path_only = path_part.split('?').next().unwrap_or("/");
            if path_only != "/callback" {
                let _ = socket
                    .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nNot Found")
                    .await;
                continue;
            }

            let parsed_cb = reqwest::Url::parse(&format!("http://127.0.0.1{path_part}"))
                .map_err(|e| AppError::Config(format!("Invalid callback URL: {e}")))?;
            let mut got_code = None;
            let mut got_state = None;
            let mut got_error = None;
            for (k, v) in parsed_cb.query_pairs() {
                match k.as_ref() {
                    "code" => got_code = Some(v.into_owned()),
                    "state" => got_state = Some(v.into_owned()),
                    "error" => got_error = Some(v.into_owned()),
                    _ => {}
                }
            }

            if got_state.as_deref() != Some(state_token.as_str()) {
                // A stray/probe request must not abort the login; the real browser redirect
                // may still arrive on a later connection.
                let body = "Invalid OAuth state parameter";
                let resp = format!(
                    "HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = socket.write_all(resp.as_bytes()).await;
                continue;
            }

            if let Some(err) = got_error {
                let safe_err: String = err
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | ' ' | '.'))
                    .take(80)
                    .collect();
                let body = format!("OAuth authorization failed: {safe_err}");
                let resp = format!(
                    "HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = socket.write_all(resp.as_bytes()).await;
                return Err(AppError::Config(body));
            }

            if let Some(code_val) = got_code {
                let html = "<!doctype html><html><body style='font-family:sans-serif;padding:40px;text-align:center'><h2>&#10003; Authentication Complete</h2><p>You may close this tab and return to PRAgent.</p></body></html>";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    html.len(),
                    html
                );
                let _ = socket.write_all(resp.as_bytes()).await;
                let _ = socket.flush().await;
                return Ok(code_val);
            }
        }
    })
    .await
    .map_err(|_| AppError::Config("Timed out waiting for OAuth browser callback (180s).".to_string()))??;

    let client = reqwest::Client::builder()
        .user_agent(crate::llm::PRAGENT_USER_AGENT)
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;

    let mut form: Vec<(&str, String)> = vec![
        ("grant_type", "authorization_code".to_string()),
        ("code", code),
        ("redirect_uri", redirect_uri),
        ("client_id", params.client_id.trim().to_string()),
        ("code_verifier", verifier),
    ];
    if let Some(ref sec) = params.client_secret {
        if !sec.trim().is_empty() {
            form.push(("client_secret", sec.trim().to_string()));
        }
    }

    let resp = client
        .post(token_url.clone())
        .form(&form)
        .send()
        .await
        .map_err(|e| AppError::Http(e.without_url()))?;
    let status = resp.status();
    let txt = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let oauth_err = serde_json::from_str::<Value>(&txt)
            .ok()
            .and_then(|v| {
                let code = v.get("error").and_then(|x| x.as_str());
                let desc = v.get("error_description").and_then(|x| x.as_str());
                match (code, desc) {
                    (Some(c), Some(d)) => Some(format!("{c}: {d}")),
                    (Some(c), None) => Some(c.to_string()),
                    _ => None,
                }
            })
            .unwrap_or_else(|| "token endpoint rejected request".to_string());
        let snippet: String = oauth_err.chars().take(160).collect();
        return Err(AppError::Config(format!(
            "OAuth token exchange HTTP {status}: {snippet}"
        )));
    }

    let json: Value = serde_json::from_str(&txt)?;
    let access_token = json
        .get("access_token")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::Config("OAuth response missing access_token".to_string()))?
        .to_string();
    let refresh_token = json
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let expires_in = json.get("expires_in").and_then(|v| v.as_i64());
    let expires_at = expires_in.map(|secs| Utc::now().timestamp() + secs);
    let has_refresh = refresh_token.is_some();

    let mut store = AuthStore::load(auth_path)?;
    store.entries.insert(
        params.provider_id.clone(),
        AuthCredential::Oauth {
            access_token: Some(access_token),
            refresh_token,
            expires_at,
            token_url: Some(params.token_url.trim().to_string()),
            client_id: Some(params.client_id.trim().to_string()),
            client_secret: params
                .client_secret
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            extra: HashMap::new(),
        },
    );
    store.save(auth_path)?;

    Ok(OAuthLoginResult {
        provider: params.provider_id.clone(),
        expires_at,
        has_refresh_token: has_refresh,
    })
}

/// Automatically refreshes an expired or soon-expiring OAuth credential if `refresh_token` and
/// `token_url` are stored. Saves refreshed tokens atomically into `auth_path`.
///
/// Returns `None` when no usable token can be produced (no stored credential, undecryptable
/// ciphertext, refused endpoint, or a failed refresh); the caller then keeps whatever key it
/// already resolved from other sources.
pub async fn refresh_oauth_if_expired(auth_path: &Path, provider_id: &str) -> Option<String> {
    let mut store = AuthStore::load(auth_path).ok()?;
    let cred = store.entries.get(provider_id)?.clone();
    let AuthCredential::Oauth {
        access_token,
        refresh_token: Some(ref_tok),
        expires_at: Some(exp),
        token_url: Some(tok_url),
        client_id,
        client_secret,
        extra,
    } = cred
    else {
        return None;
    };

    // A DPAPI ciphertext that failed to decrypt must never be sent as a Bearer token.
    let usable_access = access_token.filter(|t| is_usable_secret(t));

    let now = Utc::now().timestamp();
    if exp > now + 60 {
        return usable_access;
    }

    let client = reqwest::Client::builder()
        .user_agent(crate::llm::PRAGENT_USER_AGENT)
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    let mut form: Vec<(&str, String)> = vec![
        ("grant_type", "refresh_token".to_string()),
        ("refresh_token", ref_tok.clone()),
    ];
    if let Some(ref cid) = client_id {
        if !cid.trim().is_empty() {
            form.push(("client_id", cid.clone()));
        }
    }
    if let Some(ref sec) = client_secret {
        if !sec.trim().is_empty() {
            form.push(("client_secret", sec.trim().to_string()));
        }
    }

    // token_url comes from disk: re-validate it like at login time.
    let tok_endpoint = match validate_oauth_endpoint_url(&tok_url, "token_url") {
        Ok(url) => url,
        Err(err) => {
            tracing::warn!("Refusing OAuth refresh for {provider_id}: {err}");
            return None;
        }
    };
    let resp = match client.post(tok_endpoint).form(&form).send().await {
        Ok(resp) => resp,
        Err(err) => {
            tracing::warn!(
                "OAuth refresh request for {provider_id} failed: {}",
                err.without_url()
            );
            return None;
        }
    };
    if !resp.status().is_success() {
        tracing::warn!(
            "OAuth refresh for {provider_id} failed with HTTP {}",
            resp.status()
        );
        return None;
    }
    let json: Value = resp.json().await.ok()?;
    let new_access = json
        .get("access_token")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())?;
    let new_refresh = json
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .or(Some(ref_tok));
    let new_exp = json
        .get("expires_in")
        .and_then(|v| v.as_i64())
        .map(|s| Utc::now().timestamp() + s);

    store.entries.insert(
        provider_id.to_string(),
        AuthCredential::Oauth {
            access_token: Some(new_access.clone()),
            refresh_token: new_refresh,
            expires_at: new_exp,
            token_url: Some(tok_url),
            client_id,
            client_secret,
            extra,
        },
    );
    if let Err(err) = store.save(auth_path) {
        // The server may have rotated the refresh token; losing it forces a re-login.
        tracing::error!("Failed to persist refreshed OAuth tokens for {provider_id}: {err}");
    }
    Some(new_access)
}
