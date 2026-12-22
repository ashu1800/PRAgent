use std::collections::HashMap;
use std::fs::{File, OpenOptions, TryLockError};
use std::io::ErrorKind;
use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use reqwest::{Client, RequestBuilder, Response, StatusCode, Url};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::config::pkce::{compute_s256_challenge, generate_pkce_verifier};
use crate::config::secrets::{is_protected, read_secret, remove_secret, SecretWrites};
use crate::config::write_file_atomic_private;
use crate::error::{AppError, AppResult};

use super::config::{load_mcp_config, McpOAuthConfig, McpServerConfig, McpTokenEndpointAuthMethod};

pub(super) const AUTH_REQUIRED: &str =
    "MCP OAuth authorization required. Sign in again from MCP settings or the CLI.";
const MAX_JSON: usize = 128 * 1024;
const MAX_CLIENT_SECRET: usize = 4096;

fn failure(message: impl Into<String>) -> AppError {
    AppError::Config(message.into())
}

#[derive(Clone)]
pub(super) struct OAuthRoute {
    config_path: PathBuf,
    id: String,
    config: McpServerConfig,
    resource: Url,
    credential_path: PathBuf,
    binding: String,
    client_binding: String,
}

#[derive(Deserialize, Serialize)]
struct ClientSecret {
    binding: String,
    value: String,
}

#[derive(Serialize, Deserialize)]
struct Credential {
    binding: String,
    token_endpoint: String,
    client_id: String,
    access_token: String,
    refresh_token: Option<String>,
    expires_at: Option<i64>,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    token_type: String,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
}

impl Credential {
    fn update(&mut self, response: TokenResponse) -> AppResult<()> {
        if !response.token_type.eq_ignore_ascii_case("bearer")
            || !valid_bearer(&response.access_token)
            || response
                .refresh_token
                .as_deref()
                .is_some_and(|token| token.is_empty() || token.chars().any(char::is_control))
        {
            return Err(failure("MCP OAuth returned an invalid Bearer credential"));
        }
        self.access_token = response.access_token;
        self.refresh_token = response.refresh_token.or(self.refresh_token.take());
        self.expires_at = response.expires_in.map(|value| {
            Utc::now()
                .timestamp()
                .saturating_add(i64::try_from(value).unwrap_or(i64::MAX))
        });
        Ok(())
    }

    fn fresh(&self) -> bool {
        self.expires_at.is_none_or(|expires| {
            expires > Utc::now().timestamp() + if self.refresh_token.is_some() { 30 } else { 0 }
        })
    }
}

fn valid_bearer(token: &str) -> bool {
    let stem = token.trim_end_matches('=');
    !stem.is_empty()
        && stem
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._~+/".contains(&byte))
}

pub(super) fn valid_scope(scope: &str) -> bool {
    !scope.is_empty()
        && scope.len() <= 4096
        && scope.split(' ').all(|item| {
            !item.is_empty()
                && item
                    .bytes()
                    .all(|byte| matches!(byte, 0x21 | 0x23..=0x5b | 0x5d..=0x7e))
        })
}

pub(super) fn client_endpoint_pins(oauth: &McpOAuthConfig) -> AppResult<Option<(Url, Url)>> {
    if !oauth.token_endpoint_auth_method.uses_secret() {
        if oauth.issuer.is_some() || oauth.token_endpoint.is_some() {
            return Err(failure(
                "Client endpoint pins require an MCP OAuth client secret method",
            ));
        }
        return Ok(None);
    }
    if oauth
        .client_id
        .as_deref()
        .is_none_or(|id| id.trim().is_empty())
    {
        return Err(failure(
            "Confidential MCP OAuth requires a pre-registered client ID",
        ));
    }
    let parse_pin = |raw: Option<&str>| {
        let raw = raw.filter(|raw| raw.len() <= 2048 && !raw.chars().any(|ch| ch.is_control() || ch.is_whitespace()))
            .ok_or_else(|| failure("Configure the exact issuer and token endpoint before using an MCP OAuth client secret"))?;
        let url = parse_endpoint(raw)?;
        if url.query().is_some()
            || (url.scheme() == "http"
                && !url.host_str().is_some_and(|host| {
                    host.trim_matches(['[', ']'])
                        .parse::<IpAddr>()
                        .is_ok_and(|address| address.is_loopback())
                }))
        {
            return Err(failure(
                "MCP OAuth client pins require HTTPS or numeric loopback HTTP, without a query",
            ));
        }
        Ok(url)
    };
    Ok(Some((
        parse_pin(oauth.issuer.as_deref())?,
        parse_pin(oauth.token_endpoint.as_deref())?,
    )))
}

fn valid_client_secret(value: &str) -> bool {
    !value.trim().is_empty()
        && value.len() <= MAX_CLIENT_SECRET
        && !value.chars().any(char::is_control)
}

fn protected_json<T: DeserializeOwned>(path: &Path, limit: u64) -> Option<T> {
    use std::io::Read as _;
    let mut stored = String::new();
    File::open(path)
        .ok()?
        .take(limit)
        .read_to_string(&mut stored)
        .ok()?;
    #[cfg(windows)]
    if !is_protected(&stored) {
        return None;
    }
    serde_json::from_str(&read_secret(&stored)?).ok()
}

impl OAuthRoute {
    pub(super) fn new(path: &Path, id: &str, config: &McpServerConfig) -> AppResult<Self> {
        let resource = config
            .url
            .as_deref()
            .ok_or_else(|| failure("MCP OAuth requires an HTTP URL"))?;
        let resource = parse_endpoint(resource)?;
        let headers: std::collections::BTreeMap<_, _> = config.headers.iter().collect();
        let binding = serde_json::to_vec(&(id, resource.as_str(), &config.oauth, headers))?;
        let oauth = config
            .oauth
            .as_ref()
            .ok_or_else(|| failure("Enable OAuth for this MCP server first"))?;
        let pins = client_endpoint_pins(oauth)?;
        validate_client_pin_transport(&resource, pins.as_ref())?;
        let client_binding = serde_json::to_vec(&(
            id,
            resource.as_str(),
            &oauth.client_id,
            oauth.token_endpoint_auth_method,
            pins.as_ref()
                .map(|(issuer, token)| (issuer.as_str(), token.as_str())),
        ))?;
        Ok(Self {
            config_path: path.into(),
            id: id.into(),
            config: config.clone(),
            resource,
            credential_path: credential_path(path, id),
            binding: format!("{:x}", Sha256::digest(binding)),
            client_binding: format!("{:x}", Sha256::digest(client_binding)),
        })
    }

    pub(super) fn check_current(&self) -> AppResult<()> {
        self.check_current_config(true)
    }

    fn check_current_config(&self, require_enabled: bool) -> AppResult<()> {
        if load_mcp_config(&self.config_path)?
            .mcp_servers
            .get(&self.id)
            .is_some_and(|current| {
                (!require_enabled || !current.disabled) && current.same_connection(&self.config)
            })
        {
            Ok(())
        } else {
            Err(failure("MCP server configuration changed; authorize again"))
        }
    }

    fn load(&self) -> Option<Credential> {
        if self.method().uses_secret() && !self.has_client_secret() {
            return None;
        }
        let credential: Credential = protected_json(&self.credential_path, MAX_JSON as u64 * 3)?;
        (credential.binding == self.binding && valid_bearer(&credential.access_token))
            .then_some(credential)
    }

    fn method(&self) -> McpTokenEndpointAuthMethod {
        self.config
            .oauth
            .as_ref()
            .map_or(McpTokenEndpointAuthMethod::None, |oauth| {
                oauth.token_endpoint_auth_method
            })
    }

    fn load_client_secret(&self) -> Option<String> {
        let stored: ClientSecret =
            protected_json(&self.credential_path.with_extension("client"), 64 * 1024)?;
        (stored.binding == self.client_binding && valid_client_secret(&stored.value))
            .then_some(stored.value)
    }

    pub(super) fn has_client_secret(&self) -> bool {
        self.load_client_secret().is_some()
    }

    pub(super) fn same_client_binding(&self, other: &Self) -> bool {
        self.client_binding == other.client_binding
    }

    pub(super) fn client_revision(&self) -> String {
        self.client_binding.clone()
    }

    pub(super) fn replace_client_secret(&self, value: Option<String>) -> AppResult<()> {
        self.check_current_config(false)?;
        if !self.method().uses_secret() {
            return Err(failure(
                "Select a confidential MCP OAuth client method first",
            ));
        }
        let path = self.credential_path.with_extension("client");
        let mut writes = SecretWrites::default();
        let protected = value
            .map(|value| {
                if !valid_client_secret(&value) {
                    return Err(failure("Invalid MCP OAuth client secret"));
                }
                let stored = ClientSecret {
                    binding: self.client_binding.clone(),
                    value,
                };
                writes.protect(&serde_json::to_string(&stored)?)
            })
            .transpose()?;
        self.remove_credential()?;
        match protected {
            Some(value) => write_credential(&path, &value, writes),
            None => forget_credential(&path),
        }
    }

    fn save(&self, credential: &Credential) -> AppResult<()> {
        let mut writes = SecretWrites::default();
        let value = writes.protect(&serde_json::to_string(credential)?)?;
        write_credential(&self.credential_path, &value, writes)
    }

    fn remove_credential(&self) -> AppResult<()> {
        forget_credential(&self.credential_path)
    }

    pub(super) fn is_signed_in(&self) -> bool {
        self.load()
            .is_some_and(|credential| credential.fresh() || credential.refresh_token.is_some())
    }

    pub(super) fn revision(&self) -> Option<std::time::SystemTime> {
        std::fs::metadata(&self.credential_path)
            .ok()?
            .modified()
            .ok()
    }

    pub(super) async fn access_token(&self) -> AppResult<String> {
        self.check_current()?;
        let credential = self.load().ok_or_else(|| failure(AUTH_REQUIRED))?;
        if credential.fresh() {
            return Ok(credential.access_token);
        }
        let _lock = lock_credential(&self.credential_path)?;
        let mut credential = self.load().ok_or_else(|| failure(AUTH_REQUIRED))?;
        if credential.fresh() {
            return Ok(credential.access_token);
        }
        let refresh_token = credential
            .refresh_token
            .as_deref()
            .ok_or_else(|| failure(AUTH_REQUIRED))?;
        let endpoint = parse_endpoint(&credential.token_endpoint)?;
        let response = self
            .token_request(
                &endpoint,
                &credential.client_id,
                vec![
                    ("grant_type", "refresh_token"),
                    ("refresh_token", refresh_token),
                    ("resource", self.resource.as_str()),
                ],
            )
            .await?;
        if matches!(
            response.status(),
            StatusCode::BAD_REQUEST | StatusCode::UNAUTHORIZED
        ) {
            let result: Result<serde_json::Value, _> =
                read_json_body(response, "refresh error").await;
            if result.is_ok_and(|value| value["error"] == "invalid_grant") {
                self.remove_credential()?;
            }
            return Err(failure(AUTH_REQUIRED));
        }
        credential.update(read_json(response, "refresh").await?)?;
        self.check_current()?;
        self.save(&credential)?;
        Ok(credential.access_token)
    }

    pub(super) async fn login<F>(&self, open_browser: F) -> AppResult<()>
    where
        F: FnOnce(&Url) -> AppResult<()>,
    {
        self.check_current()?;
        let _lock = lock_credential(&self.credential_path)?;
        if self.method().uses_secret() && !self.has_client_secret() {
            return Err(failure(
                "Save the MCP OAuth client secret before signing in",
            ));
        }
        let metadata = tokio::time::timeout(Duration::from_secs(45), self.discover())
            .await
            .map_err(|_| failure("MCP OAuth discovery timed out"))??;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let redirect = format!(
            "http://127.0.0.1:{}/callback",
            listener.local_addr()?.port()
        );
        let oauth = self
            .config
            .oauth
            .as_ref()
            .ok_or_else(|| failure("Enable OAuth for this MCP server first"))?;
        let client_id = match &oauth.client_id {
            Some(id) => id.clone(),
            None => {
                let registration = metadata.registration.as_ref().ok_or_else(|| {
                    failure("The authorization server requires a pre-registered public client ID")
                })?;
                let client = discovered_client(&self.resource, registration).await?;
                let response = client
                    .post(registration.clone())
                    .json(&json!({
                        "client_name": "PRAgent", "redirect_uris": [redirect],
                        "grant_types": ["authorization_code", "refresh_token"],
                        "response_types": ["code"], "token_endpoint_auth_method": "none",
                    }))
                    .send()
                    .await
                    .map_err(|error| AppError::Http(error.without_url()))?;
                let registered: Registration = read_json(response, "registration").await?;
                if registered.client_id.trim().is_empty()
                    || registered.client_id.len() > 2048
                    || registered.client_id.chars().any(char::is_control)
                    || registered
                        .token_endpoint_auth_method
                        .as_deref()
                        .is_some_and(|method| method != "none")
                {
                    return Err(failure(
                        "MCP OAuth registration did not return a public client",
                    ));
                }
                registered.client_id
            }
        };
        let verifier = generate_pkce_verifier();
        let state = uuid::Uuid::new_v4().simple().to_string();
        let mut authorize = metadata.authorize;
        {
            let mut params = authorize.query_pairs_mut();
            params
                .append_pair("response_type", "code")
                .append_pair("client_id", &client_id)
                .append_pair("redirect_uri", &redirect)
                .append_pair("resource", self.resource.as_str())
                .append_pair("state", &state)
                .append_pair("code_challenge", &compute_s256_challenge(&verifier))
                .append_pair("code_challenge_method", "S256");
            if let Some(scope) = oauth.scopes.as_ref().or(metadata.scope.as_ref()) {
                params.append_pair("scope", scope);
            }
        }
        self.check_current()?;
        open_browser(&authorize)?;
        let code = tokio::time::timeout(
            Duration::from_secs(180),
            wait_for_code(listener, &state, &metadata.issuer, metadata.require_issuer),
        )
        .await
        .map_err(|_| failure("Timed out waiting for the MCP OAuth browser callback (180s)"))??;
        self.check_current()?;
        let response = self
            .token_request(
                &metadata.token,
                &client_id,
                vec![
                    ("grant_type", "authorization_code"),
                    ("code", &code),
                    ("redirect_uri", &redirect),
                    ("code_verifier", &verifier),
                    ("resource", self.resource.as_str()),
                ],
            )
            .await?;
        let mut credential = Credential {
            binding: self.binding.clone(),
            token_endpoint: metadata.token.to_string(),
            client_id,
            access_token: String::new(),
            refresh_token: None,
            expires_at: None,
        };
        credential.update(read_json(response, "token exchange").await?)?;
        self.check_current()?;
        self.save(&credential)
    }

    async fn token_request(
        &self,
        endpoint: &Url,
        client_id: &str,
        mut form: Vec<(&str, &str)>,
    ) -> AppResult<Response> {
        let method = self.method();
        let mut secret = None;
        if method.uses_secret() {
            let oauth = self
                .config
                .oauth
                .as_ref()
                .ok_or_else(|| failure(AUTH_REQUIRED))?;
            let (_, pinned_token) =
                client_endpoint_pins(oauth)?.ok_or_else(|| failure(AUTH_REQUIRED))?;
            if pinned_token != *endpoint || oauth.client_id.as_deref() != Some(client_id) {
                return Err(failure(
                    "MCP OAuth token endpoint or client ID differs from the configured client",
                ));
            }
            secret = Some(
                self.load_client_secret()
                    .ok_or_else(|| failure(AUTH_REQUIRED))?,
            );
        }
        let mut client = discovered_client_builder(&self.resource, endpoint).await?;
        if method.uses_secret() {
            client = client.no_proxy().retry(reqwest::retry::never());
        }
        self.check_current()?;
        let mut request = client.build()?.post(endpoint.clone());
        match method {
            McpTokenEndpointAuthMethod::None => form.push(("client_id", client_id)),
            McpTokenEndpointAuthMethod::ClientSecretBasic => {
                let encode = |value: &str| {
                    url::form_urlencoded::byte_serialize(value.as_bytes()).collect::<String>()
                };
                use base64::{engine::general_purpose::STANDARD, Engine as _};
                let encoded = STANDARD.encode(format!(
                    "{}:{}",
                    encode(client_id),
                    encode(secret.as_deref().unwrap_or_default())
                ));
                let mut header =
                    reqwest::header::HeaderValue::from_str(&format!("Basic {encoded}"))
                        .map_err(|_| failure("Invalid MCP OAuth client credential"))?;
                header.set_sensitive(true);
                request = request.header(reqwest::header::AUTHORIZATION, header);
            }
            McpTokenEndpointAuthMethod::ClientSecretPost => {
                form.push(("client_id", client_id));
                form.push(("client_secret", secret.as_deref().unwrap_or_default()));
            }
        }
        request
            .form(&form)
            .send()
            .await
            .map_err(|error| AppError::Http(error.without_url()))
    }
}

fn credential_path(config_path: &Path, id: &str) -> PathBuf {
    let key = Sha256::digest(id.as_bytes());
    config_path
        .with_file_name("mcp-oauth")
        .join(format!("{key:x}.token"))
}

pub(super) fn lock_for_server(config_path: &Path, id: &str) -> AppResult<CredentialLock> {
    lock_credential(&credential_path(config_path, id))
}

pub(super) fn forget_for_server(config_path: &Path, id: &str) -> AppResult<()> {
    forget_credential(&credential_path(config_path, id))
}

pub(super) fn forget_client_for_server(config_path: &Path, id: &str) -> AppResult<()> {
    forget_credential(&credential_path(config_path, id).with_extension("client"))
}

fn prior_reference(path: &Path) -> Option<String> {
    use std::io::Read as _;
    let mut reference = String::new();
    File::open(path)
        .ok()?
        .take(96)
        .read_to_string(&mut reference)
        .ok()?;
    is_protected(&reference).then_some(reference)
}

fn write_credential(path: &Path, protected: &str, writes: SecretWrites) -> AppResult<()> {
    let old = prior_reference(path);
    write_file_atomic_private(path, protected.as_bytes())?;
    writes.commit();
    if let Some(old) = old {
        remove_secret(&old);
    }
    Ok(())
}

fn forget_credential(path: &Path) -> AppResult<()> {
    let old = prior_reference(path);
    match std::fs::remove_file(path) {
        Ok(()) => {
            if let Some(old) = old {
                remove_secret(&old);
            }
            Ok(())
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

pub(super) struct CredentialLock(File);

impl Drop for CredentialLock {
    fn drop(&mut self) {
        if let Err(error) = self.0.unlock() {
            tracing::warn!(kind = ?error.kind(), "Could not explicitly release MCP OAuth credential lock");
        }
    }
}

fn lock_credential(path: &Path) -> AppResult<CredentialLock> {
    let path = path.with_extension("lock");
    std::fs::create_dir_all(
        path.parent()
            .ok_or_else(|| failure("Missing MCP credential directory"))?,
    )?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(CredentialLock(file)),
            Err(TryLockError::WouldBlock) => {
                return Err(failure("MCP OAuth credentials are busy; try again shortly"));
            }
            Err(TryLockError::Error(error)) if error.kind() == ErrorKind::Interrupted => {}
            Err(TryLockError::Error(error)) => return Err(error.into()),
        }
    }
}

#[cfg(test)]
mod locking_tests {
    use super::*;

    #[test]
    fn credential_guard_unlocks_even_if_another_handle_still_references_it() {
        let root =
            std::env::temp_dir().join(format!("pragent-oauth-lock-{}", uuid::Uuid::new_v4()));
        let path = root.join("test.token");
        let held = lock_credential(&path).unwrap();
        let duplicate = held.0.try_clone().unwrap();
        assert!(
            matches!(lock_credential(&path), Err(AppError::Config(message)) if message.contains("busy"))
        );
        drop(held);
        let acquired = lock_credential(&path).unwrap();
        drop(duplicate);
        drop(acquired);
        std::fs::remove_file(path.with_extension("lock")).unwrap();
        std::fs::remove_dir(root).unwrap();
    }
}

#[derive(Deserialize)]
struct ResourceMetadata {
    resource: String,
    authorization_servers: Vec<String>,
    #[serde(default)]
    scopes_supported: Vec<String>,
}

#[derive(Deserialize)]
struct ServerMetadata {
    issuer: String,
    authorization_endpoint: String,
    token_endpoint: String,
    registration_endpoint: Option<String>,
    token_endpoint_auth_methods_supported: Option<Vec<String>>,
    #[serde(default)]
    code_challenge_methods_supported: Vec<String>,
    #[serde(default)]
    authorization_response_iss_parameter_supported: bool,
}

struct Discovery {
    issuer: String,
    authorize: Url,
    token: Url,
    registration: Option<Url>,
    scope: Option<String>,
    require_issuer: bool,
}

#[derive(Deserialize)]
struct Registration {
    client_id: String,
    token_endpoint_auth_method: Option<String>,
}

impl OAuthRoute {
    async fn discover(&self) -> AppResult<Discovery> {
        let client = discovered_client(&self.resource, &self.resource).await?;
        let mut probe = client.post(self.resource.clone()).header(reqwest::header::ACCEPT, "application/json, text/event-stream")
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "PRAgent", "version": env!("CARGO_PKG_VERSION")}}}));
        for (key, value) in &self.config.headers {
            probe = probe.header(key, value);
        }
        let response = probe
            .send()
            .await
            .map_err(|error| AppError::Http(error.without_url()))?;
        let challenge = parse_challenge(&response);
        let candidates = match challenge.get("resource_metadata") {
            Some(hint) => vec![parse_endpoint(hint)?],
            None => well_known(&self.resource, "oauth-protected-resource", false),
        };
        let resource: ResourceMetadata =
            fetch_metadata(&self.resource, candidates, "protected resource metadata").await?;
        if parse_endpoint(&resource.resource)? != self.resource {
            return Err(failure(
                "MCP OAuth resource metadata does not match the configured URL",
            ));
        }
        let issuer_raw = resource
            .authorization_servers
            .first()
            .ok_or_else(|| failure("MCP OAuth metadata does not list an authorization server"))?;
        let issuer = parse_endpoint(issuer_raw)?;
        let oauth = self
            .config
            .oauth
            .as_ref()
            .ok_or_else(|| failure(AUTH_REQUIRED))?;
        let pins = client_endpoint_pins(oauth)?;
        if pins
            .as_ref()
            .is_some_and(|(configured, _)| *configured != issuer)
        {
            return Err(failure(
                "Discovered MCP OAuth issuer does not match the configured client pin",
            ));
        }
        if issuer.query().is_some() {
            return Err(failure("MCP OAuth issuer cannot contain a query"));
        }
        let mut candidates = well_known(&issuer, "oauth-authorization-server", true);
        candidates.extend(well_known(&issuer, "openid-configuration", true));
        if issuer.path() != "/" {
            let mut appended = issuer.clone();
            appended.set_path(&format!(
                "{}/.well-known/openid-configuration",
                issuer.path().trim_end_matches('/')
            ));
            candidates.push(appended);
        }
        let server: ServerMetadata =
            fetch_metadata(&self.resource, candidates, "authorization server metadata").await?;
        if server.issuer != *issuer_raw
            || !server
                .code_challenge_methods_supported
                .iter()
                .any(|method| method == "S256")
        {
            return Err(failure(
                "MCP OAuth issuer mismatch or missing PKCE S256 support",
            ));
        }
        let authorize = parse_endpoint(&server.authorization_endpoint)?;
        if authorize.query_pairs().any(|(key, _)| {
            matches!(
                key.as_ref(),
                "response_type"
                    | "client_id"
                    | "redirect_uri"
                    | "state"
                    | "resource"
                    | "scope"
                    | "code_challenge"
                    | "code_challenge_method"
            )
        }) {
            return Err(failure(
                "MCP OAuth authorization endpoint contains reserved parameters",
            ));
        }
        let token = parse_endpoint(&server.token_endpoint)?;
        let method = self.method();
        if pins.is_some_and(|(_, configured)| configured != token) {
            return Err(failure(
                "Discovered MCP OAuth token endpoint does not match the configured client pin",
            ));
        }
        if let Some(methods) = &server.token_endpoint_auth_methods_supported {
            if !methods
                .iter()
                .any(|advertised| advertised == method.protocol_name())
            {
                return Err(failure("The authorization server does not advertise the configured MCP OAuth client authentication method"));
            }
        } else if method == McpTokenEndpointAuthMethod::ClientSecretPost {
            return Err(failure(
                "The authorization server must advertise client_secret_post to use it",
            ));
        }
        let registration = if oauth.client_id.is_none() {
            server
                .registration_endpoint
                .as_deref()
                .map(parse_endpoint)
                .transpose()?
        } else {
            None
        };
        for endpoint in [&authorize, &token]
            .into_iter()
            .chain(registration.as_ref())
        {
            discovered_client(&self.resource, endpoint).await?;
        }
        let scope = challenge.get("scope").cloned().or_else(|| {
            (!resource.scopes_supported.is_empty()).then(|| resource.scopes_supported.join(" "))
        });
        if scope.as_deref().is_some_and(|scope| !valid_scope(scope)) {
            return Err(failure("MCP OAuth advertised an invalid scope"));
        }
        Ok(Discovery {
            issuer: server.issuer,
            authorize,
            token,
            registration,
            scope,
            require_issuer: server.authorization_response_iss_parameter_supported,
        })
    }
}

fn parse_challenge(response: &Response) -> HashMap<String, String> {
    if !matches!(
        response.status(),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
    ) {
        return HashMap::new();
    }
    response
        .headers()
        .get_all(reqwest::header::WWW_AUTHENTICATE)
        .iter()
        .filter_map(|header| header.to_str().ok())
        .find_map(bearer_params)
        .unwrap_or_default()
}

fn bearer_params(header: &str) -> Option<HashMap<String, String>> {
    fn parse_param(piece: &str) -> Option<(String, String)> {
        let (name, value) = piece.split_once('=')?;
        let name = name.trim();
        if name.is_empty()
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
        {
            return None;
        }
        let value = value.trim();
        let value = if let Some(quoted) = value
            .strip_prefix('"')
            .and_then(|body| body.strip_suffix('"'))
        {
            let mut decoded = String::new();
            let mut escaped = false;
            for ch in quoted.chars() {
                if !escaped && ch == '\\' {
                    escaped = true;
                    continue;
                }
                decoded.push(ch);
                escaped = false;
            }
            if escaped {
                return None;
            }
            decoded
        } else {
            if value.contains(char::is_whitespace) || value.contains('"') {
                return None;
            }
            value.to_owned()
        };
        Some((name.to_ascii_lowercase(), value))
    }
    let mut quoted = false;
    let mut escaped = false;
    let pieces = header.split(|ch| {
        if escaped {
            escaped = false;
            return false;
        }
        if quoted && ch == '\\' {
            escaped = true;
        }
        if ch == '"' {
            quoted = !quoted;
        }
        !quoted && ch == ','
    });
    let mut bearer = false;
    let mut found = false;
    let mut params = HashMap::new();
    for piece in pieces.map(str::trim) {
        if let Some((name, value)) = parse_param(piece) {
            if bearer {
                params.entry(name).or_insert(value);
            }
            continue;
        }
        if found {
            break;
        }
        let (scheme, tail) = piece.split_once(char::is_whitespace).unwrap_or((piece, ""));
        bearer = scheme.eq_ignore_ascii_case("bearer");
        found |= bearer;
        if bearer {
            if let Some((name, value)) = parse_param(tail.trim()) {
                params.insert(name, value);
            }
        }
    }
    found.then_some(params)
}

pub(super) fn auth_rejected(response: &Response) -> bool {
    response.status() == StatusCode::UNAUTHORIZED
        || (response.status() == StatusCode::FORBIDDEN
            && parse_challenge(response)
                .get("error")
                .is_some_and(|error| error == "insufficient_scope"))
}

pub(super) fn auth_error() -> String {
    failure(AUTH_REQUIRED).to_string()
}

fn well_known(base: &Url, name: &str, path_only: bool) -> Vec<Url> {
    let mut root = base.clone();
    root.set_query(None);
    root.set_path(&format!("/.well-known/{name}"));
    if base.path() == "/" {
        return vec![root];
    }
    let mut path = root.clone();
    path.set_path(&format!("{}{}", root.path(), base.path()));
    if path_only {
        vec![path]
    } else {
        vec![path, root]
    }
}

fn parse_endpoint(raw: &str) -> AppResult<Url> {
    let url = Url::parse(raw.trim()).map_err(|_| failure("Invalid MCP OAuth URL"))?;
    if url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !(url.scheme() == "https" || (url.scheme() == "http" && loopback_url(&url)))
    {
        return Err(failure(
            "MCP OAuth URLs require HTTPS or explicit loopback HTTP, without userinfo or fragments",
        ));
    }
    Ok(url)
}

fn loopback_url(url: &Url) -> bool {
    url.host_str().is_some_and(|host| {
        host.eq_ignore_ascii_case("localhost")
            || host
                .trim_matches(['[', ']'])
                .parse::<IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
    })
}

pub(super) fn validate_client_pin_transport(
    resource: &Url,
    pins: Option<&(Url, Url)>,
) -> AppResult<()> {
    if resource.scheme() == "https"
        && pins
            .is_some_and(|(issuer, token)| issuer.scheme() != "https" || token.scheme() != "https")
    {
        return Err(failure(
            "Remote MCP servers require HTTPS client endpoint pins",
        ));
    }
    Ok(())
}

fn client_builder() -> reqwest::ClientBuilder {
    Client::builder()
        .user_agent(crate::llm::PRAGENT_USER_AGENT)
        .timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
}

#[derive(Clone)]
struct PublicDns;

impl reqwest::dns::Resolve for PublicDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let addrs: Vec<_> = tokio::net::lookup_host((host.as_str(), 0)).await?.collect();
            if addrs.is_empty() || addrs.iter().any(|addr| !public_ip(addr.ip())) {
                return Err(std::io::Error::new(
                    ErrorKind::PermissionDenied,
                    "Private MCP OAuth discovery address",
                )
                .into());
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

fn public_ipv4(ip: Ipv4Addr) -> bool {
    !ip.is_private()
        && !ip.is_loopback()
        && !ip.is_link_local()
        && !ip.is_multicast()
        && !ip.is_documentation()
        && !matches!(
            ip.octets(),
            [0 | 240..=255, ..] | [100, 64..=127, ..] | [192, 0, 0, _] | [198, 18 | 19, ..]
        )
}

fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => public_ipv4(ip),
        IpAddr::V6(ip) => ip.to_ipv4_mapped().map_or_else(
            || {
                let segments = ip.segments();
                (segments[0] & 0xe000) == 0x2000
                    && !matches!(
                        segments,
                        [0x2001, 0..=0x1ff | 0xdb8, ..] | [0x2002, ..] | [0x3fff, ..]
                    )
            },
            public_ipv4,
        ),
    }
}

async fn discovered_client(resource: &Url, endpoint: &Url) -> AppResult<Client> {
    Ok(discovered_client_builder(resource, endpoint)
        .await?
        .build()?)
}

async fn discovered_client_builder(
    resource: &Url,
    endpoint: &Url,
) -> AppResult<reqwest::ClientBuilder> {
    let trusted_origin = endpoint.origin() == resource.origin()
        || (loopback_url(resource) && loopback_url(endpoint));
    let mut builder = if loopback_url(endpoint) {
        client_builder().no_proxy()
    } else {
        client_builder()
    };
    if !trusted_origin {
        let host = endpoint
            .host_str()
            .ok_or_else(|| failure("Missing MCP OAuth metadata host"))?
            .trim_matches(['[', ']']);
        let allowed = if let Ok(ip) = host.parse::<IpAddr>() {
            public_ip(ip)
        } else {
            let resolved =
                tokio::time::timeout(Duration::from_secs(5), tokio::net::lookup_host((host, 0)))
                    .await;
            if let Ok(Ok(mut addrs)) = resolved {
                addrs.next().is_some_and(|addr| public_ip(addr.ip()))
                    && addrs.all(|addr| public_ip(addr.ip()))
            } else {
                false
            }
        };
        if !allowed {
            return Err(failure("MCP OAuth discovery refused an unreachable or non-public host outside the configured server origin"));
        }
        builder = builder.no_proxy().dns_resolver(Arc::new(PublicDns));
    }
    Ok(builder)
}

async fn fetch_metadata<T: DeserializeOwned>(
    resource: &Url,
    urls: Vec<Url>,
    label: &str,
) -> AppResult<T> {
    for url in urls {
        let client = discovered_client(resource, &url).await?;
        let response = client
            .get(url)
            .send()
            .await
            .map_err(|error| AppError::Http(error.without_url()))?;
        if matches!(
            response.status(),
            StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED
        ) {
            continue;
        }
        return read_json(response, label).await;
    }
    Err(failure(format!("MCP OAuth could not find {label}")))
}

async fn read_json<T: DeserializeOwned>(response: Response, label: &str) -> AppResult<T> {
    if !response.status().is_success() {
        return Err(failure(format!(
            "MCP OAuth {label} failed (HTTP {})",
            response.status().as_u16()
        )));
    }
    read_json_body(response, label).await
}

async fn read_json_body<T: DeserializeOwned>(mut response: Response, label: &str) -> AppResult<T> {
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| AppError::Http(error.without_url()))?
    {
        if body.len() + chunk.len() > MAX_JSON {
            return Err(failure(format!("MCP OAuth {label} response is too large")));
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body)
        .map_err(|_| failure(format!("Invalid MCP OAuth {label} response")))
}

async fn wait_for_code(
    listener: TcpListener,
    state: &str,
    issuer: &str,
    require_issuer: bool,
) -> AppResult<String> {
    loop {
        let (mut stream, _) = listener.accept().await?;
        let line = tokio::time::timeout(Duration::from_secs(2), async {
            let mut bytes = Vec::new();
            let mut chunk = [0; 1024];
            while bytes.len() < 8192 {
                let count = stream.read(&mut chunk).await.ok()?;
                if count == 0 {
                    return None;
                }
                bytes.extend_from_slice(&chunk[..count]);
                if bytes.windows(4).any(|window| window == b"\r\n\r\n") {
                    return String::from_utf8(bytes).ok();
                }
            }
            None
        })
        .await
        .ok()
        .flatten();
        let result = line
            .as_deref()
            .and_then(|http| callback_result(http, state, issuer, require_issuer));
        let (status, text) = match &result {
            Some(Ok(_)) => (
                "200 OK",
                "Authorization response received. Return to PRAgent to finish connecting.",
            ),
            Some(Err(_)) => (
                "400 Bad Request",
                "Authorization was declined. Return to PRAgent.",
            ),
            None => ("400 Bad Request", "Invalid OAuth callback."),
        };
        let reply = format!("HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{text}", text.len());
        let _ =
            tokio::time::timeout(Duration::from_secs(1), stream.write_all(reply.as_bytes())).await;
        if let Some(result) = result {
            return result;
        }
    }
}

fn callback_result(
    http: &str,
    state: &str,
    issuer: &str,
    require_issuer: bool,
) -> Option<AppResult<String>> {
    let mut parts = http.lines().next()?.split_whitespace();
    if parts.next()? != "GET" {
        return None;
    }
    let target = parts.next()?;
    if !target.starts_with("/callback?") {
        return None;
    }
    let parsed = Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
    let mut params = HashMap::new();
    for (key, value) in parsed.query_pairs() {
        if params.insert(key, value).is_some() {
            return None;
        }
    }
    if params.get("state")?.as_ref() != state
        || params
            .get("iss")
            .map_or(require_issuer, |got| got != issuer)
    {
        return None;
    }
    if params.contains_key("error") {
        return Some(Err(failure("MCP OAuth authorization was declined")));
    }
    params
        .get("code")
        .filter(|code| !code.is_empty() && code.len() <= 4096)
        .map(|code| Ok(code.to_string()))
}

pub(super) fn authorize_request(request: RequestBuilder, token: &str) -> AppResult<RequestBuilder> {
    let mut value = reqwest::header::HeaderValue::from_str(&format!("Bearer {token}"))
        .map_err(|_| failure("Invalid MCP OAuth bearer token"))?;
    value.set_sensitive(true);
    Ok(request.header(reqwest::header::AUTHORIZATION, value))
}
