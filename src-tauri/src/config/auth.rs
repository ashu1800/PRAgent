use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::config::models::{ModelsConfig, ResolvedModel, ResolvedProvider};
use crate::config::secrets::{is_protected, read_secret, remove_secret, SecretWrites};
use crate::error::AppResult;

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
        let content = match std::fs::read_to_string(path) {
            Ok(content) => content,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Self::default())
            }
            Err(error) => return Err(error.into()),
        };
        if content.trim().is_empty() {
            return Ok(Self::default());
        }
        Ok(serde_json::from_str(&content)?)
    }

    // 桌面和 CLI 串行修改同一份配置，避免覆盖更新或回收另一进程仍要写入的引用。
    fn update(path: &Path, edit: impl FnOnce(&mut Self) -> AppResult<bool>) -> AppResult<bool> {
        let lock_path = path.with_extension("lock");
        if let Some(parent) = lock_path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)?;
        }
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(lock_path)?;
        lock.lock()?;
        let mut store = Self::load(path)?;
        if !edit(&mut store)? {
            return Ok(false);
        }
        store.save(path)?;
        Ok(true)
    }

    pub fn set_api_key(path: &Path, provider: String, api_key: Option<String>) -> AppResult<bool> {
        Self::set_api_key_profile(path, provider, None, api_key)
    }

    /// Maps a profile `key_id` to its `auth.json` entry key.
    /// `"default"` and `None` share the provider's primary entry so UI profile ids and
    /// legacy/default credentials never diverge into a separate `::key:default` slot.
    pub(crate) fn profile_entry_key(provider: &str, key_id: Option<&str>) -> String {
        match key_id
            .map(str::trim)
            .filter(|id| !id.is_empty() && *id != "default")
        {
            Some(id) => format!("{provider}::key:{id}"),
            None => provider.to_owned(),
        }
    }

    pub fn set_api_key_profile(
        path: &Path,
        provider: String,
        key_id: Option<String>,
        api_key: Option<String>,
    ) -> AppResult<bool> {
        let entry = Self::profile_entry_key(&provider, key_id.as_deref());
        Self::update(path, |store| {
            match api_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(key) if is_protected(key) => Err(crate::error::AppError::InvalidArg(
                    "请输入实际 API Key，而不是保存后的凭据引用".into(),
                )),
                Some(key) => {
                    store.entries.insert(
                        entry,
                        AuthCredential::ApiKey {
                            key: key.to_owned(),
                        },
                    );
                    Ok(true)
                }
                None => Ok(store.entries.remove(&entry).is_some()),
            }
        })
    }

    pub fn migrate_api_keys(path: &Path) -> AppResult<bool> {
        Self::update(path, |store| {
            Ok(store
                .api_keys()
                .any(|(_, key)| !key.trim().is_empty() && !is_protected(key)))
        })
    }

    fn api_keys(&self) -> impl Iterator<Item = (&str, &str)> {
        self.entries
            .iter()
            .filter_map(|(provider, credential)| match credential {
                AuthCredential::ApiKey { key } => Some((provider.as_str(), key.as_str())),
                _ => None,
            })
    }

    pub fn save(&self, path: &Path) -> AppResult<()> {
        let previous = Self::load(path)?;
        let mut stored = self.clone();
        let mut writes = SecretWrites::default();
        for credential in stored.entries.values_mut() {
            if let AuthCredential::ApiKey { key } = credential {
                if !key.trim().is_empty() && !is_protected(key) {
                    *key = writes.protect(key)?;
                }
            }
        }
        let json = serde_json::to_string_pretty(&stored)?;
        crate::config::write_file_atomic_private(path, json.as_bytes())?;
        writes.commit();
        for (provider, old) in previous.api_keys() {
            if !matches!(stored.entries.get(provider), Some(AuthCredential::ApiKey { key }) if key == old)
            {
                remove_secret(old);
            }
        }
        Ok(())
    }

    pub fn resolve_api_key(
        &self,
        provider: &str,
        models_cfg: &ModelsConfig,
    ) -> Option<(String, &'static str)> {
        self.resolve_api_key_for_model(provider, None, models_cfg)
    }

    pub(crate) fn resolve_model_key(
        &self,
        model: &ResolvedModel,
        config: &ModelsConfig,
    ) -> Option<String> {
        self.resolve_api_key_for_model(&model.provider, config.model_key_id(model), config)
            .map(|(key, _)| key)
    }

    pub fn resolve_api_key_for_model(
        &self,
        provider: &str,
        key_id: Option<&str>,
        models_cfg: &ModelsConfig,
    ) -> Option<(String, &'static str)> {
        if let Some(key_id) = key_id
            .map(str::trim)
            .filter(|id| !id.is_empty() && *id != "default")
        {
            let profiles = models_cfg
                .providers
                .get(provider)
                .map(|p| p.api_keys.as_slice())
                .unwrap_or_default();
            // 有密钥列表时只允许已声明的绑定，不读取已移除的条目，也不串用主密钥。
            if !profiles.is_empty() && !profiles.iter().any(|key| key.id == key_id) {
                return None;
            }
            let profile_entry = Self::profile_entry_key(provider, Some(key_id));
            if let Some(AuthCredential::ApiKey { key }) = self.entries.get(&profile_entry) {
                if let Some(plain) = read_secret(key).filter(|value| !value.trim().is_empty()) {
                    return Some((plain, "auth.json"));
                }
            }
            if !profiles.is_empty() {
                return None;
            }
        }

        // 1. auth.json API keys only. Legacy OAuth entries are tolerated on disk but never
        // resolved as credentials, so an old token cannot silently keep a provider working.
        if let Some(AuthCredential::ApiKey { key }) = self.entries.get(provider) {
            if let Some(plain) = read_secret(key).filter(|value| !value.trim().is_empty()) {
                return Some((plain, "auth.json"));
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
            if let Some(plain) = read_secret(key).filter(|value| !value.trim().is_empty()) {
                return Some((plain, "auth.json"));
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
        const ENGINES: &[&str] = &[
            "tavily", "bocha", "brave", "serper", "exa", "searxng", "keenable",
        ];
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
        "keenable" => &["KEENABLE_API_KEY"],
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
    fn migrate_keeps_unreadable_entries_and_is_idempotent() {
        let dir = std::env::temp_dir().join(format!("pragent-auth-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("auth.json");
        std::fs::write(&path, r#"{"legacy":{"type":"api_key","key":"test-plain-key"},"unavailable":{"type":"api_key","key":"dpapi:v1:invalid"}}"#).unwrap();
        assert!(AuthStore::migrate_api_keys(&path).unwrap());
        assert!(!AuthStore::migrate_api_keys(&path).unwrap());
        let disk = std::fs::read_to_string(&path).unwrap();
        assert!(!disk.contains("test-plain-key"));
        assert!(disk.contains("dpapi:v1:invalid"));
        let store = AuthStore::load(&path).unwrap();
        let models = ModelsConfig::default();
        assert_eq!(
            store.resolve_api_key("legacy", &models),
            Some(("test-plain-key".into(), "auth.json"))
        );
        assert!(store.resolve_api_key("unavailable", &models).is_none());
        AuthStore::set_api_key(&path, "legacy".into(), None).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn key_profiles_are_saved_and_resolved_without_breaking_default_key() {
        let dir =
            std::env::temp_dir().join(format!("pragent-auth-profile-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("auth.json");
        AuthStore::set_api_key(&path, "acme".into(), Some("default-key".into())).unwrap();
        AuthStore::set_api_key_profile(
            &path,
            "acme".into(),
            Some("team-b".into()),
            Some("team-b-key".into()),
        )
        .unwrap();
        let store = AuthStore::load(&path).unwrap();
        let models = ModelsConfig::default();
        assert_eq!(
            store.resolve_api_key_for_model("acme", Some("team-b"), &models),
            Some(("team-b-key".into(), "auth.json"))
        );
        assert_eq!(
            store.resolve_api_key_for_model("acme", Some("default"), &models),
            Some(("default-key".into(), "auth.json"))
        );
        AuthStore::set_api_key_profile(&path, "acme".into(), Some("team-b".into()), None).unwrap();
        assert_eq!(
            AuthStore::load(&path).unwrap().resolve_api_key_for_model(
                "acme",
                Some("team-b"),
                &models
            ),
            Some(("default-key".into(), "auth.json"))
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn default_profile_id_maps_to_primary_entry() {
        assert_eq!(AuthStore::profile_entry_key("acme", None), "acme");
        assert_eq!(
            AuthStore::profile_entry_key("acme", Some("default")),
            "acme"
        );
        assert_eq!(AuthStore::profile_entry_key("acme", Some("")), "acme");
        assert_eq!(
            AuthStore::profile_entry_key("acme", Some("team-b")),
            "acme::key:team-b"
        );

        let dir =
            std::env::temp_dir().join(format!("pragent-auth-default-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("auth.json");
        AuthStore::set_api_key(&path, "acme".into(), Some("primary-key".into())).unwrap();
        AuthStore::set_api_key_profile(
            &path,
            "acme".into(),
            Some("team-b".into()),
            Some("team-b-key".into()),
        )
        .unwrap();

        // Updating the UI's "default" profile id updates the primary key, never a separate slot.
        AuthStore::set_api_key_profile(
            &path,
            "acme".into(),
            Some("default".into()),
            Some("rotated-primary".into()),
        )
        .unwrap();
        let store = AuthStore::load(&path).unwrap();
        assert!(!store.entries.contains_key("acme::key:default"));
        assert_eq!(
            store.resolve_api_key("acme", &ModelsConfig::default()),
            Some(("rotated-primary".into(), "auth.json"))
        );
        assert_eq!(
            store.resolve_api_key_for_model("acme", Some("team-b"), &ModelsConfig::default()),
            Some(("team-b-key".into(), "auth.json"))
        );

        // Removing a named profile leaves the primary default key intact.
        AuthStore::set_api_key_profile(&path, "acme".into(), Some("team-b".into()), None).unwrap();
        assert_eq!(
            AuthStore::load(&path)
                .unwrap()
                .resolve_api_key("acme", &ModelsConfig::default()),
            Some(("rotated-primary".into(), "auth.json"))
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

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
        assert!(!saved.contains("sk-live-key"));
        assert_eq!(
            AuthStore::load(&path)
                .unwrap()
                .resolve_api_key("acme", &ModelsConfig::default()),
            Some(("sk-live-key".into(), "auth.json"))
        );
        AuthStore::set_api_key(&path, "acme".into(), None).unwrap();

        let _ = std::fs::remove_dir_all(&dir);
    }
}
