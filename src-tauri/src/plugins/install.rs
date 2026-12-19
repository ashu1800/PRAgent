//! 安装与升级只处理已检查的固定文件。内容摘要绑定预览与确认，不代表作者身份。

use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::manifest::{self, ValidatedManifest};
use super::store::{self, PluginFiles, PluginStateEntry, PluginsState};
use super::{
    bump_generation, load_installed, lock, plugin_count, same_path, AppError, AppResult,
    PluginInfo, PluginManager, MAX_INSTALLED_PLUGINS,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpgradePreview {
    installed_version: String,
    installed_digest: String,
    installed_enabled: bool,
    added_permissions: Vec<String>,
    legacy_permissions: bool,
    requires_reenable: bool,
}

impl PluginManager {
    pub(crate) fn inspect(&self, source: &str) -> AppResult<PluginInfo> {
        let path = Path::new(source.trim());
        if store::is_package(path) {
            self.checked_root()?;
            let files = store::load_package(path).map_err(AppError::InvalidArg)?;
            let upgrade = self.preview_upgrade(&files.manifest, &lock(&self.state))?;
            let mut info = files.manifest.into_info();
            info.digest = Some(files.digest);
            info.upgrade = upgrade;
            return Ok(info);
        }
        let dir = store::canonical_source_dir(source).map_err(AppError::InvalidArg)?;
        let files = store::load_plugin_meta(&dir).map_err(AppError::InvalidArg)?;
        manifest::validate_installable_plugin_id(&files.manifest.id)
            .map_err(AppError::InvalidArg)?;
        let mut info = files.manifest.into_info();
        // 开发链接和普通目录沿用原有检查规则，不将重复安装解释为升级。
        if same_path(&self.root.join(&info.id), &dir) {
            if let Some(entry) = lock(&self.state).plugins.get(&info.id) {
                info.enabled = entry.enabled && entry.digest.as_deref() == Some(&files.digest);
            }
        }
        info.digest = Some(files.digest);
        Ok(info)
    }

    fn preview_upgrade(
        &self,
        new: &ValidatedManifest,
        state: &PluginsState,
    ) -> AppResult<Option<UpgradePreview>> {
        let id = &new.id;
        let target = self.root.join(id);
        let Some(entry) = state.plugins.get(id) else {
            if fs::symlink_metadata(target).is_ok() {
                return Err(AppError::InvalidArg(format!(
                    "插件 `{id}` 缺少安装记录，不能覆盖已有目录"
                )));
            }
            return Ok(None);
        };
        if entry.development_path.is_some() {
            return Err(AppError::InvalidArg(format!(
                "插件 `{id}` 已连接开发目录，请先断开链接"
            )));
        }
        let current = load_installed(id, &target)?;
        if entry.digest.as_deref() != Some(&current.digest) {
            return Err(AppError::InvalidArg(format!(
                "已安装的插件 `{id}` 文件或记录已改变，不能直接升级"
            )));
        }
        let old = current.manifest;
        if manifest::version_parts(&new.version, "插件包 version").map_err(AppError::InvalidArg)?
            <= manifest::version_parts(&old.version, "已安装插件的版本")
                .map_err(AppError::InvalidArg)?
        {
            return Err(AppError::InvalidArg(format!(
                "插件包版本 {} 必须高于已安装版本 {}",
                new.version, old.version
            )));
        }
        let previous = old.effective_permissions();
        let added_permissions: Vec<_> = new
            .effective_permissions()
            .into_iter()
            .filter(|name| !previous.contains(name))
            .map(str::to_owned)
            .collect();
        let legacy_permissions = old.permissions.is_some() && new.permissions.is_none();
        Ok(Some(UpgradePreview {
            installed_version: old.version,
            installed_digest: current.digest,
            installed_enabled: entry.enabled,
            requires_reenable: legacy_permissions || !added_permissions.is_empty(),
            added_permissions,
            legacy_permissions,
        }))
    }

    pub(crate) fn install(&self, source: &str, expected_digest: &str) -> AppResult<PluginInfo> {
        self.install_source(source, expected_digest, None)
    }

    pub(crate) fn update(
        &self,
        source: &str,
        expected_digest: &str,
        installed_digest: &str,
        expected_enabled: bool,
    ) -> AppResult<PluginInfo> {
        self.install_source(
            source,
            expected_digest,
            Some((installed_digest, expected_enabled)),
        )
    }

    fn install_source(
        &self,
        source: &str,
        expected_digest: &str,
        installed: Option<(&str, bool)>,
    ) -> AppResult<PluginInfo> {
        self.checked_root()?;
        let expected = expected_digest.trim().to_ascii_lowercase();
        if !store::is_digest(&expected) {
            return Err(AppError::InvalidArg(
                "请提供预览返回的 64 位内容摘要".into(),
            ));
        }
        let path = Path::new(source.trim());
        let files = if store::is_package(path) {
            store::load_package(path).map_err(AppError::InvalidArg)?
        } else {
            if installed.is_some() {
                return Err(AppError::InvalidArg(
                    "升级请选择 .pragent-plugin 文件".into(),
                ));
            }
            let dir = store::canonical_source_dir(source).map_err(AppError::InvalidArg)?;
            let files = store::load_plugin_dir(&dir).map_err(AppError::InvalidArg)?;
            manifest::validate_installable_plugin_id(&files.manifest.id)
                .map_err(AppError::InvalidArg)?;
            files
        };
        if files.digest != expected {
            return Err(AppError::InvalidArg(
                "插件内容与预览不一致，请重新检查".into(),
            ));
        }

        let staged = self.root.join(format!(".install-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&staged)
            .map_err(|error| AppError::InvalidArg(format!("无法创建插件暂存目录：{error}")))?;
        let result =
            stage(&staged, &files).and_then(|()| self.commit_install(&staged, &files, installed));
        if result.is_err() {
            let _ = fs::remove_dir_all(&staged);
        }
        let enabled = result?;
        let mut info = files.manifest.into_info();
        info.enabled = enabled;
        info.digest = Some(files.digest);
        Ok(info)
    }

    /// 在生命周期锁内重新比较新旧版本、权限及启用状态；不能用安装接口覆盖已有插件。
    fn commit_install(
        &self,
        staged: &Path,
        files: &PluginFiles,
        installed: Option<(&str, bool)>,
    ) -> AppResult<bool> {
        let id = &files.manifest.id;
        let target = self.root.join(id);
        let mut generations = lock(&self.generations);
        let mut state = lock(&self.state);
        let enabled = if let Some((digest, enabled)) = installed {
            let preview = self
                .preview_upgrade(&files.manifest, &state)?
                .ok_or_else(|| AppError::InvalidArg(format!("插件 `{id}` 未安装，不能升级")))?;
            if preview.installed_digest != digest || preview.installed_enabled != enabled {
                return Err(AppError::InvalidArg(
                    "插件安装状态已变化，请重新预览".into(),
                ));
            }
            bump_generation(&mut generations, id);
            self.cancel_plugin(id);
            self.kill_service(id);
            enabled && !preview.requires_reenable
        } else {
            if fs::symlink_metadata(&target).is_ok() || state.plugins.contains_key(id) {
                return Err(AppError::InvalidArg(format!(
                    "插件 `{id}` 已安装或已连接开发目录"
                )));
            }
            if plugin_count(&self.root, &state) >= MAX_INSTALLED_PLUGINS {
                return Err(AppError::InvalidArg(format!(
                    "最多可安装或连接 {MAX_INSTALLED_PLUGINS} 个插件"
                )));
            }
            false
        };
        let mut updated = state.clone();
        updated.plugins.insert(
            id.clone(),
            PluginStateEntry {
                enabled,
                digest: Some(files.digest.clone()),
                ..Default::default()
            },
        );
        publish(&self.root, staged, &target, installed.is_some(), &updated)?;
        *state = updated;
        let prefix = format!("{id}\0");
        lock(&self.shared.ui_states).retain(|key, _| !key.starts_with(&prefix));
        Ok(enabled)
    }
}

fn stage(dir: &Path, files: &PluginFiles) -> AppResult<()> {
    fs::write(dir.join(store::MANIFEST_FILE_NAME), &files.manifest_bytes)?;
    fs::write(dir.join(store::BUNDLE_FILE_NAME), &files.bundle_bytes)?;
    if let Some(bytes) = &files.ui_bytes {
        fs::write(dir.join(store::UI_FILE_NAME), bytes)?;
    }
    if store::load_plugin_meta(dir)
        .map_err(AppError::InvalidArg)?
        .digest
        != files.digest
    {
        return Err(AppError::InvalidArg(
            "插件暂存文件已变化，请重新检查".into(),
        ));
    }
    Ok(())
}

/// 暂存和备份都在安装目录同一卷。状态原子写入成功前不删除旧版；恢复失败时保留备份。
fn publish(
    root: &Path,
    staged: &Path,
    target: &Path,
    replacing: bool,
    updated: &PluginsState,
) -> AppResult<()> {
    let backup = staged.with_extension("previous");
    if replacing {
        fs::rename(target, &backup)
            .map_err(|error| AppError::InvalidArg(format!("无法暂存旧版插件：{error}")))?;
    }
    let switched = fs::rename(staged, target);
    let result = match &switched {
        Ok(()) => store::save_state(root, updated),
        Err(error) => Err(format!("无法写入插件目录：{error}")),
    };
    if let Err(failure) = result {
        let restore = || -> std::io::Result<()> {
            if switched.is_ok() {
                fs::rename(target, staged)?;
            }
            if replacing {
                fs::rename(&backup, target)?;
            }
            Ok(())
        };
        if let Err(error) = restore() {
            let path = if replacing { &backup } else { target };
            return Err(AppError::Internal(format!(
                "{failure}；撤回安装失败：{error}，保留目录：{}",
                path.display()
            )));
        }
        return Err(AppError::InvalidArg(failure));
    }
    if replacing {
        if let Err(error) = fs::remove_dir_all(&backup) {
            tracing::warn!(target: "plugins", "插件已升级，无法清理备份 {}：{error}", backup.display());
        }
    }
    Ok(())
}
