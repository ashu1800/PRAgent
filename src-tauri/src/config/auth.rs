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
    /// Legacy model-provider OAuth entries are still parsed and written back verbatim so
    /// existing `auth.json` files keep loading. They are never used to authenticate requests;
    /// model providers now support API keys, environment variables, and `models.json` only.
    #[serde(rename = "oauth")]
    LegacyOauth {
        access_token: Option<String>,
        refresh_token: Option<String>,
        expires_at: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        token_url: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_id: Option<String>,
        /// Preserved as-is for legacy compatibility; this build never uses it.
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
    pub auth_type: String, // "api_key" | "env" | "models.json" | "local" | "none"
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
            // Legacy OAuth entries are left untouched (including DPAPI ciphertext) so a later
            // save never rewrites or migrates tokens from a format this build cannot use.
            if let AuthCredential::ApiKey { key } = cred {
                *key = unprotect_secret_from_disk(key);
            }
        }
        Ok(store)
    }

    pub fn save(&self, path: &Path) -> AppResult<()> {
        // auth.json is shared with native Pi, which expects plaintext API keys.
        // The "dpapi:v1:" reader in `load` still migrates credentials written by
        // older PRAgent builds back to that representation on the next save.
        let json = serde_json::to_string_pretty(self)?;
        crate::config::write_file_atomic_private(path, json.as_bytes())?;
        Ok(())
    }

    pub fn resolve_api_key(
        &self,
        provider: &str,
        models_cfg: &ModelsConfig,
    ) -> Option<(String, &'static str)> {
        // 1. auth.json API keys only. Legacy OAuth entries are tolerated on disk but never
        // resolved as credentials, so an old token cannot silently keep a provider working.
        if let Some(AuthCredential::ApiKey { key }) = self.entries.get(provider) {
            if is_usable_secret(key) {
                return Some((key.clone(), "auth.json"));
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
            .map(|p| match self.resolve_api_key(&p.id, models_cfg) {
                Some((key, source)) => AuthStatusEntry {
                    provider: p.id.clone(),
                    configured: true,
                    source: source.to_string(),
                    masked_preview: Some(mask_key(&key)),
                    auth_type: if source == "auth.json" {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_oauth_entries_are_tolerated_but_not_resolved() {
        let dir =
            std::env::temp_dir().join(format!("pragent_auth_compat_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("auth.json");
        std::fs::write(
            &path,
            r#"{
  "acme": { "type": "api_key", "key": "sk-live-key" },
  "legacy-gw": {
    "type": "oauth",
    "access_token": "tok-old",
    "refresh_token": "ref-old",
    "expires_at": 1,
    "token_url": "https://example.invalid/token",
    "custom": "kept"
  }
}"#,
        )
        .unwrap();

        let store = AuthStore::load(&path).unwrap();
        let (key, source) = store
            .resolve_api_key("acme", &ModelsConfig::default())
            .unwrap();
        assert_eq!(key, "sk-live-key");
        assert_eq!(source, "auth.json");
        assert!(store
            .resolve_api_key("legacy-gw", &ModelsConfig::default())
            .is_none());

        // Saving an unrelated key must keep the legacy entry intact instead of migrating it.
        store.save(&path).unwrap();
        let saved = std::fs::read_to_string(&path).unwrap();
        assert!(saved.contains("\"type\": \"oauth\""));
        assert!(saved.contains("tok-old"));
        assert!(saved.contains("ref-old"));
        assert!(saved.contains("kept"));
        assert!(!saved.contains(DPAPI_PREFIX));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
