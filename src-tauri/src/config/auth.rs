use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::config::models::{ModelsConfig, ResolvedProvider};
use crate::error::AppResult;

const DPAPI_PREFIX: &str = "dpapi:v1:";

#[cfg(windows)]
mod dpapi {
    use super::*;
    use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
    use core::ffi::c_void;
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            data_in: *const DataBlob,
            data_descr: *const u16,
            optional_entropy: *const DataBlob,
            reserved: *mut c_void,
            prompt_struct: *mut c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;

        fn CryptUnprotectData(
            data_in: *const DataBlob,
            data_descr: *mut *mut u16,
            optional_entropy: *const DataBlob,
            reserved: *mut c_void,
            prompt_struct: *mut c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(hmem: *mut c_void) -> *mut c_void;
    }

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    pub fn protect(plain: &str) -> std::io::Result<String> {
        let mut bytes = plain.as_bytes().to_vec();
        let input = DataBlob {
            cb_data: u32::try_from(bytes.len()).map_err(std::io::Error::other)?,
            pb_data: bytes.as_mut_ptr(),
        };
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        if unsafe {
            CryptProtectData(
                &input,
                ptr::null(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        let cipher = unsafe { std::slice::from_raw_parts(output.pb_data, output.cb_data as usize) };
        let encoded = format!("{DPAPI_PREFIX}{}", BASE64.encode(cipher));
        unsafe { LocalFree(output.pb_data.cast()) };
        Ok(encoded)
    }

    pub fn unprotect(encoded: &str) -> Option<String> {
        let b64 = encoded.strip_prefix(DPAPI_PREFIX)?;
        let mut cipher = BASE64.decode(b64).ok()?;
        let in_blob = DataBlob {
            cb_data: u32::try_from(cipher.len()).ok()?,
            pb_data: cipher.as_mut_ptr(),
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &in_blob,
                ptr::null_mut(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() {
            return None;
        }
        let slice =
            unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) };
        let plain = String::from_utf8(slice.to_vec()).ok();
        unsafe {
            LocalFree(out_blob.pb_data.cast());
        }
        plain
    }
}

pub(crate) fn protect_local_secret(value: &str) -> AppResult<String> {
    #[cfg(windows)]
    {
        Ok(dpapi::protect(value)?)
    }
    #[cfg(not(windows))]
    {
        Ok(value.to_string())
    }
}

pub(crate) fn read_local_secret(value: &str) -> Option<String> {
    #[cfg(windows)]
    {
        dpapi::unprotect(value)
    }
    #[cfg(not(windows))]
    {
        is_usable_secret(value).then(|| value.to_owned())
    }
}

fn protect_secret_for_disk(raw: &str) -> AppResult<String> {
    // auth.json is shared with native Pi, which expects plaintext API keys. Keep the
    // "dpapi:v1:" reader below for credentials written by older PRAgent builds; the next
    // save migrates them back to the Pi-compatible plaintext representation.
    let _ = DPAPI_PREFIX;
    Ok(raw.to_string())
}

fn unprotect_secret_from_disk(stored: &str) -> String {
    if !stored.starts_with(DPAPI_PREFIX) {
        return stored.to_string();
    }
    #[cfg(windows)]
    if let Some(plain) = dpapi::unprotect(stored) {
        return plain;
    }
    // Keep the ciphertext so the next save writes it back unchanged; clearing it here
    // made any later save permanently destroy the credential. Resolution skips it.
    tracing::warn!("Failed to decrypt DPAPI credential entry; keeping it unchanged (unusable on this machine).");
    stored.to_string()
}

pub(crate) fn is_usable_secret(value: &str) -> bool {
    !value.trim().is_empty() && !value.starts_with(DPAPI_PREFIX)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AuthCredential {
    ApiKey {
        key: String,
    },
    Oauth {
        access_token: Option<String>,
        refresh_token: Option<String>,
        expires_at: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        token_url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_id: Option<String>,
        /// Needed for confidential-client refreshes; absent for public PKCE clients.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_secret: Option<String>,
        #[serde(flatten)]
        extra: HashMap<String, serde_json::Value>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AuthStore {
    #[serde(flatten)]
    pub entries: HashMap<String, AuthCredential>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatusEntry {
    pub provider: String,
    pub configured: bool,
    pub source: String, // "auth.json" | "env" | "models.json" | "none"
    pub masked_preview: Option<String>,
    pub auth_type: String, // "api_key" | "oauth" | "env" | "models.json" | "local" | "none"
}

impl AuthStore {
    pub fn load(path: &Path) -> AppResult<Self> {
        if !path.exists() {
            return Ok(Self::default());
        }
        let content = std::fs::read_to_string(path)?;
        if content.trim().is_empty() {
            return Ok(Self::default());
        }
        let mut store: Self = serde_json::from_str(&content)?;
        for cred in store.entries.values_mut() {
            match cred {
                AuthCredential::ApiKey { key } => {
                    *key = unprotect_secret_from_disk(key);
                }
                AuthCredential::Oauth {
                    access_token,
                    refresh_token,
                    ..
                } => {
                    if let Some(tok) = access_token {
                        *tok = unprotect_secret_from_disk(tok);
                    }
                    if let Some(rt) = refresh_token {
                        *rt = unprotect_secret_from_disk(rt);
                    }
                }
            }
        }
        Ok(store)
    }

    pub fn save(&self, path: &Path) -> AppResult<()> {
        let mut disk_entries = self.entries.clone();
        for cred in disk_entries.values_mut() {
            match cred {
                AuthCredential::ApiKey { key } => {
                    *key = protect_secret_for_disk(key)?;
                }
                AuthCredential::Oauth {
                    access_token,
                    refresh_token,
                    ..
                } => {
                    if let Some(tok) = access_token {
                        *tok = protect_secret_for_disk(tok)?;
                    }
                    if let Some(rt) = refresh_token {
                        *rt = protect_secret_for_disk(rt)?;
                    }
                }
            }
        }
        let json = serde_json::to_string_pretty(&disk_entries)?;
        crate::config::write_file_atomic_private(path, json.as_bytes())?;
        Ok(())
    }

    pub fn resolve_api_key(
        &self,
        provider: &str,
        models_cfg: &ModelsConfig,
    ) -> Option<(String, &'static str)> {
        // 1. auth.json
        if let Some(cred) = self.entries.get(provider) {
            match cred {
                AuthCredential::ApiKey { key } if is_usable_secret(key) => {
                    return Some((key.clone(), "auth.json"));
                }
                AuthCredential::Oauth {
                    access_token: Some(tok),
                    ..
                } if is_usable_secret(tok) => {
                    return Some((tok.clone(), "auth.json"));
                }
                _ => {}
            }
        }

        // 2. Environment variables
        for env_name in env_vars_for_provider(provider) {
            if let Ok(val) = std::env::var(env_name) {
                if !val.trim().is_empty() {
                    return Some((val, "env"));
                }
            }
        }

        // 3. models.json apiKey ($ENV_VAR or literal)
        if let Some(pcfg) = models_cfg.providers.get(provider) {
            if let Some(ref raw) = pcfg.api_key {
                let trimmed = raw.trim();
                if let Some(var_name) = trimmed.strip_prefix('$') {
                    if let Ok(val) = std::env::var(var_name) {
                        if !val.trim().is_empty() {
                            return Some((val, "models.json"));
                        }
                    }
                } else if !trimmed.is_empty() {
                    return Some((trimmed.to_string(), "models.json"));
                }
            }
        }

        None
    }

    pub fn resolve_web_search_key(&self, engine: &str) -> Option<(String, &'static str)> {
        let store_key = format!("websearch:{engine}");
        if let Some(AuthCredential::ApiKey { key }) = self.entries.get(&store_key) {
            if is_usable_secret(key) {
                return Some((key.clone(), "auth.json"));
            }
        }
        for env_name in env_vars_for_web_search(engine) {
            if let Ok(val) = std::env::var(env_name) {
                if !val.trim().is_empty() {
                    return Some((val.trim().to_string(), "env"));
                }
            }
        }
        None
    }

    pub fn list_web_search_statuses(&self) -> Vec<AuthStatusEntry> {
        const ENGINES: &[&str] = &["tavily", "bocha", "brave", "serper", "exa", "searxng"];
        ENGINES
            .iter()
            .map(|engine| match self.resolve_web_search_key(engine) {
                Some((key, source)) => AuthStatusEntry {
                    provider: format!("websearch:{engine}"),
                    configured: true,
                    source: source.to_string(),
                    masked_preview: Some(mask_key(&key)),
                    auth_type: if source == "auth.json" {
                        "api_key".to_string()
                    } else {
                        source.to_string()
                    },
                },
                None => AuthStatusEntry {
                    provider: format!("websearch:{engine}"),
                    configured: false,
                    source: "none".to_string(),
                    masked_preview: None,
                    auth_type: "none".to_string(),
                },
            })
            .collect()
    }

    pub fn list_statuses(
        &self,
        providers: &[ResolvedProvider],
        models_cfg: &ModelsConfig,
    ) -> Vec<AuthStatusEntry> {
        providers
            .iter()
            .map(|p| {
                let is_oauth =
                    matches!(self.entries.get(&p.id), Some(AuthCredential::Oauth { .. }));
                match self.resolve_api_key(&p.id, models_cfg) {
                    Some((key, source)) => AuthStatusEntry {
                        provider: p.id.clone(),
                        configured: true,
                        source: source.to_string(),
                        masked_preview: Some(mask_key(&key)),
                        auth_type: if source == "auth.json" && is_oauth {
                            "oauth".to_string()
                        } else if source == "auth.json" {
                            "api_key".to_string()
                        } else {
                            source.to_string()
                        },
                    },
                    None => {
                        let is_local = reqwest::Url::parse(&p.base_url)
                            .ok()
                            .map(|u| {
                                matches!(
                                    u.host_str(),
                                    Some("localhost" | "127.0.0.1" | "::1" | "[::1]")
                                )
                            })
                            .unwrap_or(false);
                        AuthStatusEntry {
                            provider: p.id.clone(),
                            configured: is_local,
                            source: if is_local {
                                "local".to_string()
                            } else {
                                "none".to_string()
                            },
                            masked_preview: None,
                            auth_type: if is_local {
                                "local".to_string()
                            } else {
                                "none".to_string()
                            },
                        }
                    }
                }
            })
            .collect()
    }
}

fn env_vars_for_provider(provider: &str) -> &'static [&'static str] {
    match provider {
        "anthropic" => &["ANTHROPIC_API_KEY"],
        "openai" => &["OPENAI_API_KEY"],
        "google" => &["GEMINI_API_KEY", "GOOGLE_API_KEY"],
        "deepseek" => &["DEEPSEEK_API_KEY"],
        "openrouter" => &["OPENROUTER_API_KEY"],
        _ => &[],
    }
}

fn env_vars_for_web_search(engine: &str) -> &'static [&'static str] {
    match engine {
        "tavily" => &["TAVILY_API_KEY"],
        "bocha" => &["BOCHA_API_KEY"],
        "brave" => &["BRAVE_SEARCH_API_KEY", "BRAVE_API_KEY"],
        "serper" => &["SERPER_API_KEY"],
        "exa" => &["EXA_API_KEY"],
        "searxng" => &["SEARXNG_API_KEY"],
        _ => &[],
    }
}

fn mask_key(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() <= 12 {
        return "••••••••".to_string();
    }
    let prefix: String = chars[..4].iter().collect();
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    format!("{prefix}••••{suffix}")
}
