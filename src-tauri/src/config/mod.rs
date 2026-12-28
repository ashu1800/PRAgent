pub mod auth;
pub mod fingerprints;
pub mod logging;
pub mod models;
pub mod paths;
pub mod pkce;
pub mod pricing;
pub mod project_trust;
pub(crate) mod secrets;
pub mod settings;
pub mod ui_prefs;

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::AppResult;
use auth::{AuthStatusEntry, AuthStore};
use models::{ModelsConfig, ResolvedProvider};
use paths::PiPaths;
use settings::PiSettings;
use ui_prefs::UiPreferences;

/// Writes bytes to `path` via a sibling temporary file + `sync_all` + atomic rename/replace
/// so interrupted or concurrent writes never leave corrupted or deleted JSON on disk.
pub fn write_file_atomic(path: &Path, bytes: &[u8]) -> AppResult<()> {
    write_file_atomic_internal(path, bytes, false, false, || Ok(()))
}

/// Like `write_file_atomic`, but creates the temporary file with `0o600` permissions on Unix
/// so secrets never briefly reside on disk with permissive `umask` defaults.
pub fn write_file_atomic_private(path: &Path, bytes: &[u8]) -> AppResult<()> {
    write_file_atomic_internal(path, bytes, true, false, || Ok(()))
}

/// 文件工具独用：临时文件写完后再做版本/取消校验，新建不得覆盖已有目标。
pub(crate) fn write_file_atomic_guarded(
    path: &Path,
    bytes: &[u8],
    create_only: bool,
    check: impl Fn() -> AppResult<()>,
) -> AppResult<()> {
    write_file_atomic_internal(path, bytes, false, create_only, check)
}

fn write_file_atomic_internal(
    path: &Path,
    bytes: &[u8],
    _private_mode: bool,
    create_only: bool,
    check: impl Fn() -> AppResult<()>,
) -> AppResult<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent)?;

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("config");
    let tmp_path = parent.join(format!(".{file_name}.{}.tmp", uuid::Uuid::new_v4()));
    let existing_permissions = if create_only {
        None
    } else {
        std::fs::metadata(path).ok().map(|m| m.permissions())
    };

    let write_res = (|| -> std::io::Result<()> {
        use std::io::Write;
        #[cfg(unix)]
        let mut f = {
            use std::os::unix::fs::OpenOptionsExt;
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            opts.mode(if _private_mode { 0o600 } else { 0o644 });
            opts.open(&tmp_path)?
        };
        #[cfg(not(unix))]
        let mut f = std::fs::File::create(&tmp_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        // Replacing a file must not silently change its mode/ACL. At minimum preserve the
        // original Unix mode and Windows read-only attribute; Windows DACL inheritance is
        // handled by the parent directory (see report P1-6).
        if let Some(perms) = existing_permissions {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                // Private files never inherit wider bits from a previously loose file.
                let mode = if _private_mode {
                    perms.mode() & 0o600
                } else {
                    perms.mode()
                };
                std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(mode))?;
            }
            #[cfg(windows)]
            {
                let mut tmp_perms = std::fs::metadata(&tmp_path)?.permissions();
                tmp_perms.set_readonly(perms.readonly());
                std::fs::set_permissions(&tmp_path, tmp_perms)?;
            }
        }
        Ok(())
    })();

    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(e.into());
    }

    #[cfg(windows)]
    let published = replace_file_windows(&tmp_path, path, create_only, check);
    #[cfg(not(windows))]
    let published = check().and_then(|()| {
        if create_only {
            // 同目录硬链接只在目标不存在时发布已刷盘的完整内容。
            std::fs::hard_link(&tmp_path, path)?;
            let _ = std::fs::remove_file(&tmp_path);
        } else {
            std::fs::rename(&tmp_path, path)?;
        }
        Ok(())
    });
    if published.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    published
}

#[cfg(windows)]
fn replace_file_windows(
    src: &Path,
    dst: &Path,
    create_only: bool,
    check: impl Fn() -> AppResult<()>,
) -> AppResult<()> {
    use std::os::windows::ffi::OsStrExt;
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    const ERROR_ACCESS_DENIED: i32 = 5;
    const ERROR_SHARING_VIOLATION: i32 = 32;

    extern "system" {
        fn MoveFileExW(
            lpExistingFileName: *const u16,
            lpNewFileName: *const u16,
            dwFlags: u32,
        ) -> i32;
    }

    let parent = src
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .canonicalize()?;
    let wide_path = |path: &Path| {
        let name = path.file_name().ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidInput, "Missing file name")
        })?;
        Ok::<Vec<u16>, std::io::Error>(
            parent
                .join(name)
                .as_os_str()
                .encode_wide()
                .chain(Some(0))
                .collect(),
        )
    };
    let src_w = wide_path(src)?;
    let dst_w = wide_path(dst)?;

    let flags = MOVEFILE_WRITE_THROUGH
        | if create_only {
            0
        } else {
            MOVEFILE_REPLACE_EXISTING
        };
    for attempt in 0..5u64 {
        check()?;
        let ok = unsafe { MoveFileExW(src_w.as_ptr(), dst_w.as_ptr(), flags) };
        if ok != 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        if attempt < 4
            && matches!(
                err.raw_os_error(),
                Some(ERROR_SHARING_VIOLATION) | Some(ERROR_ACCESS_DENIED)
            )
        {
            std::thread::sleep(std::time::Duration::from_millis(10 * (attempt + 1)));
            continue;
        }
        return Err(err.into());
    }
    unreachable!()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigBundle {
    pub agent_dir: String,
    pub global_settings: PiSettings,
    pub project_settings: Option<PiSettings>,
    pub effective_settings: PiSettings,
    pub models_config: ModelsConfig,
    pub resolved_providers: Vec<ResolvedProvider>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub model_fingerprints: Vec<fingerprints::ModelFingerprint>,
    pub auth_statuses: Vec<AuthStatusEntry>,
    #[serde(default)]
    pub web_search_statuses: Vec<AuthStatusEntry>,
    pub ui_prefs: UiPreferences,
}

pub fn load_config_bundle(cwd: Option<&std::path::Path>) -> AppResult<ConfigBundle> {
    let paths = PiPaths::resolve();
    let mut global_settings = settings::load_settings(&paths.global_settings_path())?;
    let trust = cwd.and_then(|dir| project_trust::ProjectTrust::inspect(&paths, dir).ok());
    let mut project_settings = cwd
        .map(|dir| settings::load_project_settings_for_trust(&paths, dir, trust.as_ref()))
        .transpose()?
        .flatten();
    // 旧版权限字段保留在磁盘上，不再作为可编辑的设置传给前端。
    global_settings.unknown_fields.remove("permissionMode");
    if let Some(project) = &mut project_settings {
        project.unknown_fields.remove("permissionMode");
    }
    let effective_settings = settings::merge_settings(&global_settings, project_settings.as_ref());
    let models_config = models::load_models_config(&paths.models_path())?;
    let mut resolved_providers = models::build_configured_providers(&models_config);
    let auth_store = AuthStore::load(&paths.auth_path())?;
    let auth_statuses = auth_store.list_statuses(&resolved_providers, &models_config);
    resolved_providers.retain(|provider| !models_config.providers[&provider.id].disabled);
    if let Some(scope) = effective_settings.enabled_models.as_deref() {
        for provider in &mut resolved_providers {
            provider
                .models
                .retain(|model| models::is_model_enabled(Some(scope), &provider.id, &model.id));
        }
        resolved_providers.retain(|provider| !provider.models.is_empty());
    }
    let model_fingerprints =
        fingerprints::list(&paths, &resolved_providers, &models_config, &auth_store);
    let web_search_statuses = auth_store.list_web_search_statuses();
    let ui_prefs = ui_prefs::load_ui_prefs(&paths.ui_prefs_path())?;

    // Security invariant: the webview never receives models.json API keys. `auth_statuses`
    // above still reflects them (masked), and `config_save_models` re-merges the on-disk
    // value by provider id, so stripping here is lossless for the UI round-trip.
    let mut redacted_models_config = models_config.clone();
    for (provider_id, provider) in redacted_models_config.providers.iter_mut() {
        for profile in &mut provider.api_keys {
            let entry = AuthStore::profile_entry_key(provider_id, Some(&profile.id));
            profile.has_api_key = auth_store.entries.contains_key(&entry);
        }
        provider.has_api_key = provider
            .api_key
            .as_deref()
            .is_some_and(|k| !k.trim().is_empty())
            || provider.api_keys.iter().any(|profile| profile.has_api_key)
            || auth_store.entries.contains_key(provider_id);
        provider.api_key = None;
    }

    Ok(ConfigBundle {
        agent_dir: paths.agent_dir.to_string_lossy().to_string(),
        global_settings,
        project_settings,
        effective_settings,
        models_config: redacted_models_config,
        resolved_providers,
        model_fingerprints,
        auth_statuses,
        web_search_statuses,
        ui_prefs,
    })
}
