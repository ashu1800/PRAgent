//! 本地插件宿主：安装、启停、卸载、贡献数据与受控 Node 调用。
//!
//! 设计约束：
//! - 安装目录固定为 `<agent_dir>/plugins/<pluginId>`，只复制 `plugin.json` 与
//!   固定文件名的 `bundle.mjs`，其它文件一律不复制；
//! - 安装后默认禁用，只有用户显式启用才会执行插件代码；
//! - 安装/启用使用 `plugin.json + bundle.mjs` 的 SHA-256 摘要绑定同一份字节，
//!   重启后仍能发现文件被替换；
//! - 这是进程边界而不是系统沙箱，也没有宿主特权动作。同一用户的其它进程理论上
//!   仍可在摘要校验与 Node 打开文件之间替换字节，宿主不对此做虚假承诺。

mod manifest;
mod runtime;
mod store;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::resources::prompts::PromptTemplateInfo;

use store::{
    compute_files_digest, ensure_plain_directory, load_plugin_dir, load_plugin_meta, load_state,
    save_state, PluginMeta, PluginStateEntry, PluginsState, BUNDLE_FILE_NAME,
};

/// 已安装插件数量上限，避免一个被污染的目录拖垮列表/扫描。
const MAX_INSTALLED_PLUGINS: usize = 64;
/// 单次目录扫描最多查看的条目数（含无效条目）。
const MAX_SCANNED_ENTRIES: usize = 256;
/// 全局并发与单插件并发上限。
const MAX_CONCURRENT_INVOCATIONS: usize = 4;
const MAX_CONCURRENT_PER_PLUGIN: usize = 2;
/// 等待并发配额的上限；真正执行仍受 runtime 的 30 秒总预算约束。
const SEMAPHORE_WAIT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginCommand {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginPrompt {
    pub id: String,
    pub title: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginField {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginPanelAction {
    pub command: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginPanel {
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fields: Vec<PluginField>,
    #[serde(default)]
    pub actions: Vec<PluginPanelAction>,
}

/// 对外返回的插件信息：清单字段原样扁平展开，再附加宿主状态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginInfo {
    pub api_version: u32,
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commands: Vec<PluginCommand>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prompts: Vec<PluginPrompt>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub panels: Vec<PluginPanel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub development_path: Option<String>,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl manifest::ValidatedManifest {
    fn into_info(self) -> PluginInfo {
        PluginInfo {
            api_version: self.api_version,
            id: self.id,
            name: self.name,
            version: self.version,
            description: self.description,
            commands: self.commands,
            prompts: self.prompts,
            panels: self.panels,
            development_path: None,
            enabled: false,
            digest: None,
            error: None,
        }
    }
}

/// `command/run` 的返回值；字段都可缺省。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginInvokeResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    /// 仅开发链接启用时回传 stderr，最长 4 KiB。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub debug_log: Option<String>,
    /// 开发模式下的受限错误摘要；生产安装始终由 IPC 报错。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub debug_error: Option<String>,
}

pub(crate) struct PluginManager {
    root: PathBuf,
    state: Mutex<PluginsState>,
    /// 生命周期锁：启停/卸载与在途调用注册必须串行，避免“取消后又有旧令牌入队”。
    generations: Mutex<HashMap<String, u64>>,
    running: Mutex<HashMap<String, HashMap<u64, CancellationToken>>>,
    next_call: AtomicU64,
    per_plugin: Mutex<HashMap<String, Arc<Semaphore>>>,
    global: Arc<Semaphore>,
}

impl PluginManager {
    pub(crate) fn new(root: PathBuf) -> Self {
        // 目录不存在时按空状态处理；创建失败留给首次安装报出可操作错误。
        let _ = std::fs::create_dir_all(&root);
        let state = load_state(&root);
        Self {
            root,
            state: Mutex::new(state),
            generations: Mutex::new(HashMap::new()),
            running: Mutex::new(HashMap::new()),
            next_call: AtomicU64::new(1),
            per_plugin: Mutex::new(HashMap::new()),
            global: Arc::new(Semaphore::new(MAX_CONCURRENT_INVOCATIONS)),
        }
    }

    pub(crate) fn inspect(&self, source: &str) -> AppResult<PluginInfo> {
        let dir = store::canonical_source_dir(source).map_err(AppError::InvalidArg)?;
        let files = load_plugin_meta(&dir).map_err(AppError::InvalidArg)?;
        manifest::validate_installable_plugin_id(&files.manifest.id)
            .map_err(AppError::InvalidArg)?;
        let mut info = files.manifest.into_info();
        info.digest = Some(files.digest.clone());

        // 只有当 source 就是该 id 的已安装目录时，才回填已启用状态。
        let installed = self.root.join(&info.id);
        if same_path(&installed, &dir) {
            let state = lock(&self.state);
            if let Some(entry) = state.plugins.get(&info.id) {
                info.enabled =
                    entry.enabled && entry.digest.as_deref() == Some(files.digest.as_str());
            }
        }
        Ok(info)
    }

    pub(crate) fn install(&self, source: &str, expected_digest: &str) -> AppResult<PluginInfo> {
        self.checked_root()?;
        let expected = expected_digest.trim().to_ascii_lowercase();
        if !store::is_digest(&expected) {
            return Err(AppError::InvalidArg(
                "expectedDigest must be the 64-character digest returned by plugin_inspect"
                    .to_string(),
            ));
        }
        let dir = store::canonical_source_dir(source).map_err(AppError::InvalidArg)?;
        let files = load_plugin_dir(&dir).map_err(AppError::InvalidArg)?;
        if files.digest != expected {
            return Err(AppError::InvalidArg(
                "plugin source changed since inspection; inspect the plugin again".to_string(),
            ));
        }
        manifest::validate_installable_plugin_id(&files.manifest.id)
            .map_err(AppError::InvalidArg)?;
        if installed_plugin_dirs(&self.root).len() >= MAX_INSTALLED_PLUGINS {
            return Err(AppError::InvalidArg(format!(
                "at most {MAX_INSTALLED_PLUGINS} plugins can be installed"
            )));
        }

        let target = self.root.join(&files.manifest.id);
        if std::fs::symlink_metadata(&target).is_ok() {
            return Err(AppError::InvalidArg(format!(
                "plugin `{}` is already installed",
                files.manifest.id
            )));
        }

        // 先复制到同目录下的临时目录，校验字节数后再原子改名，避免半个插件可见。
        let temp = self.root.join(format!(".install-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp).map_err(|error| {
            AppError::InvalidArg(format!(
                "failed to create plugin staging directory: {error}"
            ))
        })?;
        let copy_result =
            std::fs::write(temp.join(store::MANIFEST_FILE_NAME), &files.manifest_bytes)
                .and_then(|()| std::fs::write(temp.join(BUNDLE_FILE_NAME), &files.bundle_bytes));
        if let Err(error) = copy_result {
            let _ = std::fs::remove_dir_all(&temp);
            return Err(AppError::InvalidArg(format!(
                "failed to stage plugin files: {error}"
            )));
        }
        let copied_digest = std::fs::read(temp.join(store::MANIFEST_FILE_NAME))
            .ok()
            .zip(std::fs::read(temp.join(BUNDLE_FILE_NAME)).ok())
            .map(|(manifest, bundle)| compute_files_digest(&manifest, &bundle));
        if copied_digest.as_deref() != Some(files.digest.as_str()) {
            let _ = std::fs::remove_dir_all(&temp);
            return Err(AppError::InvalidArg(
                "plugin files changed while staging; inspect the plugin again".to_string(),
            ));
        }

        // 与启停/卸载共用生命周期锁：重新检查目标名与数量后再原子改名并写状态，
        // 避免同进程内两个并发安装互相覆盖或绕过数量上限。
        let _lifecycle = lock(&self.generations);
        let mut state = lock(&self.state);
        if plugin_count(&self.root, &state) >= MAX_INSTALLED_PLUGINS {
            let _ = std::fs::remove_dir_all(&temp);
            return Err(AppError::InvalidArg(format!(
                "at most {MAX_INSTALLED_PLUGINS} plugins can be installed"
            )));
        }
        if std::fs::symlink_metadata(&target).is_ok()
            || state.plugins.contains_key(&files.manifest.id)
        {
            let _ = std::fs::remove_dir_all(&temp);
            return Err(AppError::InvalidArg(format!(
                "plugin `{}` is already installed",
                files.manifest.id
            )));
        }
        if let Err(error) = std::fs::rename(&temp, &target) {
            let _ = std::fs::remove_dir_all(&temp);
            return Err(AppError::InvalidArg(format!(
                "failed to install plugin `{}`: {error}",
                files.manifest.id
            )));
        }

        let snapshot = state.clone();
        state.plugins.insert(
            files.manifest.id.clone(),
            PluginStateEntry {
                enabled: false,
                digest: Some(files.digest.clone()),
                ..Default::default()
            },
        );
        if let Err(error) = save_state(&self.root, &state) {
            *state = snapshot;
            drop(state);
            let _ = std::fs::remove_dir_all(&target);
            return Err(AppError::InvalidArg(error));
        }
        drop(state);

        let mut info = files.manifest.into_info();
        info.enabled = false;
        info.digest = Some(files.digest);
        Ok(info)
    }

    /// 只登记目录，用户随后显式启用该路径下的构建产物。
    pub(crate) fn link_development(
        &self,
        source: &str,
        expected_digest: &str,
    ) -> AppResult<PluginInfo> {
        self.checked_root()?;
        let dir = store::canonical_source_dir(source).map_err(AppError::InvalidArg)?;
        let root = std::fs::canonicalize(&self.root)
            .map_err(|error| AppError::InvalidArg(error.to_string()))?;
        if dir.starts_with(root) {
            return Err(AppError::InvalidArg(
                "development source must be outside the plugin installation directory".into(),
            ));
        }
        let files = load_plugin_meta(&dir).map_err(AppError::InvalidArg)?;
        if !files.digest.eq_ignore_ascii_case(expected_digest.trim()) {
            return Err(AppError::InvalidArg(
                "plugin source changed since inspection; inspect the plugin again".into(),
            ));
        }
        let id = files.manifest.id.clone();
        manifest::validate_installable_plugin_id(&id).map_err(AppError::InvalidArg)?;
        let _lifecycle = lock(&self.generations);
        let mut state = lock(&self.state);
        if std::fs::symlink_metadata(self.root.join(&id)).is_ok() || state.plugins.contains_key(&id)
        {
            return Err(AppError::InvalidArg(format!(
                "plugin `{id}` is already installed or linked"
            )));
        }
        if plugin_count(&self.root, &state) >= MAX_INSTALLED_PLUGINS {
            return Err(AppError::InvalidArg(format!(
                "at most {MAX_INSTALLED_PLUGINS} plugins can be installed or linked"
            )));
        }
        let mut updated = state.clone();
        updated.plugins.insert(
            id,
            PluginStateEntry {
                development_path: Some(dir.clone()),
                ..Default::default()
            },
        );
        save_state(&self.root, &updated).map_err(AppError::InvalidArg)?;
        *state = updated;
        let mut info = files.manifest.into_info();
        info.development_path = Some(dir.to_string_lossy().into_owned());
        Ok(info)
    }

    pub(crate) fn list_development(&self) -> AppResult<Vec<PluginInfo>> {
        self.checked_root()?;
        let state = lock(&self.state).clone();
        Ok(development_infos(&state).collect())
    }

    pub(crate) fn list(&self) -> AppResult<Vec<PluginInfo>> {
        self.checked_root()?;
        let dirs = installed_plugin_dirs(&self.root);
        let state = lock(&self.state).clone();
        let mut out = Vec::with_capacity(dirs.len().min(MAX_INSTALLED_PLUGINS));
        for (id, dir) in dirs.into_iter().take(MAX_INSTALLED_PLUGINS) {
            let entry = state.plugins.get(&id);
            if entry.is_some_and(|entry| entry.development_path.is_some()) {
                continue;
            }
            match load_manifest_only(&dir) {
                Ok(manifest) => {
                    if manifest.id != id {
                        out.push(degraded_info(
                            id.clone(),
                            dir.clone(),
                            &format!(
                                "plugin directory `{id}` contains manifest id `{}`",
                                manifest.id
                            ),
                        ));
                        continue;
                    }
                    let mut info = manifest.into_info();
                    if entry.map(|entry| entry.enabled).unwrap_or(false) {
                        // 仅已启用候选才读取 bundle 并验证摘要，避免禁用插件也承担
                        // 每次列表的完整文件读取成本。
                        match load_plugin_meta(&dir) {
                            Ok(files)
                                if entry.and_then(|e| e.digest.as_deref())
                                    == Some(files.digest.as_str()) =>
                            {
                                info.enabled = true;
                                info.digest = Some(files.digest);
                            }
                            Ok(files) => {
                                info.enabled = false;
                                info.digest = Some(files.digest);
                                info.error = Some(
                                    "plugin files changed since installation; reinstall before enabling"
                                        .to_string(),
                                );
                            }
                            Err(error) => {
                                info.enabled = false;
                                info.error = Some(error);
                            }
                        }
                    } else {
                        info.enabled = false;
                        info.digest = entry.and_then(|entry| entry.digest.clone());
                    }
                    out.push(info);
                }
                Err(error) => out.push(degraded_info(id, dir, &error)),
            }
        }
        out.extend(development_infos(&state));
        out.sort_by(|left, right| left.id.cmp(&right.id));
        Ok(out)
    }

    pub(crate) fn set_enabled(&self, id: &str, enabled: bool) -> AppResult<PluginInfo> {
        manifest::validate_plugin_id(id).map_err(AppError::InvalidArg)?;
        self.checked_root()?;
        let mut generations = lock(&self.generations);
        let dev_dir = lock(&self.state)
            .plugins
            .get(id)
            .and_then(|entry| entry.development_path.clone());
        if let Some(dir) = dev_dir {
            if enabled {
                load_development_meta(id, &dir).map_err(AppError::InvalidArg)?;
            }
            let mut state = lock(&self.state);
            let mut updated = state.clone();
            updated
                .plugins
                .get_mut(id)
                .expect("linked entry exists")
                .enabled = enabled;
            save_state(&self.root, &updated).map_err(AppError::InvalidArg)?;
            *state = updated;
            bump_generation(&mut generations, id);
            self.cancel_plugin(id);
            let info = development_info(id, &dir, enabled);
            drop(state);
            return Ok(info);
        }
        let dir = self.root.join(id);
        ensure_plain_directory(&dir, "installed plugin").map_err(AppError::NotFound)?;

        if !enabled {
            // 顺序很重要：先持久化禁用状态，再取消在途调用；两者都在生命周期锁内，
            // 因此不会出现“取消后又有旧令牌入队”的窗口。禁用对损坏插件也有效。
            let mut state = lock(&self.state);
            let snapshot = state.clone();
            let entry = state.plugins.entry(id.to_string()).or_default();
            entry.enabled = false;
            if let Err(error) = save_state(&self.root, &state) {
                *state = snapshot;
                return Err(AppError::InvalidArg(error));
            }
            bump_generation(&mut generations, id);
            drop(state);
            self.cancel_plugin(id);
            return self.info_for_id(id);
        }

        let files = load_installed(id, &dir)?;
        let mut state = lock(&self.state);
        let snapshot = state.clone();
        let entry = state.plugins.get_mut(id).ok_or_else(|| {
            AppError::InvalidArg(
                "plugin installation record is missing; reinstall before enabling".into(),
            )
        })?;
        match entry.digest.as_deref() {
            Some(digest) if digest == files.digest => {}
            Some(_) => {
                return Err(AppError::InvalidArg(
                    "plugin files changed since installation; reinstall before enabling".into(),
                ))
            }
            None => {
                return Err(AppError::InvalidArg(
                    "plugin installation digest is missing; reinstall before enabling".into(),
                ))
            }
        }
        entry.enabled = true;
        if let Err(error) = save_state(&self.root, &state) {
            *state = snapshot;
            return Err(AppError::InvalidArg(error));
        }
        // 重新启用也推进代数，使禁用前已排队但尚未执行的旧调用失效。
        bump_generation(&mut generations, id);
        drop(state);
        drop(generations);

        let mut info = files.manifest.into_info();
        info.enabled = true;
        info.digest = Some(files.digest);
        Ok(info)
    }

    pub(crate) fn uninstall(&self, id: &str) -> AppResult<()> {
        manifest::validate_plugin_id(id).map_err(AppError::InvalidArg)?;
        self.checked_root()?;
        let mut generations = lock(&self.generations);
        let mut state = lock(&self.state);
        if development_entry(&state, id).is_some() {
            let mut updated = state.clone();
            updated.plugins.remove(id);
            save_state(&self.root, &updated).map_err(AppError::InvalidArg)?;
            *state = updated;
            bump_generation(&mut generations, id);
            self.cancel_plugin(id);
            return Ok(());
        }
        let dir = self.root.join(id);
        ensure_plain_directory(&dir, "installed plugin").map_err(AppError::NotFound)?;
        if let Some(entry) = state.plugins.get_mut(id) {
            if entry.enabled {
                entry.enabled = false;
                if let Err(error) = save_state(&self.root, &state) {
                    state.plugins.get_mut(id).expect("entry exists").enabled = true;
                    return Err(AppError::InvalidArg(error));
                }
            }
        }
        bump_generation(&mut generations, id);
        drop(state);
        self.cancel_plugin(id);
        // 若删除失败，保留已禁用的安装记录及原摘要，允许用户重试卸载。
        remove_plugin_dir(&dir)?;
        let mut state = lock(&self.state);
        if let Some(entry) = state.plugins.remove(id) {
            if let Err(error) = save_state(&self.root, &state) {
                state.plugins.insert(id.to_owned(), entry);
                return Err(AppError::InvalidArg(error));
            }
        }
        Ok(())
    }

    /// 执行插件命令。登记时检查启用状态，拿到配额后再验证磁盘摘要与代数；
    /// 禁用/卸载先持久化状态，再取消令牌，并用代数阻止旧排队调用在重新启用后执行。
    pub(crate) async fn invoke(
        &self,
        id: &str,
        command: &str,
        args: &str,
        inputs: HashMap<String, String>,
    ) -> AppResult<PluginInvokeResult> {
        manifest::validate_plugin_id(id).map_err(AppError::InvalidArg)?;
        runtime::validate_invoke_inputs(command, args, &inputs).map_err(AppError::InvalidArg)?;
        self.checked_root()?;
        let (call_id, token, generation, dev_dir) = self.enroll(id)?;
        let _guard = RunningGuard {
            manager: self,
            plugin_id: id.to_string(),
            call_id,
        };

        let per_plugin = self.plugin_semaphore(id);
        let per_permit = acquire_permit(per_plugin, &token, "plugin")
            .await
            .map_err(AppError::Tool)?;
        let global_permit = acquire_permit(Arc::clone(&self.global), &token, "plugin host")
            .await
            .map_err(AppError::Tool)?;

        // 配额到手后再检查真实文件，以发现排队期间完成的构建。
        let development = dev_dir.is_some();
        let dir = dev_dir.unwrap_or_else(|| self.root.join(id));
        let load_id = id.to_owned();
        let files_result = tokio::task::spawn_blocking(move || {
            if development {
                load_development_meta(&load_id, &dir).map_err(AppError::InvalidArg)
            } else {
                load_installed(&load_id, &dir)
            }
        })
        .await
        .map_err(|error| AppError::Internal(error.to_string()))?;
        let result = async {
            let files = files_result?;
            self.confirm_enrolled(id, Some(&files.digest), generation, &token)?;
            if !files
                .manifest
                .commands
                .iter()
                .any(|declared| declared.id == command)
            {
                return Err(AppError::InvalidArg(format!(
                    "plugin `{id}` does not declare command `{command}`"
                )));
            }
            runtime::invoke(&files.dir, command, args, &inputs, &token, development)
                .await
                .map_err(AppError::Tool)
        }
        .await;
        self.confirm_enrolled(id, None, generation, &token)?;
        drop((per_permit, global_permit));
        match result {
            Err(error) if development => Ok(runtime::debug_failure(&error.to_string())),
            result => result,
        }
    }

    fn checked_root(&self) -> AppResult<&Path> {
        ensure_plain_directory(&self.root, "plugins directory").map_err(AppError::InvalidArg)?;
        Ok(&self.root)
    }

    fn enroll(&self, id: &str) -> AppResult<(u64, CancellationToken, u64, Option<PathBuf>)> {
        let generations = lock(&self.generations);
        let state = lock(&self.state);
        let entry = enabled_entry(&state, id)?;
        let call_id = self.next_call.fetch_add(1, Ordering::SeqCst);
        let token = CancellationToken::new();
        lock(&self.running)
            .entry(id.to_string())
            .or_default()
            .insert(call_id, token.clone());
        let generation = generations.get(id).copied().unwrap_or(0);
        Ok((call_id, token, generation, entry.development_path.clone()))
    }

    fn confirm_enrolled(
        &self,
        id: &str,
        digest: Option<&str>,
        generation: u64,
        token: &CancellationToken,
    ) -> AppResult<()> {
        let generations = lock(&self.generations);
        let state = lock(&self.state);
        if token.is_cancelled() {
            return Err(AppError::Tool(
                "plugin invocation was cancelled".to_string(),
            ));
        }
        if generations.get(id).copied().unwrap_or(0) != generation {
            return Err(AppError::InvalidArg(format!(
                "plugin `{id}` state changed while queued; retry the command"
            )));
        }
        let entry = enabled_entry(&state, id)?;
        if entry.development_path.is_none()
            && digest.is_some_and(|digest| entry.digest.as_deref() != Some(digest))
        {
            return Err(AppError::InvalidArg(format!(
                "plugin `{id}` files changed since installation; reinstall before enabling"
            )));
        }
        Ok(())
    }

    fn info_for_id(&self, id: &str) -> AppResult<PluginInfo> {
        let dir = self.root.join(id);
        match load_manifest_only(&dir) {
            Ok(manifest) => {
                if manifest.id != id {
                    return Ok(degraded_info(
                        id.to_string(),
                        dir,
                        &format!(
                            "plugin directory `{id}` contains manifest id `{}`",
                            manifest.id
                        ),
                    ));
                }
                let mut info = manifest.into_info();
                let state = lock(&self.state);
                if let Some(entry) = state.plugins.get(id) {
                    info.enabled = entry.enabled;
                    info.digest = entry.digest.clone();
                }
                Ok(info)
            }
            Err(error) => Ok(degraded_info(id.to_string(), dir, &error)),
        }
    }

    pub(crate) fn refresh_development(&self, id: &str) -> AppResult<PluginInfo> {
        manifest::validate_plugin_id(id).map_err(AppError::InvalidArg)?;
        let state = lock(&self.state);
        let entry = state.plugins.get(id).ok_or_else(|| {
            AppError::NotFound(format!("development plugin `{id}` is not linked"))
        })?;
        let dir = entry.development_path.as_deref().ok_or_else(|| {
            AppError::NotFound(format!("plugin `{id}` is not a development link"))
        })?;
        Ok(development_info(id, dir, entry.enabled))
    }

    fn cancel_plugin(&self, id: &str) {
        let running = lock(&self.running);
        if let Some(tokens) = running.get(id) {
            for token in tokens.values() {
                token.cancel();
            }
        }
    }

    fn plugin_semaphore(&self, id: &str) -> Arc<Semaphore> {
        let mut map = lock(&self.per_plugin);
        Arc::clone(
            map.entry(id.to_string())
                .or_insert_with(|| Arc::new(Semaphore::new(MAX_CONCURRENT_PER_PLUGIN))),
        )
    }
}

fn bump_generation(generations: &mut HashMap<String, u64>, id: &str) {
    let next = generations.get(id).copied().unwrap_or(0).wrapping_add(1);
    generations.insert(id.to_string(), next);
}

fn enabled_entry<'a>(state: &'a PluginsState, id: &str) -> AppResult<&'a PluginStateEntry> {
    state
        .plugins
        .get(id)
        .filter(|entry| {
            entry.enabled && (entry.digest.is_some() || entry.development_path.is_some())
        })
        .ok_or_else(|| AppError::InvalidArg(format!("plugin `{id}` is not enabled")))
}

fn development_entry<'a>(state: &'a PluginsState, id: &str) -> Option<&'a Path> {
    state.plugins.get(id)?.development_path.as_deref()
}

fn plugin_count(root: &Path, state: &PluginsState) -> usize {
    installed_plugin_dirs(root).len()
        + state
            .plugins
            .values()
            .filter(|entry| entry.development_path.is_some())
            .count()
}

fn validate_linked_directory(dir: &Path) -> Result<(), String> {
    ensure_plain_directory(dir, "development plugin")?;
    if std::fs::canonicalize(dir).as_deref().ok() != Some(dir) {
        return Err(format!(
            "development directory `{}` moved or now resolves to a different path",
            dir.display()
        ));
    }
    Ok(())
}

fn validate_manifest_id(id: &str, actual: &str) -> Result<(), String> {
    if actual != id {
        return Err(format!(
            "plugin directory `{id}` contains manifest id `{actual}`"
        ));
    }
    Ok(())
}

fn load_installed(id: &str, dir: &Path) -> AppResult<PluginMeta> {
    ensure_plain_directory(dir, "installed plugin").map_err(AppError::NotFound)?;
    let files = load_plugin_meta(dir).map_err(AppError::InvalidArg)?;
    validate_manifest_id(id, &files.manifest.id).map_err(AppError::InvalidArg)?;
    Ok(files)
}

fn load_development_meta(id: &str, dir: &Path) -> Result<PluginMeta, String> {
    validate_linked_directory(dir)?;
    let files = load_plugin_meta(dir)?;
    validate_manifest_id(id, &files.manifest.id)?;
    Ok(files)
}

fn development_manifest(id: &str, dir: &Path) -> Result<manifest::ValidatedManifest, String> {
    validate_linked_directory(dir)?;
    let manifest = load_manifest_only(dir)?;
    validate_manifest_id(id, &manifest.id)?;
    store::open_regular_file_capped(
        &dir.join(BUNDLE_FILE_NAME),
        store::BUNDLE_MAX_BYTES,
        BUNDLE_FILE_NAME,
    )?;
    Ok(manifest)
}

fn development_info(id: &str, dir: &Path, enabled: bool) -> PluginInfo {
    let mut info = match development_manifest(id, dir) {
        Ok(manifest) => manifest.into_info(),
        Err(error) => degraded_info(id.to_owned(), dir.to_owned(), &error),
    };
    info.development_path = Some(dir.to_string_lossy().into_owned());
    // 即使构建产物暂时损坏，仍显示连接的启用状态，便于显式停用。
    info.enabled = enabled;
    info
}

fn development_infos(state: &PluginsState) -> impl Iterator<Item = PluginInfo> + '_ {
    state.plugins.iter().filter_map(|(id, entry)| {
        let dir = entry.development_path.as_deref()?;
        Some(development_info(id, dir, entry.enabled))
    })
}

/// Windows 上 Node 进程可能短暂持有已删除目录中的文件句柄；短重试后仍失败才报错。
fn remove_plugin_dir(dir: &Path) -> AppResult<()> {
    let mut last_error = None;
    for attempt in 0..5 {
        match std::fs::remove_dir_all(dir) {
            Ok(()) => return Ok(()),
            Err(error) => {
                last_error = Some(error);
                if attempt < 4 {
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        }
    }
    Err(AppError::InvalidArg(format!(
        "failed to remove plugin directory `{}`: {}",
        dir.display(),
        last_error
            .map(|error| error.to_string())
            .unwrap_or_else(|| "unknown error".to_string())
    )))
}

struct RunningGuard<'a> {
    manager: &'a PluginManager,
    plugin_id: String,
    call_id: u64,
}

impl Drop for RunningGuard<'_> {
    fn drop(&mut self) {
        // token 由管理器持有；这里只需移除注册，取消本身由 disable/uninstall 触发。
        let mut running = lock(&self.manager.running);
        if let Some(tokens) = running.get_mut(&self.plugin_id) {
            tokens.remove(&self.call_id);
            if tokens.is_empty() {
                running.remove(&self.plugin_id);
            }
        }
    }
}

async fn acquire_permit(
    semaphore: Arc<Semaphore>,
    token: &CancellationToken,
    label: &str,
) -> Result<OwnedSemaphorePermit, String> {
    tokio::select! {
        permit = tokio::time::timeout(SEMAPHORE_WAIT, semaphore.acquire_owned()) => {
            match permit {
                Ok(Ok(permit)) => Ok(permit),
                Ok(Err(error)) => Err(format!("failed to acquire {label} concurrency slot: {error}")),
                Err(_) => Err(format!("timed out waiting for a {label} concurrency slot")),
            }
        }
        _ = token.cancelled() => Err("plugin invocation was cancelled".to_string()),
    }
}

/// 只读取并校验清单（不读 bundle），用于列表与禁用等不需要摘要的场景。
fn load_manifest_only(dir: &Path) -> Result<manifest::ValidatedManifest, String> {
    ensure_plain_directory(dir, "plugin directory")?;
    let bytes = store::read_regular_file_capped(
        &dir.join(store::MANIFEST_FILE_NAME),
        store::MANIFEST_MAX_BYTES,
        "plugin.json",
    )?;
    manifest::parse_manifest(&bytes)
}

fn degraded_info(id: String, dir: PathBuf, error: &str) -> PluginInfo {
    PluginInfo {
        api_version: manifest::API_VERSION,
        id,
        name: dir
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("plugin")
            .to_string(),
        version: String::new(),
        description: None,
        commands: Vec::new(),
        prompts: Vec::new(),
        panels: Vec::new(),
        development_path: None,
        enabled: false,
        digest: None,
        error: Some(error.to_string()),
    }
}

fn same_path(left: &Path, right: &Path) -> bool {
    match (std::fs::canonicalize(left), std::fs::canonicalize(right)) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

fn installed_plugin_dirs(root: &Path) -> Vec<(String, PathBuf)> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut dirs = Vec::new();
    for entry in entries.flatten().take(MAX_SCANNED_ENTRIES) {
        let path = entry.path();
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if name.starts_with('.') || manifest::validate_plugin_id(&name).is_err() {
            continue;
        }
        // 拒绝符号链接/reparse point，避免列表和卸载跟随到目录外。
        if ensure_plain_directory(&path, "plugin directory").is_err() {
            continue;
        }
        dirs.push((name, path));
    }
    dirs.sort_by(|left, right| left.0.cmp(&right.0));
    dirs
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

/// 供 `resources` 合并的插件 prompt 模板。只输出“已启用且摘要校验通过”的插件。
pub(crate) fn enabled_prompt_templates(root: &Path) -> Vec<PromptTemplateInfo> {
    if ensure_plain_directory(root, "plugins directory").is_err() {
        return Vec::new();
    }
    let state = load_state(root);
    let mut templates = std::collections::BTreeMap::new();
    for (id, entry) in &state.plugins {
        if !entry.enabled {
            continue;
        }
        let Some(dir) = entry.development_path.as_deref() else {
            continue;
        };
        let Ok(manifest) = development_manifest(id, dir) else {
            continue;
        };
        append_prompt_templates(&mut templates, id, dir, manifest);
    }
    for (id, dir) in installed_plugin_dirs(root)
        .into_iter()
        .take(MAX_INSTALLED_PLUGINS)
    {
        let Some(entry) = state.plugins.get(&id) else {
            continue;
        };
        if !entry.enabled {
            // 禁用插件不读取 bundle/摘要，降低启动期资源消耗。
            continue;
        }
        let Ok(files) = load_plugin_meta(&dir) else {
            continue;
        };
        if files.manifest.id != id || entry.digest.as_deref() != Some(files.digest.as_str()) {
            continue;
        }
        append_prompt_templates(&mut templates, &id, &files.manifest_path, files.manifest);
    }
    templates.into_values().collect()
}

fn append_prompt_templates(
    templates: &mut std::collections::BTreeMap<String, PromptTemplateInfo>,
    id: &str,
    manifest_path: &Path,
    manifest: manifest::ValidatedManifest,
) {
    let manifest_path = manifest_path.to_string_lossy().to_string();
    let source = format!("plugin:{id}");
    for prompt in manifest.prompts {
        let name = format!("plugin:{}:prompt:{}", id, prompt.id);
        templates.insert(
            name.clone(),
            PromptTemplateInfo {
                name,
                description: Some(prompt.title),
                content: prompt.text,
                location: manifest_path.clone(),
                source: source.clone(),
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    struct TempRoot(PathBuf);

    impl TempRoot {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir()
                .join(format!("pragent-plugins-{tag}-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&path).expect("create temp root");
            Self(path)
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_file(path: &Path, bytes: &[u8]) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("mkdir");
        }
        let mut file = std::fs::File::create(path).expect("create file");
        file.write_all(bytes).expect("write file");
    }

    fn write_source(root: &Path, id: &str, extra: bool) -> PathBuf {
        let dir = root.join(format!("source-{id}"));
        write_file(
            &dir.join("plugin.json"),
            format!(
                r#"{{
  "apiVersion": 1,
  "id": "{id}",
  "name": "Demo",
  "version": "1.0.0",
  "commands": [{{"id": "run", "title": "Run"}}],
  "prompts": [{{"id": "review", "title": "Review", "text": "Review $ARGUMENTS"}}],
  "panels": [{{
    "id": "main",
    "title": "Demo",
    "fields": [{{"id": "target", "label": "Target"}}],
    "actions": [{{"command": "run", "label": "Go"}}]
  }}]
}}"#
            )
            .as_bytes(),
        );
        write_file(&dir.join("bundle.mjs"), b"export {};\n");
        if extra {
            write_file(&dir.join("ignored.txt"), b"must not be copied");
        }
        dir
    }

    fn install(manager: &PluginManager, source: &Path) -> PluginInfo {
        let inspected = manager
            .inspect(source.to_str().expect("utf8 source"))
            .expect("inspect");
        let digest = inspected.digest.expect("digest");
        manager
            .install(source.to_str().expect("utf8 source"), &digest)
            .expect("install")
    }

    #[test]
    fn install_is_disabled_and_copies_only_manifest_and_bundle() {
        let root = TempRoot::new("install");
        let plugins = root.0.join("plugins");
        let source = write_source(&root.0, "demo.tools", true);
        let manager = PluginManager::new(plugins.clone());

        let info = install(&manager, &source);
        assert!(!info.enabled);
        assert!(info.digest.is_some());
        assert!(plugins.join("demo.tools").join("plugin.json").is_file());
        assert!(plugins.join("demo.tools").join("bundle.mjs").is_file());
        assert!(!plugins.join("demo.tools").join("ignored.txt").exists());

        let listed = manager.list().expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "demo.tools");
        assert!(!listed[0].enabled);
        assert!(listed[0].error.is_none());
    }

    #[test]
    fn install_rejects_digest_mismatch_and_duplicates() {
        let root = TempRoot::new("digest");
        let plugins = root.0.join("plugins");
        let source = write_source(&root.0, "demo", true);
        let manager = PluginManager::new(plugins);
        assert!(manager
            .install(source.to_str().expect("utf8"), &"0".repeat(64))
            .is_err());
        install(&manager, &source);
        let digest = manager
            .inspect(source.to_str().expect("utf8"))
            .expect("inspect")
            .digest
            .expect("digest");
        assert!(manager
            .install(source.to_str().expect("utf8"), &digest)
            .is_err());
    }

    #[test]
    fn enabled_state_and_digest_survive_restart() {
        let root = TempRoot::new("restart");
        let plugins = root.0.join("plugins");
        let source = write_source(&root.0, "demo", false);
        let manager = PluginManager::new(plugins.clone());
        install(&manager, &source);
        let enabled = manager.set_enabled("demo", true).expect("enable");
        assert!(enabled.enabled);

        let restarted = PluginManager::new(plugins.clone());
        let listed = restarted.list().expect("list");
        assert!(listed[0].enabled);
        assert!(listed[0].digest.is_some());

        // 禁用插件不读取 bundle，因此损坏后仍可禁用/卸载。
        restarted.set_enabled("demo", false).expect("disable");
    }

    #[test]
    fn tampering_is_detected_and_blocks_enabling() {
        let root = TempRoot::new("tamper");
        let plugins = root.0.join("plugins");
        let source = write_source(&root.0, "demo", false);
        let manager = PluginManager::new(plugins.clone());
        install(&manager, &source);
        manager.set_enabled("demo", true).expect("enable");

        write_file(
            &plugins.join("demo").join("bundle.mjs"),
            b"export const x = 1;\n",
        );
        let listed = manager.list().expect("list");
        assert!(!listed[0].enabled);
        assert!(listed[0].error.is_some());
        assert!(manager.set_enabled("demo", true).is_err());
    }

    #[test]
    fn enabling_requires_an_installed_digest() {
        let root = TempRoot::new("missing-digest");
        let plugins = root.0.join("plugins");
        let source = write_source(&root.0, "demo", false);
        let manager = PluginManager::new(plugins.clone());
        install(&manager, &source);
        std::fs::remove_file(plugins.join(store::STATE_FILE_NAME)).unwrap();

        let restarted = PluginManager::new(plugins);
        let error = restarted.set_enabled("demo", true).unwrap_err().to_string();
        assert!(error.contains("reinstall before enabling"), "{error}");
        assert!(!restarted.list().unwrap()[0].enabled);
        restarted.uninstall("demo").unwrap();
        install(&restarted, &source);
        assert!(restarted.set_enabled("demo", true).unwrap().enabled);
    }

    #[test]
    fn prompt_templates_only_include_enabled_plugins() {
        let root = TempRoot::new("prompts");
        let plugins = root.0.join("plugins");
        let source = write_source(&root.0, "demo", false);
        let manager = PluginManager::new(plugins.clone());
        install(&manager, &source);

        assert!(enabled_prompt_templates(&plugins).is_empty());
        manager.set_enabled("demo", true).expect("enable");
        let templates = enabled_prompt_templates(&plugins);
        assert_eq!(templates.len(), 1);
        assert_eq!(templates[0].name, "plugin:demo:prompt:review");
        assert_eq!(templates[0].source, "plugin:demo");
        assert_eq!(templates[0].content, "Review $ARGUMENTS");

        manager.set_enabled("demo", false).expect("disable");
        assert!(enabled_prompt_templates(&plugins).is_empty());
    }

    #[test]
    fn uninstall_removes_directory_and_state() {
        let root = TempRoot::new("uninstall");
        let plugins = root.0.join("plugins");
        let source = write_source(&root.0, "demo", false);
        let manager = PluginManager::new(plugins.clone());
        install(&manager, &source);
        manager.set_enabled("demo", true).expect("enable");

        manager.uninstall("demo").expect("uninstall");
        assert!(!plugins.join("demo").exists());
        assert!(!load_state(&plugins).plugins.contains_key("demo"));
        assert!(manager.list().expect("list").is_empty());
        assert!(manager.uninstall("demo").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn failed_uninstall_keeps_the_original_digest_and_disables_the_plugin() {
        use std::os::windows::fs::OpenOptionsExt;

        let root = TempRoot::new("uninstall-locked");
        let plugins = root.0.join("plugins");
        let source = write_source(&root.0, "demo", false);
        let manager = PluginManager::new(plugins.clone());
        let installed = install(&manager, &source);
        manager.set_enabled("demo", true).unwrap();
        let locked_file = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(plugins.join("demo").join(BUNDLE_FILE_NAME))
            .unwrap();

        assert!(manager.uninstall("demo").is_err());
        let state = load_state(&plugins);
        let entry = &state.plugins["demo"];
        assert!(!entry.enabled);
        assert_eq!(entry.digest, installed.digest);
        drop(locked_file);
        manager.uninstall("demo").unwrap();
        assert!(!load_state(&plugins).plugins.contains_key("demo"));
    }

    const SDK_SOURCE: &str = include_str!("../../../packages/extension-sdk/src/index.js");

    fn write_sdk_source(root: &Path, id: &str) -> PathBuf {
        let dir = root.join(format!("source-{id}"));
        write_file(
            &dir.join("plugin.json"),
            format!(
                r#"{{
  "apiVersion": 1,
  "id": "{id}",
  "name": "SDK Demo",
  "version": "1.0.0",
  "commands": [
    {{"id": "greet", "title": "Greet"}},
    {{"id": "boom", "title": "Boom"}},
    {{"id": "empty", "title": "Empty"}}
  ]
}}"#
            )
            .as_bytes(),
        );
        let bundle = format!(
            r#"{SDK_SOURCE}

await runExtension({{
  commands: {{
    async greet({{ command, args, inputs }}) {{
      return {{
        message: `hello ${{args}}`,
        prompt: `prompt:${{inputs.name ?? ""}}`,
        data: {{ command, args, inputs: {{ ...inputs }} }}
      }};
    }},
    async boom() {{
      const error = new Error("secret-token-must-not-leak");
      error.stack = "SECRET_STACK_FRAME";
      throw error;
    }},
    async empty() {{
      return undefined;
    }}
  }}
}});
"#
        );
        write_file(&dir.join("bundle.mjs"), bundle.as_bytes());
        dir
    }

    #[tokio::test]
    async fn manager_invokes_the_real_sdk_end_to_end() {
        let root = TempRoot::new("sdk");
        let plugins = root.0.join("plugins");
        let source = write_sdk_source(&root.0, "sdk.demo");
        let manager = PluginManager::new(plugins);

        let inspected = manager
            .inspect(source.to_str().expect("utf8 source"))
            .expect("inspect");
        let digest = inspected.digest.expect("digest");
        let installed = manager
            .install(source.to_str().expect("utf8 source"), &digest)
            .expect("install");
        assert!(!installed.enabled);
        manager.set_enabled("sdk.demo", true).expect("enable");

        let inputs = HashMap::from([("name".to_string(), "PRAgent".to_string())]);
        let result = match manager.invoke("sdk.demo", "greet", "世界", inputs).await {
            Ok(result) => result,
            Err(error) => {
                let message = error.to_string();
                if message.contains("Node.js 20 or newer") {
                    eprintln!("skipping SDK end-to-end test: Node.js 20+ not available");
                    return;
                }
                panic!("manager invoke failed: {message}");
            }
        };
        assert_eq!(result.message.as_deref(), Some("hello 世界"));
        assert_eq!(result.prompt.as_deref(), Some("prompt:PRAgent"));
        assert_eq!(
            result.data,
            Some(serde_json::json!({
                "command": "greet",
                "args": "世界",
                "inputs": {"name": "PRAgent"}
            }))
        );

        let empty = manager
            .invoke("sdk.demo", "empty", "", HashMap::new())
            .await
            .expect("empty result");
        assert!(empty.message.is_none() && empty.prompt.is_none() && empty.data.is_none());

        let error = manager
            .invoke("sdk.demo", "boom", "", HashMap::new())
            .await
            .expect_err("boom must fail");
        let message = error.to_string();
        assert!(!message.contains("secret-token-must-not-leak"));
        assert!(!message.contains("SECRET_STACK_FRAME"));
        assert!(message.contains("插件执行失败") || message.contains("plugin error"));
    }

    fn write_hanging_source(root: &Path, id: &str) -> PathBuf {
        let dir = root.join(format!("source-{id}"));
        write_file(
            &dir.join("plugin.json"),
            format!(
                r#"{{
  "apiVersion": 1,
  "id": "{id}",
  "name": "Hanging",
  "version": "1.0.0",
  "commands": [{{"id": "run", "title": "Run"}}]
}}"#
            )
            .as_bytes(),
        );
        write_file(
            &dir.join("bundle.mjs"),
            b"process.stdin.resume();
setInterval(() => {}, 1000);
",
        );
        dir
    }

    #[tokio::test]
    async fn disabling_cancels_an_in_flight_invocation() {
        let root = TempRoot::new("cancel-disable");
        let plugins = root.0.join("plugins");
        let source = write_hanging_source(&root.0, "demo");
        let manager = std::sync::Arc::new(PluginManager::new(plugins));
        install(&manager, &source);
        manager.set_enabled("demo", true).expect("enable");

        let for_task = std::sync::Arc::clone(&manager);
        let task =
            tokio::spawn(async move { for_task.invoke("demo", "run", "", HashMap::new()).await });
        // 给调用足够时间完成令牌注册并启动子进程，然后禁用。
        tokio::time::sleep(Duration::from_millis(400)).await;
        manager.set_enabled("demo", false).expect("disable");

        let result = task.await.expect("join invocation");
        let error = match result {
            Ok(_) => panic!("hanging invocation must not succeed"),
            Err(error) => error.to_string(),
        };
        if error.contains("Node.js 20") {
            eprintln!("skipping cancellation test: Node.js 20+ not available");
            return;
        }
        assert!(error.contains("cancelled"), "unexpected error: {error}");
        let listed = manager.list().expect("list");
        assert!(!listed[0].enabled);
    }

    #[tokio::test]
    async fn queued_invocation_checks_the_bundle_after_waiting() {
        let root = TempRoot::new("queued-digest");
        let plugins = root.0.join("plugins");
        let source = write_hanging_source(&root.0, "demo");
        let manager = PluginManager::new(plugins.clone());
        install(&manager, &source);
        manager.set_enabled("demo", true).unwrap();
        let slots = manager
            .plugin_semaphore("demo")
            .acquire_many_owned(MAX_CONCURRENT_PER_PLUGIN as u32)
            .await
            .unwrap();
        let mut invocation = std::pin::pin!(manager.invoke("demo", "run", "", HashMap::new()));
        assert!(futures::poll!(&mut invocation).is_pending());
        write_file(&plugins.join("demo/bundle.mjs"), b"export {};");
        drop(slots);
        let error = invocation.await.unwrap_err().to_string();
        assert!(
            error.contains("files changed since installation"),
            "{error}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_source_and_installed_roots() {
        let root = TempRoot::new("symlink");
        let source = write_source(&root.0, "demo", false);
        let manager = PluginManager::new(root.0.join("plugins"));

        let source_link = root.0.join("source-link");
        std::os::unix::fs::symlink(&source, &source_link).expect("symlink source");
        assert!(manager
            .inspect(source_link.to_str().expect("utf8"))
            .is_err());

        std::fs::create_dir_all(root.0.join("plugins")).expect("mkdir plugins");
        std::os::unix::fs::symlink(&source, root.0.join("plugins").join("linked"))
            .expect("symlink installed");
        assert!(manager.list().expect("list").is_empty());
        assert!(manager.uninstall("linked").is_err());

        let root_link = root.0.join("linked-plugins");
        std::os::unix::fs::symlink(root.0.join("plugins"), &root_link).expect("symlink root");
        let linked_manager = PluginManager::new(root_link);
        assert!(linked_manager.list().is_err());
    }

    #[test]
    fn development_link_reloads_source_and_disconnect_preserves_it() {
        let root = TempRoot::new("development-link");
        let plugins = root.0.join("plugins");
        let source = write_source(&root.0, "demo", false);
        let manager = PluginManager::new(plugins.clone());
        let digest = manager
            .inspect(source.to_str().expect("utf8 source"))
            .unwrap()
            .digest
            .unwrap();
        let linked = manager
            .link_development(source.to_str().unwrap(), &digest)
            .expect("link development source");
        assert!(!linked.enabled);
        assert_eq!(
            linked.development_path.as_deref(),
            std::fs::canonicalize(&source).unwrap().to_str()
        );
        assert!(!plugins.join("demo").exists());

        let restarted = PluginManager::new(plugins.clone());
        let listed = restarted.list_development().unwrap();
        assert_eq!(listed.len(), 1);
        assert!(!listed[0].enabled);
        assert_eq!(restarted.list().unwrap().len(), 1);
        assert!(restarted.set_enabled("demo", true).unwrap().enabled);

        let updated_manifest = r#"{
  "apiVersion": 1,
  "id": "demo",
  "name": "Reloaded",
  "version": "2.0.0",
  "commands": [{"id": "run", "title": "Run"}],
  "prompts": [{"id": "review", "title": "Updated", "text": "Updated $ARGUMENTS"}]
}"#;
        write_file(&source.join("plugin.json"), updated_manifest.as_bytes());
        let refreshed = restarted.refresh_development("demo").unwrap();
        assert_eq!(refreshed.name, "Reloaded");
        assert!(refreshed.enabled);
        assert_eq!(
            enabled_prompt_templates(&plugins)[0].content,
            "Updated $ARGUMENTS"
        );

        restarted.uninstall("demo").unwrap();
        assert!(source.join("plugin.json").is_file());
        assert!(restarted.list_development().unwrap().is_empty());
        assert!(restarted.list().unwrap().is_empty());
    }

    #[test]
    fn broken_development_link_keeps_user_enabled_state_and_can_be_disabled() {
        let root = TempRoot::new("broken-development-link");
        let plugins = root.0.join("plugins");
        let source = write_source(&root.0, "demo", false);
        let manager = PluginManager::new(plugins);
        let digest = manager
            .inspect(source.to_str().unwrap())
            .unwrap()
            .digest
            .unwrap();
        manager
            .link_development(source.to_str().unwrap(), &digest)
            .unwrap();
        manager.set_enabled("demo", true).unwrap();
        write_file(&source.join("plugin.json"), b"not json");

        let listed = manager.list_development().unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].enabled);
        assert!(listed[0].error.is_some());
        assert!(listed[0].commands.is_empty());
        assert!(!enabled_prompt_templates(&manager.root)
            .iter()
            .any(|item| item.source == "plugin:demo"));
        assert!(!manager
            .set_enabled("demo", true)
            .unwrap_err()
            .to_string()
            .is_empty());
        assert!(!manager.set_enabled("demo", false).unwrap().enabled);
        manager.uninstall("demo").unwrap();
        assert!(source.join("plugin.json").exists());
    }

    #[test]
    fn install_and_development_link_cannot_share_an_id() {
        let root = TempRoot::new("development-id-conflict");
        let plugins = root.0.join("plugins");
        let source = write_source(&root.0, "demo", false);
        let manager = PluginManager::new(plugins.clone());
        let digest = manager
            .inspect(source.to_str().unwrap())
            .unwrap()
            .digest
            .unwrap();
        manager
            .link_development(source.to_str().unwrap(), &digest)
            .unwrap();
        assert!(manager.install(source.to_str().unwrap(), &digest).is_err());
        assert!(!plugins.join("demo").exists());
        assert!(source.join("bundle.mjs").exists());
    }

    #[tokio::test]
    async fn development_invocation_uses_bundle_saved_after_linking() {
        let root = TempRoot::new("development-reload");
        let plugins = root.0.join("plugins");
        let source = write_source(&root.0, "demo", false);
        let manager = PluginManager::new(plugins);
        let digest = manager
            .inspect(source.to_str().unwrap())
            .unwrap()
            .digest
            .unwrap();
        manager
            .link_development(source.to_str().unwrap(), &digest)
            .unwrap();
        manager.set_enabled("demo", true).unwrap();

        write_file(
            &source.join("bundle.mjs"),
            br#"const request = await new Promise((resolve) => {
 let body = "";
 process.stdin.setEncoding("utf8");
 process.stdin.on("data", (chunk) => body += chunk);
 process.stdin.on("end", () => resolve(JSON.parse(body)));
});
console.error("dev build 2");
console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { message: "build-two" } }));"#,
        );
        let result = manager
            .invoke("demo", "run", "", HashMap::new())
            .await
            .unwrap();
        assert_eq!(
            result.message.as_deref(),
            Some("build-two"),
            "debug error: {:?}",
            result.debug_error
        );
        assert_eq!(result.debug_log.as_deref(), Some("dev build 2"));
    }

    #[test]
    fn development_link_cannot_point_into_plugin_storage() {
        let root = TempRoot::new("development-inside-store");
        let plugins = root.0.join("plugins");
        let source = write_source(&root.0, "demo", false);
        std::fs::create_dir_all(&plugins).unwrap();
        let manager = PluginManager::new(plugins.clone());
        let internal = plugins.join("source");
        std::fs::rename(&source, &internal).unwrap();
        let digest = manager
            .inspect(internal.to_str().unwrap())
            .unwrap()
            .digest
            .unwrap();
        assert!(manager
            .link_development(internal.to_str().unwrap(), &digest)
            .is_err());
        assert!(manager.list_development().unwrap().is_empty());
    }

    #[test]
    fn list_reports_broken_manifests_without_failing() {
        let root = TempRoot::new("broken");
        let plugins = root.0.join("plugins");
        std::fs::create_dir_all(plugins.join("demo")).expect("mkdir");
        write_file(&plugins.join("demo").join("plugin.json"), b"{ not json");
        let manager = PluginManager::new(plugins);
        let listed = manager.list().expect("list");
        assert_eq!(listed.len(), 1);
        assert!(listed[0].error.is_some());
        assert!(!listed[0].enabled);
    }
}
