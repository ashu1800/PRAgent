//! 本地插件宿主：安装、启停、卸载、贡献数据与受控 Node 调用。
//!
//! 设计约束：
//! - 安装目录固定为 `<agent_dir>/plugins/<pluginId>`，目录和单文件包共用文件白名单：
//!   `plugin.json`、`bundle.mjs` 与声明的 `ui.html`；
//! - 安装后默认禁用，只有用户显式启用才会执行插件代码；
//! - 安装、升级与启用使用上述文件的 SHA-256 摘要绑定同一份字节，
//!   重启后仍能发现文件被替换；
//! - 这是进程边界而不是系统沙箱，也没有宿主特权动作。同一用户的其它进程理论上
//!   仍可在摘要校验与 Node 打开文件之间替换字节，宿主不对此做虚假承诺。

mod builtin;
mod config;
mod health;
mod host;
mod install;
mod manifest;
mod runtime;
mod service;
mod store;
pub(crate) mod ui_csp;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;

use crate::agent::state::AppRuntimeState;
use crate::error::{AppError, AppResult};
use crate::llm::ToolResultContentPart;
use crate::resources::prompts::PromptTemplateInfo;

pub(crate) use health::RuntimeStatus;
use health::{Activity, Fault, Health};
use store::{
    ensure_plain_directory, load_plugin_meta, load_state, save_state, PluginMeta, PluginStateEntry,
    PluginsState, BUNDLE_FILE_NAME,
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
/// requestContext 单项 systemPrompt 的默认注入上限（字符）。
const REQUEST_CONTEXT_PROMPT_CHARS: usize = 64 * 1024;
/// 内置指令插件允许配置到 1 MiB 字节，并为文件标题等包装内容保留余量。
const INSTRUCTIONS_CONTEXT_PROMPT_CHARS: usize = 2 * 1024 * 1024;

pub(crate) const BUILTIN_PROGRESS_RULES_PLUGIN_ID: &str = "pragent.progress-rules";
pub(crate) const BUILTIN_INSTRUCTIONS_PLUGIN_ID: &str = "pragent.instructions";
const RETIRED_TIMELINE_PLUGIN_ID: &str = "pragent.timeline";

pub(crate) fn is_builtin_plugin_id(id: &str) -> bool {
    id == BUILTIN_PROGRESS_RULES_PLUGIN_ID || id == BUILTIN_INSTRUCTIONS_PLUGIN_ID
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PluginRuntime {
    #[default]
    Command,
    Service,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub(crate) enum PluginToolScope {
    #[default]
    Root,
    Subagent,
    All,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginTool {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub description: String,
    pub parameters: Value,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mutating: bool,
    #[serde(default)]
    pub scope: PluginToolScope,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginAgent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system_prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worker_system_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub before_turn: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub request_context: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub after_step: bool,
}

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

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum PluginPanelPlacement {
    #[default]
    Workbench,
    ToolTab,
    ChatDock,
    Settings,
}

impl PluginPanelPlacement {
    fn is_default(&self) -> bool {
        matches!(self, Self::Workbench)
    }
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui: Option<String>,
    #[serde(default, skip_serializing_if = "PluginPanelPlacement::is_default")]
    pub placement: PluginPanelPlacement,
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
    pub min_host_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_sdk_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permissions: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub configuration: Vec<config::ConfigField>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commands: Vec<PluginCommand>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prompts: Vec<PluginPrompt>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub panels: Vec<PluginPanel>,
    #[serde(default)]
    pub runtime: PluginRuntime,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tools: Vec<PluginTool>,
    #[serde(default)]
    pub agent: PluginAgent,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_builtin: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub development_path: Option<String>,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    /// 仅在检查同 ID 新版插件包时返回。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upgrade: Option<install::UpgradePreview>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl manifest::ValidatedManifest {
    fn into_info(self) -> PluginInfo {
        let is_builtin = is_builtin_plugin_id(&self.id);
        PluginInfo {
            api_version: self.api_version,
            id: self.id,
            name: self.name,
            version: self.version,
            min_host_version: self.min_host_version,
            min_sdk_version: self.min_sdk_version,
            permissions: self.permissions,
            configuration: self.configuration,
            description: self.description,
            commands: self.commands,
            prompts: self.prompts,
            panels: self.panels,
            runtime: self.runtime,
            tools: self.tools,
            agent: self.agent,
            is_builtin,
            development_path: None,
            enabled: false,
            digest: None,
            upgrade: None,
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

#[derive(Debug, Default)]
pub(crate) struct PluginToolResult {
    pub content: Vec<ToolResultContentPart>,
    pub is_error: bool,
    pub details: Option<Value>,
}

#[derive(Debug, Default)]
pub(crate) struct PluginRequestContext {
    pub system_prompts: Vec<String>,
    pub reminders: Vec<String>,
}

/// 共享给常驻服务子进程的宿主上下文；不持有 `PluginManager` 强引用以避免循环。
pub(crate) struct PluginHostShared {
    pub(crate) root: PathBuf,
    pub(crate) host_state: OnceLock<Weak<AppRuntimeState>>,
    pub(crate) app_handle: OnceLock<tauri::AppHandle>,
    pub(crate) ui_states: Mutex<HashMap<String, Value>>,
    config_writes: Mutex<()>,
}

pub(crate) fn ui_state_key(plugin_id: &str, panel_id: &str, session_id: &str) -> String {
    format!("{plugin_id}\u{0}{panel_id}\u{0}{session_id}")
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
    shared: Arc<PluginHostShared>,
    services: Mutex<HashMap<String, Arc<service::ServiceWorker>>>,
    service_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    health: Mutex<HashMap<String, Arc<Mutex<Health>>>>,
    shutdown: CancellationToken,
}

impl PluginManager {
    pub(crate) fn new(root: PathBuf) -> Self {
        // 目录不存在时按空状态处理；创建失败留给首次安装报出可操作错误。
        let _ = std::fs::create_dir_all(&root);
        let state = load_state(&root);
        Self {
            shared: Arc::new(PluginHostShared {
                root: root.clone(),
                host_state: OnceLock::new(),
                app_handle: OnceLock::new(),
                ui_states: Mutex::new(HashMap::new()),
                config_writes: Mutex::new(()),
            }),
            root,
            state: Mutex::new(state),
            generations: Mutex::new(HashMap::new()),
            running: Mutex::new(HashMap::new()),
            next_call: AtomicU64::new(1),
            per_plugin: Mutex::new(HashMap::new()),
            global: Arc::new(Semaphore::new(MAX_CONCURRENT_INVOCATIONS)),
            services: Mutex::new(HashMap::new()),
            service_locks: Mutex::new(HashMap::new()),
            health: Mutex::new(HashMap::new()),
            shutdown: CancellationToken::new(),
        }
    }

    pub(crate) fn attach_host_state(&self, state: Weak<AppRuntimeState>) {
        let _ = self.shared.host_state.set(state);
    }

    pub(crate) fn set_app_handle(&self, app_handle: tauri::AppHandle) {
        let _ = self.shared.app_handle.set(app_handle);
    }

    pub(crate) fn ui_state(
        &self,
        plugin_id: &str,
        panel_id: &str,
        session_id: &str,
    ) -> Option<Value> {
        self.shared
            .ui_states
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(&ui_state_key(plugin_id, panel_id, session_id))
            .cloned()
    }

    pub(crate) fn ensure_builtin_plugins(&self) -> AppResult<()> {
        self.checked_root()?;
        self.retire_removed_builtin_plugin(RETIRED_TIMELINE_PLUGIN_ID);
        for plugin in builtin::builtin_plugins() {
            self.ensure_builtin_plugin(plugin)?;
        }
        Ok(())
    }

    fn retire_removed_builtin_plugin(&self, id: &str) {
        let mut state = lock(&self.state);
        if let Some(entry) = state.plugins.get(id) {
            if entry.development_path.is_some() {
                return;
            }
            let mut updated = state.clone();
            updated.plugins.remove(id);
            if let Err(error) = save_state(&self.root, &updated) {
                tracing::warn!(
                    "Could not remove retired built-in plugin `{id}` from state: {error}"
                );
                return;
            }
            *state = updated;
        }
        drop(state);
        let dir = self.root.join(id);
        if dir.exists() && ensure_plain_directory(&dir, "retired built-in plugin directory").is_ok()
        {
            if let Err(error) = std::fs::remove_dir_all(&dir) {
                tracing::warn!(
                    "Could not remove retired built-in plugin directory `{id}`: {error}"
                );
            }
        }
    }

    fn ensure_builtin_plugin(&self, plugin: builtin::BuiltinPlugin) -> AppResult<()> {
        let parsed = manifest::parse_manifest(plugin.manifest).map_err(AppError::InvalidArg)?;
        if parsed.id != plugin.id || !is_builtin_plugin_id(plugin.id) {
            return Err(AppError::InvalidArg(format!(
                "invalid built-in plugin id `{}`",
                plugin.id
            )));
        }
        if parsed.requires_ui_file() != plugin.ui.is_some() {
            return Err(AppError::InvalidArg(format!(
                "built-in plugin `{}` ui.html does not match its manifest",
                plugin.id
            )));
        }
        let legacy_enabled = if plugin.id == BUILTIN_PROGRESS_RULES_PLUGIN_ID {
            migrate_legacy_progress_rules(&self.root)
        } else if plugin.id == BUILTIN_INSTRUCTIONS_PLUGIN_ID {
            migrate_legacy_instructions(&self.root);
            None
        } else {
            None
        };
        let digest = store::compute_files_digest_with_ui(plugin.manifest, plugin.bundle, plugin.ui);
        let target = self.root.join(plugin.id);
        let up_to_date = load_plugin_meta(&target)
            .map(|meta| meta.manifest.id == plugin.id && meta.digest == digest)
            .unwrap_or(false);
        if !up_to_date {
            // Windows 上运行中的服务可能占用插件目录。只替换随应用分发的文件，
            // 不先删除目录；所有文件写好后再更新安装摘要。
            std::fs::create_dir_all(&target)?;
            ensure_plain_directory(&target, "built-in plugin directory")
                .map_err(AppError::InvalidArg)?;
            crate::config::write_file_atomic(&target.join(BUNDLE_FILE_NAME), plugin.bundle)?;
            if let Some(ui) = plugin.ui {
                crate::config::write_file_atomic(&target.join(store::UI_FILE_NAME), ui)?;
            }
            crate::config::write_file_atomic(
                &target.join(store::MANIFEST_FILE_NAME),
                plugin.manifest,
            )?;
        }
        let mut state = lock(&self.state);
        let existing = state.plugins.get(plugin.id).cloned();
        if existing.as_ref().is_some_and(|entry| {
            entry.development_path.is_none() && entry.digest.as_deref() == Some(digest.as_str())
        }) {
            return Ok(());
        }
        let enabled = existing
            .as_ref()
            .map(|entry| entry.enabled)
            .unwrap_or_else(|| legacy_enabled.unwrap_or(plugin.default_enabled));
        let mut updated = state.clone();
        updated.plugins.insert(
            plugin.id.to_string(),
            PluginStateEntry {
                development_path: None,
                enabled,
                digest: Some(digest.clone()),
            },
        );
        if let Err(error) = save_state(&self.root, &updated) {
            return Err(AppError::InvalidArg(error));
        }
        *state = updated;
        Ok(())
    }

    fn load_enabled_meta(&self, id: &str) -> AppResult<PluginMeta> {
        manifest::validate_plugin_id(id).map_err(AppError::InvalidArg)?;
        self.checked_root()?;
        let (directory, development, expected_digest) = {
            let state = lock(&self.state);
            let entry = enabled_entry(&state, id)?;
            match entry.development_path.as_deref() {
                Some(path) => (path.to_path_buf(), true, None),
                None => (self.root.join(id), false, entry.digest.clone()),
            }
        };
        let meta = if development {
            load_development_meta(id, &directory).map_err(AppError::InvalidArg)?
        } else {
            load_installed(id, &directory)?
        };
        if !development && expected_digest.as_deref() != Some(meta.digest.as_str()) {
            return Err(AppError::InvalidArg(format!(
                "plugin `{id}` files changed since installation; reinstall before enabling"
            )));
        }
        Ok(meta)
    }

    /// 设置页直接读写声明式配置，不因查看或保存配置而启动插件进程。
    pub(crate) async fn plugin_config(
        self: &Arc<Self>,
        id: String,
        change: Option<Value>,
    ) -> AppResult<Value> {
        let manager = Arc::clone(self);
        let (values, worker) = tokio::task::spawn_blocking(move || {
            let meta = manager.load_enabled_meta(&id)?;
            let (values, changed) = config::access(
                &manager.shared,
                &id,
                &meta.manifest.configuration,
                change.as_ref(),
            )
            .map_err(AppError::InvalidArg)?;
            let worker = lock(&manager.services)
                .get(&id)
                .filter(|worker| changed && worker.digest == meta.digest)
                .cloned();
            Ok::<_, AppError>((values, worker))
        })
        .await
        .map_err(|error| AppError::Internal(error.to_string()))??;
        if let Some(worker) = worker {
            worker.notify_config(&values).await;
        }
        Ok(values)
    }

    pub(crate) fn load_enabled_ui(&self, id: &str) -> AppResult<String> {
        let meta = self.load_enabled_meta(id)?;
        if !meta.manifest.requires_ui_file() {
            return Err(AppError::InvalidArg(format!(
                "plugin `{id}` does not declare a ui.html panel"
            )));
        }
        let bytes = store::load_ui_file(&meta.dir).map_err(AppError::InvalidArg)?;
        String::from_utf8(bytes)
            .map_err(|error| AppError::InvalidArg(format!("plugin ui.html is not UTF-8: {error}")))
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

    #[cfg(test)]
    pub(crate) fn is_enabled(&self, id: &str) -> bool {
        enabled_entry(&lock(&self.state), id).is_ok()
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
            drop(state);
            self.cancel_plugin(id);
            self.kill_service(id);
            return Ok(development_info(id, &dir, enabled));
        }
        if enabled {
            if let Some(plugin) = builtin::builtin_plugins()
                .into_iter()
                .find(|plugin| plugin.id == id)
            {
                self.ensure_builtin_plugin(plugin)?;
            }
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
            self.kill_service(id);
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
        if is_builtin_plugin_id(id) {
            return Err(AppError::InvalidArg(
                "built-in plugins cannot be uninstalled".to_string(),
            ));
        }
        self.checked_root()?;
        let mut generations = lock(&self.generations);
        let mut state = lock(&self.state);
        if development_entry(&state, id).is_some() {
            let mut updated = state.clone();
            updated.plugins.remove(id);
            save_state(&self.root, &updated).map_err(AppError::InvalidArg)?;
            *state = updated;
            bump_generation(&mut generations, id);
            drop(state);
            self.cancel_plugin(id);
            self.kill_service(id);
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
        self.kill_service(id);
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
        session_id: Option<String>,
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
            let snapshot = |fields: &[config::ConfigField]| {
                if fields.is_empty() {
                    return Ok(None);
                }
                config::access(&self.shared, id, fields, None)
                    .map(|(values, _)| Some(values))
                    .map_err(AppError::InvalidArg)
            };
            match files.manifest.runtime {
                PluginRuntime::Command => {
                    let config = snapshot(&files.manifest.configuration)?;
                    let activity = Activity::begin(self.health_for(id));
                    let result = runtime::invoke(
                        &files.dir,
                        command,
                        args,
                        &inputs,
                        config,
                        &token,
                        development,
                    )
                    .await;
                    if !token.is_cancelled()
                        && result
                            .as_ref()
                            .map_or(true, |out| out.debug_error.is_some())
                    {
                        activity.failed(Fault::Request);
                    }
                    result.map_err(AppError::Tool)
                }
                PluginRuntime::Service => {
                    let worker = self.ensure_service(id).await?;
                    let mut params = serde_json::json!({
                        "command": command, "args": args, "inputs": inputs, "sessionId": session_id,
                    });
                    if let Some(config) = snapshot(&worker.configuration)? {
                        params["config"] = config;
                    }
                    let value = worker
                        .request(
                            "command/run",
                            params,
                            service::SERVICE_REQUEST_TIMEOUT,
                            Some(&token),
                        )
                        .await
                        .map_err(AppError::Tool)?;
                    decode_invoke_result(&value).map_err(AppError::Tool)
                }
            }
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

    fn service_lock(&self, id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = lock(&self.service_locks);
        Arc::clone(
            locks
                .entry(id.to_string())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    fn health_for(&self, id: &str) -> Arc<Mutex<Health>> {
        Arc::clone(lock(&self.health).entry(id.to_owned()).or_default())
    }

    /// 只读内存快照，不会探测 Node、加载插件文件或启动服务。
    pub(crate) fn runtime_status(&self, id: &str) -> AppResult<RuntimeStatus> {
        enabled_entry(&lock(&self.state), id)?;
        Ok(lock(&self.health_for(id)).snapshot())
    }

    pub(crate) async fn restart_service(&self, id: &str) -> AppResult<RuntimeStatus> {
        self.load_service(id, true).await?;
        self.runtime_status(id)
    }

    pub(crate) async fn shutdown(&self) {
        let workers = {
            let _lifecycle = lock(&self.generations);
            self.shutdown.cancel();
            std::mem::take(&mut *lock(&self.services))
        };
        // 并行关闭，退出宽限不随插件数量累加。
        futures::future::join_all(workers.values().map(|worker| worker.terminate())).await;
    }

    fn kill_service(&self, id: &str) {
        lock(&self.health).remove(id);
        let worker = lock(&self.services).remove(id);
        if let Some(worker) = worker {
            worker.terminate_blocking();
        }
    }

    async fn ensure_service(&self, id: &str) -> AppResult<Arc<service::ServiceWorker>> {
        self.load_service(id, false).await
    }

    async fn load_service(&self, id: &str, manual: bool) -> AppResult<Arc<service::ServiceWorker>> {
        manifest::validate_plugin_id(id).map_err(AppError::InvalidArg)?;
        self.checked_root()?;
        let generation = lock(&self.generations).get(id).copied();
        let service_lock = self.service_lock(id);
        let _guard = service_lock.lock().await;
        let check_generation = |generations: &HashMap<String, u64>| {
            if self.shutdown.is_cancelled() || generations.get(id).copied() != generation {
                return Err(AppError::Tool(format!("插件 `{id}` 已停止或状态已改变")));
            }
            Ok(())
        };

        let (directory, development, expected_digest) = {
            let state = lock(&self.state);
            let entry = enabled_entry(&state, id)?;
            match entry.development_path.as_deref() {
                Some(path) => (path.to_path_buf(), true, None),
                None => (self.root.join(id), false, entry.digest.clone()),
            }
        };
        if !development && expected_digest.is_none() {
            return Err(AppError::InvalidArg(
                "plugin installation digest is missing; reinstall before enabling".to_string(),
            ));
        }
        let load_id = id.to_owned();
        let meta = tokio::task::spawn_blocking(move || {
            if development {
                load_development_meta(&load_id, &directory).map_err(AppError::InvalidArg)
            } else {
                load_installed(&load_id, &directory)
            }
        })
        .await
        .map_err(|error| AppError::Internal(error.to_string()))??;
        if meta.manifest.runtime != PluginRuntime::Service {
            return Err(AppError::InvalidArg(format!(
                "plugin `{id}` does not declare `runtime: \"service\"`"
            )));
        }
        if !development && expected_digest.as_deref() != Some(meta.digest.as_str()) {
            return Err(AppError::InvalidArg(format!(
                "plugin `{id}` files changed since installation; reinstall before enabling"
            )));
        }
        // 手动重启和开发重载也必须先通过启用状态、文件及摘要检查。
        let (health, previous) = {
            let generations = lock(&self.generations);
            check_generation(&generations)?;
            let mut services = lock(&self.services);
            if let Some(worker) = services.get(id) {
                if !manual
                    && !worker.is_closed()
                    && worker.digest == meta.digest
                    && worker.development == development
                {
                    return Ok(Arc::clone(worker));
                }
            }
            let health = self.health_for(id);
            lock(&health)
                .allow_start(&meta.digest, manual)
                .map_err(AppError::Tool)?;
            (health, services.remove(id))
        };
        if let Some(worker) = previous {
            worker.terminate().await;
        }

        let node = runtime::resolve_node_until(Instant::now() + Duration::from_secs(5)).await;
        // 与禁用、卸载互斥，避免检查状态后、登记进程前出现悬空服务。
        let generations = lock(&self.generations);
        check_generation(&generations)?;
        let worker = node
            .and_then(|node| {
                service::ServiceWorker::spawn(
                    &node,
                    meta,
                    development,
                    Arc::clone(&self.shared),
                    Arc::clone(&health),
                )
            })
            .map_err(|error| {
                lock(&health).stopped(Some(Fault::Start));
                AppError::Tool(error)
            })?;
        lock(&self.services).insert(id.to_string(), Arc::clone(&worker));
        Ok(worker)
    }

    fn enabled_manifests(&self) -> Vec<(String, manifest::ValidatedManifest)> {
        let state = lock(&self.state).clone();
        let mut out = Vec::new();
        for (id, entry) in &state.plugins {
            if !entry.enabled {
                continue;
            }
            let dir = entry
                .development_path
                .clone()
                .unwrap_or_else(|| self.root.join(id));
            if let Ok(parsed) = load_manifest_only(&dir) {
                if parsed.id == *id {
                    out.push((id.clone(), parsed));
                }
            }
        }
        out
    }

    pub(crate) fn enabled_service_tool_definitions(
        &self,
        is_subagent: bool,
    ) -> Vec<(String, PluginTool)> {
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for (id, manifest) in self.enabled_manifests() {
            if manifest.runtime != PluginRuntime::Service {
                continue;
            }
            for tool in manifest.tools {
                let scope_ok = match tool.scope {
                    PluginToolScope::Root => !is_subagent,
                    PluginToolScope::Subagent => is_subagent,
                    PluginToolScope::All => true,
                };
                if !scope_ok || !seen.insert(tool.name.clone()) {
                    continue;
                }
                out.push((id.clone(), tool));
            }
        }
        out
    }

    pub(crate) fn tool_owner(&self, name: &str, is_subagent: bool) -> Option<String> {
        self.enabled_service_tool_definitions(is_subagent)
            .into_iter()
            .find(|(_, tool)| tool.name == name)
            .map(|(id, _)| id)
    }

    pub(crate) fn plugin_agent_prompt(&self, is_subagent: bool) -> String {
        let mut chunks = Vec::new();
        for (_, manifest) in self.enabled_manifests() {
            if manifest.runtime != PluginRuntime::Service {
                continue;
            }
            let text = if is_subagent {
                manifest.agent.worker_system_prompt.as_deref()
            } else {
                manifest.agent.system_prompt.as_deref()
            };
            if let Some(text) = text.map(str::trim).filter(|text| !text.is_empty()) {
                chunks.push(text.to_string());
            }
        }
        chunks.join("\n\n")
    }

    pub(crate) async fn before_turn_reminders(
        &self,
        session_id: &str,
        include_plan_snapshot: bool,
    ) -> Vec<String> {
        let plugins: Vec<(String, manifest::ValidatedManifest)> = self
            .enabled_manifests()
            .into_iter()
            .filter(|(_, manifest)| {
                manifest.runtime == PluginRuntime::Service && manifest.agent.before_turn
            })
            .collect();
        let mut reminders = Vec::new();
        for (id, _) in plugins {
            let worker = match self.ensure_service(&id).await {
                Ok(worker) => worker,
                Err(error) => {
                    tracing::warn!(target: "plugins", "beforeTurn hook for `{id}` skipped: {error}");
                    continue;
                }
            };
            let value = match worker
                .request(
                    "hook/beforeTurn",
                    serde_json::json!({
                        "sessionId": session_id,
                        "includePlanSnapshot": include_plan_snapshot,
                    }),
                    Duration::from_secs(5),
                    None,
                )
                .await
            {
                Ok(value) => value,
                Err(error) => {
                    tracing::warn!(target: "plugins", "beforeTurn hook for `{id}` failed: {error}");
                    continue;
                }
            };
            if let Some(reminder) = value.get("reminder").and_then(Value::as_str) {
                let trimmed = reminder.trim();
                if !trimmed.is_empty() {
                    reminders.push(trimmed.chars().take(32 * 1024).collect());
                }
            }
        }
        reminders
    }

    pub(crate) async fn request_context(
        &self,
        session_id: &str,
        run_id: &str,
        is_subagent: bool,
    ) -> PluginRequestContext {
        let plugins: Vec<String> = self
            .enabled_manifests()
            .into_iter()
            .filter(|(_, manifest)| {
                manifest.runtime == PluginRuntime::Service && manifest.agent.request_context
            })
            .map(|(id, _)| id)
            .collect();
        let mut context = PluginRequestContext::default();
        for id in plugins {
            let worker = match self.ensure_service(&id).await {
                Ok(worker) => worker,
                Err(error) => {
                    tracing::warn!(target: "plugins", "requestContext hook for `{id}` skipped: {error}");
                    continue;
                }
            };
            let value = match worker
                .request(
                    "hook/requestContext",
                    serde_json::json!({
                        "sessionId": session_id,
                        "runId": run_id,
                        "isSubagent": is_subagent,
                    }),
                    Duration::from_secs(5),
                    None,
                )
                .await
            {
                Ok(value) => value,
                Err(error) => {
                    tracing::warn!(target: "plugins", "requestContext hook for `{id}` failed: {error}");
                    continue;
                }
            };
            if let Some(prompt) = value.get("systemPrompt").and_then(Value::as_str) {
                let trimmed = prompt.trim();
                if !trimmed.is_empty() {
                    let prompt_limit = if id == BUILTIN_INSTRUCTIONS_PLUGIN_ID {
                        INSTRUCTIONS_CONTEXT_PROMPT_CHARS
                    } else {
                        REQUEST_CONTEXT_PROMPT_CHARS
                    };
                    context
                        .system_prompts
                        .push(trimmed.chars().take(prompt_limit).collect());
                }
            }
            if let Some(reminder) = value.get("reminder").and_then(Value::as_str) {
                let trimmed = reminder.trim();
                if !trimmed.is_empty() {
                    context
                        .reminders
                        .push(trimmed.chars().take(32 * 1024).collect());
                }
            }
        }
        context
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn after_step(
        &self,
        session_id: &str,
        run_id: &str,
        is_subagent: bool,
        has_text: bool,
        has_tool_calls: bool,
        tool_calls: Vec<Value>,
        stop_reason: Option<&str>,
    ) -> Option<String> {
        let plugins: Vec<String> = self
            .enabled_manifests()
            .into_iter()
            .filter(|(_, manifest)| {
                manifest.runtime == PluginRuntime::Service && manifest.agent.after_step
            })
            .map(|(id, _)| id)
            .collect();
        let mut blocks: Vec<String> = Vec::new();
        for id in plugins {
            let worker = match self.ensure_service(&id).await {
                Ok(worker) => worker,
                Err(error) => {
                    tracing::warn!(target: "plugins", "afterStep hook for `{id}` skipped: {error}");
                    continue;
                }
            };
            let value = match worker
                .request(
                    "hook/afterStep",
                    serde_json::json!({
                        "sessionId": session_id,
                        "runId": run_id,
                        "isSubagent": is_subagent,
                        "hasText": has_text,
                        "hasToolCalls": has_tool_calls,
                        "toolCalls": tool_calls,
                        "stopReason": stop_reason,
                    }),
                    Duration::from_secs(5),
                    None,
                )
                .await
            {
                Ok(value) => value,
                Err(error) => {
                    tracing::warn!(target: "plugins", "afterStep hook for `{id}` failed: {error}");
                    continue;
                }
            };
            let Some(block) = value.get("blockTools") else {
                continue;
            };
            if !block.is_object() && block.as_bool() != Some(true) {
                continue;
            }
            let message = block
                .get("message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|message| !message.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("Tool calls were blocked by plugin `{id}`."));
            blocks.push(message.chars().take(32 * 1024).collect());
        }
        (!blocks.is_empty()).then(|| blocks.join("\n\n"))
    }

    pub(crate) async fn call_tool(
        &self,
        plugin_id: &str,
        tool: &str,
        session_id: &str,
        tool_call_id: &str,
        arguments: Value,
        cancel: &CancellationToken,
    ) -> AppResult<PluginToolResult> {
        if cancel.is_cancelled() {
            return Err(AppError::Tool("插件工具调用已取消".into()));
        }
        let worker = self.ensure_service(plugin_id).await?;
        let value = worker
            .request(
                "tool/call",
                serde_json::json!({
                    "tool": tool,
                    "sessionId": session_id,
                    "toolCallId": tool_call_id,
                    "arguments": arguments,
                }),
                service::SERVICE_REQUEST_TIMEOUT,
                Some(cancel),
            )
            .await
            .map_err(AppError::Tool)?;
        decode_tool_result(&value).map_err(AppError::Tool)
    }

    pub(crate) async fn notify_event(&self, event: &str, session_id: Option<&str>, payload: Value) {
        let plugins: Vec<String> = self
            .enabled_manifests()
            .into_iter()
            .filter(|(_, manifest)| {
                manifest.runtime == PluginRuntime::Service
                    && manifest::allows(manifest.permissions.as_deref(), "event/notify")
            })
            .map(|(id, _)| id)
            .collect();
        for id in plugins {
            let worker = match self.ensure_service(&id).await {
                Ok(worker) => worker,
                Err(error) => {
                    tracing::debug!(target: "plugins", "event notify for `{id}` skipped: {error}");
                    continue;
                }
            };
            let params = serde_json::json!({
                "event": event,
                "sessionId": session_id,
                "payload": payload,
            });
            if let Err(error) = worker.notify("event/notify", params).await {
                tracing::debug!(target: "plugins", "event notify for `{id}` failed: {error}");
            }
        }
    }

    pub(crate) async fn ui_call(
        &self,
        plugin_id: &str,
        session_id: &str,
        method: &str,
        params: Value,
    ) -> AppResult<Value> {
        if method.trim().is_empty() || method.chars().count() > 128 {
            return Err(AppError::InvalidArg(
                "plugin UI call method must be 1–128 characters".to_string(),
            ));
        }
        let worker = self.ensure_service(plugin_id).await?;
        worker
            .request(
                "ui/call",
                serde_json::json!({
                    "sessionId": session_id,
                    "method": method,
                    "params": params,
                }),
                service::SERVICE_REQUEST_TIMEOUT,
                None,
            )
            .await
            .map_err(AppError::Tool)
    }

    fn enroll(&self, id: &str) -> AppResult<(u64, CancellationToken, u64, Option<PathBuf>)> {
        let generations = lock(&self.generations);
        let state = lock(&self.state);
        let entry = enabled_entry(&state, id)?;
        let call_id = self.next_call.fetch_add(1, Ordering::SeqCst);
        if self.shutdown.is_cancelled() {
            return Err(AppError::Tool("插件宿主已停止".into()));
        }
        let token = self.shutdown.child_token();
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

fn decode_invoke_result(value: &Value) -> Result<PluginInvokeResult, String> {
    let object = value
        .as_object()
        .ok_or_else(|| "plugin result must be a JSON object".to_string())?;
    let text_field = |name: &str| -> Result<Option<String>, String> {
        match object.get(name) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(text)) => {
                if text.len() > 64 * 1024 {
                    return Err(format!("plugin result `{name}` exceeds 65536 bytes"));
                }
                Ok(Some(runtime::sanitize_text(text)))
            }
            Some(_) => Err(format!("plugin result `{name}` must be a string")),
        }
    };
    Ok(PluginInvokeResult {
        message: text_field("message")?,
        prompt: text_field("prompt")?,
        data: object.get("data").filter(|value| !value.is_null()).cloned(),
        debug_log: None,
        debug_error: None,
    })
}

fn decode_tool_result(value: &Value) -> Result<PluginToolResult, String> {
    let object = value
        .as_object()
        .ok_or_else(|| "plugin tool result must be a JSON object".to_string())?;
    let is_error = object
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let details = object
        .get("details")
        .filter(|value| !value.is_null())
        .cloned();
    let content = if let Some(content) = object.get("content") {
        if content.is_null() {
            Vec::new()
        } else {
            serde_json::from_value::<Vec<ToolResultContentPart>>(content.clone())
                .map_err(|error| format!("invalid plugin tool content: {error}"))?
        }
    } else if let Some(text) = object.get("text").and_then(Value::as_str) {
        vec![ToolResultContentPart::Text {
            text: text.to_string(),
        }]
    } else {
        Vec::new()
    };
    Ok(PluginToolResult {
        content,
        is_error,
        details,
    })
}

pub(crate) fn attach_default_plugin_runtime(
    state: &Arc<AppRuntimeState>,
    agent_dir: Option<&Path>,
) -> Arc<PluginManager> {
    let paths = crate::config::paths::PiPaths::resolve_with_dir(agent_dir);
    let manager = Arc::new(PluginManager::new(paths.plugins_dir()));
    if let Err(error) = manager.ensure_builtin_plugins() {
        tracing::warn!(target: "plugins", "could not install bundled plugins: {error}");
    }
    state.attach_plugins(Arc::clone(&manager));
    manager.attach_host_state(Arc::downgrade(state));
    manager
}

/// One-time migration of the old host-owned progress discipline settings into the
/// built-in plugin's private data file. Returns the legacy enabled flag when a
/// migration ran (used only when the plugin has no state entry yet).
fn migrate_legacy_progress_rules(root: &Path) -> Option<bool> {
    let data_dir = root.join(".data");
    let target = data_dir.join(format!("{BUILTIN_PROGRESS_RULES_PLUGIN_ID}.json"));
    if std::fs::symlink_metadata(&target).is_ok() {
        return None;
    }
    let settings_path = root
        .parent()
        .filter(|path| !path.as_os_str().is_empty())?
        .join("settings.json");
    let raw = std::fs::read_to_string(&settings_path).ok()?;
    let text = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    let document: Value = serde_json::from_str(text).ok()?;
    let legacy_value = document.get("progressRules")?;
    let legacy = legacy_value.as_object();
    match std::fs::symlink_metadata(&data_dir) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => return None,
        Err(_) => std::fs::create_dir_all(&data_dir).ok()?,
        Ok(_) => {}
    }
    let mut migrated = serde_json::Map::new();
    if let Some(legacy) = legacy {
        for key in [
            "everySteps",
            "nudge",
            "failOnSilent",
            "reminder",
            "gateMessage",
            "text",
        ] {
            if let Some(value) = legacy.get(key).filter(|value| !value.is_null()) {
                migrated.insert(key.to_string(), value.clone());
            }
        }
    }
    let bytes = serde_json::to_vec_pretty(&Value::Object(migrated)).ok()?;
    if let Err(error) = crate::config::write_file_atomic(&target, &bytes) {
        tracing::warn!(
            target: "plugins",
            "failed to migrate legacy progress rules settings: {error}"
        );
        return None;
    }
    let enabled = legacy
        .and_then(|legacy| legacy.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if let Err(error) = crate::config::settings::update_global_settings(
        &settings_path,
        |_| serde_json::json!({ "progressRules": null }),
    ) {
        tracing::warn!(
            target: "plugins",
            "failed to remove legacy progress rules settings: {error}"
        );
    }
    Some(enabled)
}

/// One-time migration of the old host-owned instruction settings into the
/// built-in instructions plugin's private data file. The plugin starts disabled.
fn migrate_legacy_instructions(root: &Path) {
    let data_dir = root.join(".data");
    let target = data_dir.join(format!("{BUILTIN_INSTRUCTIONS_PLUGIN_ID}.json"));
    if std::fs::symlink_metadata(&target).is_ok() {
        return;
    }
    let Some(settings_path) = root
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .map(|path| path.join("settings.json"))
    else {
        return;
    };
    let Ok(raw) = std::fs::read_to_string(&settings_path) else {
        return;
    };
    let text = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    let Ok(document) = serde_json::from_str::<Value>(text) else {
        return;
    };
    let Some(legacy) = document.as_object() else {
        return;
    };
    let mut migrated = serde_json::Map::new();
    for (from, to) in [
        ("projectDocMaxBytes", "maxBytes"),
        ("projectDocFallbackFilenames", "fallbackFilenames"),
        ("enableCodexGlobalGuidance", "codexGlobalEnabled"),
    ] {
        if let Some(value) = legacy.get(from).filter(|value| !value.is_null()) {
            migrated.insert(to.to_string(), value.clone());
        }
    }
    if migrated.is_empty() {
        return;
    }
    match std::fs::symlink_metadata(&data_dir) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => return,
        Err(_) => {
            if std::fs::create_dir_all(&data_dir).is_err() {
                return;
            }
        }
        Ok(_) => {}
    }
    let bytes = match serde_json::to_vec_pretty(&Value::Object(migrated)) {
        Ok(bytes) => bytes,
        Err(_) => return,
    };
    if let Err(error) = crate::config::write_file_atomic(&target, &bytes) {
        tracing::warn!(
            target: "plugins",
            "failed to migrate legacy instruction settings: {error}"
        );
        return;
    }
    if let Err(error) = crate::config::settings::update_global_settings(&settings_path, |_| {
        serde_json::json!({
            "projectDocMaxBytes": null,
            "projectDocFallbackFilenames": null,
            "enableCodexGlobalGuidance": null,
        })
    }) {
        tracing::warn!(
            target: "plugins",
            "failed to remove legacy instruction settings: {error}"
        );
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
    if manifest.requires_ui_file() {
        store::open_regular_file_capped(
            &dir.join(store::UI_FILE_NAME),
            store::UI_MAX_BYTES,
            store::UI_FILE_NAME,
        )?;
    }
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
    let is_builtin = is_builtin_plugin_id(&id);
    PluginInfo {
        api_version: manifest::API_VERSION,
        id,
        name: dir
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("plugin")
            .to_string(),
        version: String::new(),
        min_host_version: None,
        min_sdk_version: None,
        permissions: None,
        configuration: Vec::new(),
        description: None,
        commands: Vec::new(),
        prompts: Vec::new(),
        panels: Vec::new(),
        runtime: PluginRuntime::Command,
        tools: Vec::new(),
        agent: PluginAgent::default(),
        is_builtin,
        development_path: None,
        enabled: false,
        digest: None,
        upgrade: None,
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

    mod distribution;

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
        let result = match manager
            .invoke("sdk.demo", "greet", "世界", inputs, None)
            .await
        {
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
            .invoke("sdk.demo", "empty", "", HashMap::new(), None)
            .await
            .expect("empty result");
        assert!(empty.message.is_none() && empty.prompt.is_none() && empty.data.is_none());

        let error = manager
            .invoke("sdk.demo", "boom", "", HashMap::new(), None)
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
        let task = tokio::spawn(async move {
            for_task
                .invoke("demo", "run", "", HashMap::new(), None)
                .await
        });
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
        let mut invocation =
            std::pin::pin!(manager.invoke("demo", "run", "", HashMap::new(), None));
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
            .invoke("demo", "run", "", HashMap::new(), None)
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

    fn lifecycle_fixture(manager: &PluginManager, root: &Path, id: &str, script: &str) {
        let source = root.join(id);
        let manifest = serde_json::json!({
            "apiVersion":1, "id":id, "name":id, "version":"1", "runtime":"service", "permissions":[]
        });
        write_file(&source.join("plugin.json"), manifest.to_string().as_bytes());
        write_file(
            &source.join("bundle.mjs"),
            [SDK_SOURCE, script].join("\n").as_bytes(),
        );
        install(manager, &source);
        manager.set_enabled(id, true).unwrap();
    }

    #[tokio::test]
    async fn service_lifecycle_backoff_restart_and_cleanup() {
        let root = TempRoot::new("service-recovery");
        let manager = PluginManager::new(root.0.join("plugins"));
        let script = r#"
import {appendFileSync} from 'node:fs';
await runService({
  async deactivate({signal}) {
    await new Promise(resolve => setTimeout(resolve, 20));
    if (signal.aborted) appendFileSync('trace', 'D');
  },
  uiCall({method}) {
    if (method === 'crash') { appendFileSync('trace', 'X'); process.exit(1); }
    if (method === 'error') throw new PluginError('业务提示');
    if (method === 'bad') process.stdout.write('not JSON\n');
    return 'ok';
  }
});"#;
        lifecycle_fixture(&manager, &root.0, "demo", script);
        lifecycle_fixture(&manager, &root.0, "other", script);
        let status = || serde_json::to_value(manager.runtime_status("demo").unwrap()).unwrap();
        let trace = || std::fs::read_to_string(root.0.join("plugins/demo/trace")).unwrap();
        let call = |method| manager.ui_call("demo", "", method, Value::Null);
        assert_eq!(status()["state"], "idle");
        assert!(lock(&manager.services).is_empty());
        if let Err(error) = call("ping").await {
            if error.to_string().contains("Node.js 20 or newer") {
                return;
            }
            panic!("服务启动失败：{error}");
        }
        assert!(call("error").await.is_err());
        assert_eq!(status()["lastError"], "request");
        assert_eq!(status()["state"], "running");
        assert!(!status().to_string().contains("业务提示"));
        assert!(call("crash").await.is_err());
        assert_eq!(status()["state"], "backoff");
        assert_eq!(status()["lastError"], "exited");
        assert!(call("ping")
            .await
            .unwrap_err()
            .to_string()
            .contains("秒后重试"));
        assert_eq!(
            manager
                .ui_call("other", "", "ping", Value::Null)
                .await
                .unwrap(),
            "ok"
        );
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(status()["state"], "idle");
        let (a, b) = tokio::join!(call("ping"), call("ping"));
        assert_eq!(a.unwrap(), "ok");
        assert_eq!(b.unwrap(), "ok");
        assert_eq!(trace(), "X");
        assert_eq!(status()["restartCount"], 1);
        assert!(status()["lastRestartAt"].is_number());
        assert!(status()["lastDurationMs"].is_number());
        assert!(call("bad").await.is_err());
        assert_eq!(status()["lastError"], "protocol");
        assert_eq!(status()["state"], "backoff");
        manager.restart_service("demo").await.unwrap();
        assert_eq!(call("ping").await.unwrap(), "ok");
        assert_eq!(status()["restartCount"], 2);
        // 协议损坏时 SDK 可能来得及清理，也可能被强制终止；只比较正常停用的增量。
        let before = trace();
        manager.restart_service("demo").await.unwrap();
        assert_eq!(trace(), format!("{before}D"));
        assert_eq!(call("ping").await.unwrap(), "ok");
        manager.set_enabled("demo", false).unwrap();
        assert_eq!(trace(), format!("{before}DD"));
        assert!(manager.restart_service("demo").await.is_err());
        manager.shutdown().await;
        assert_eq!(
            std::fs::read_to_string(root.0.join("plugins/other/trace")).unwrap(),
            "D"
        );
        assert!(manager.ensure_service("other").await.is_err());
    }

    #[tokio::test]
    async fn service_lifecycle_cancels_only_the_target_request() {
        use serde_json::json;
        let root = TempRoot::new("request-cancellation");
        let manager = PluginManager::new(root.0.join("plugins"));
        lifecycle_fixture(
            &manager,
            &root.0,
            "demo",
            r#"
let announce;
const started = new Promise(resolve => { announce = resolve; });
let first, second;
const aborted = [new Promise(resolve => { first = resolve; }), new Promise(resolve => { second = resolve; })];
await runService({
  tools: {
    wait({signal}) {
      announce();
      return new Promise(resolve => signal.addEventListener('abort', () => { first(true); resolve({}); }));
    }
  },
  async uiCall({method,signal}) {
    if (method === 'started') { await started; return !signal.aborted; }
    if (method === 'slow') return new Promise(resolve => signal.addEventListener('abort', () => { second(true); resolve('late'); }));
    if (method === 'aborted') return Promise.all(aborted);
    return !signal.aborted;
  }
});"#,
        );
        let worker = match manager.ensure_service("demo").await {
            Ok(worker) => worker,
            Err(error) if error.to_string().contains("Node.js 20 or newer") => return,
            Err(error) => panic!("服务启动失败：{error}"),
        };
        let status = || serde_json::to_value(manager.runtime_status("demo").unwrap()).unwrap();
        let ui = |method| {
            worker.request(
                "ui/call",
                json!({"method":method}),
                Duration::from_secs(3),
                None,
            )
        };
        let cancel = CancellationToken::new();
        let (result, ()) = tokio::join!(
            manager.call_tool("demo", "wait", "s1", "t1", json!({}), &cancel),
            async {
                assert_eq!(ui("started").await.unwrap(), true);
                assert_eq!(status()["inFlight"], 1);
                cancel.cancel();
            }
        );
        assert!(result.unwrap_err().to_string().contains("已取消"));
        assert!(status()["lastError"].is_null());
        assert!(worker
            .request(
                "ui/call",
                json!({"method":"slow"}),
                Duration::from_millis(50),
                None
            )
            .await
            .unwrap_err()
            .contains("超时"));
        assert_eq!(ui("aborted").await.unwrap(), json!([true, true]));
        assert_eq!(ui("ping").await.unwrap(), true);
        assert_eq!(status()["lastError"], "timeout");
        assert_eq!(status()["inFlight"], 0);
        assert_eq!(status()["restartCount"], 0);
        manager.shutdown().await;
    }

    #[tokio::test]
    async fn configuration_migrates_overrides_and_saves_atomically() {
        use serde_json::json;
        let root = TempRoot::new("config");
        let source = write_source(&root.0, "demo", false);
        let plugins = root.0.join("plugins");
        let manager = Arc::new(PluginManager::new(plugins.clone()));
        let manifest = json!({"apiVersion":1,"id":"demo","name":"示例","version":"2","configuration":[
            {"key":"name","renamedFrom":"label","title":"名称","type":"string","maxLength":4,"default":"默认"},
            {"key":"count","title":"条数","type":"number","min":1,"max":5,"default":3},
            {"key":"mode","title":"模式","type":"enum","options":["a","b"],"default":"a"}
        ]});
        write_file(&source.join("plugin.json"), manifest.to_string().as_bytes());
        install(&manager, &source);
        assert!(manager.plugin_config("demo".into(), None).await.is_err());
        manager.set_enabled("demo", true).unwrap();
        let path = plugins.join(".config/demo.json");
        let previous = json!({"label":"旧名称", "count":9, "removed":true});
        write_file(&path, previous.to_string().as_bytes());
        let access = |change| manager.plugin_config("demo".into(), change);
        assert_eq!(
            access(None).await.unwrap(),
            json!({"name":"旧名称","count":3,"mode":"a"})
        );
        for patch in [
            json!({"count":4, "mode":"z"}),
            json!({"extra":true}),
            json!({"count":"2"}),
        ] {
            assert!(access(Some(json!({"patch":patch}))).await.is_err());
        }
        let saved = || serde_json::from_slice::<Value>(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved(), previous);
        let (first, second) = tokio::join!(
            access(Some(json!({"patch":{"count":4}}))),
            access(Some(json!({"patch":{"mode":"b"}})))
        );
        first.unwrap();
        second.unwrap();
        let updated = json!({"name":"旧名称","count":4,"mode":"b"});
        assert_eq!(saved(), updated);
        let restarted = Arc::new(PluginManager::new(plugins.clone()));
        assert_eq!(
            restarted.plugin_config("demo".into(), None).await.unwrap(),
            updated
        );
        assert_eq!(
            access(Some(json!({"reset":true}))).await.unwrap(),
            json!({"name":"默认","count":3,"mode":"a"})
        );
        access(Some(json!({"patch":{"count":3.0}}))).await.unwrap();
        assert_eq!(saved(), json!({}));
        write_file(&plugins.join("demo/bundle.mjs"), b"// changed");
        assert!(access(Some(json!({"patch":{"count":4}}))).await.is_err());
        assert_eq!(saved(), json!({}));
    }

    #[tokio::test]
    async fn configuration_reaches_real_commands_and_only_the_subscribed_service() {
        use serde_json::json;
        let root = TempRoot::new("config-rpc");
        let manager = Arc::new(PluginManager::new(root.0.join("plugins")));
        let service = r#"
const changes = [];
await runService({
  onEvent({event, payload}) { if (event === 'config/changed') changes.push(payload.config.count); },
  async uiCall({method, host}) {
    if (method === 'save') {
      try { return await host.config.update({ count: 4 }); } catch (error) { return error.code; }
    }
    if (method === 'reset') return host.config.reset();
    await host.settings.set({count: 99}).catch(() => {});
    return {changes, config: await host.config.get(), private: (await host.settings.get()).settings};
  },
  commands: { run({config}) { return {data: config}; } }
});"#;
        for (id, permissions) in [
            ("command", json!([])),
            (
                "writer",
                json!(["settings/get", "settings/set", "event/notify"]),
            ),
            ("reader", json!(["settings/get"])),
        ] {
            let source = root.0.join(id);
            let manifest = json!({
                "apiVersion":1, "id":id, "name":id, "version":"1", "permissions":permissions,
                "runtime":if id == "command" {"command"} else {"service"},
                "commands":[{"id":"run","title":"运行"}],
                "configuration":[{"key":"count","title":"条数","type":"number","default":1}]
            });
            let script = if id == "command" {
                "await runExtension(({config}) => ({data:config}));"
            } else {
                service
            };
            write_file(&source.join("plugin.json"), manifest.to_string().as_bytes());
            write_file(
                &source.join("bundle.mjs"),
                [SDK_SOURCE, script].join("\n").as_bytes(),
            );
            install(&manager, &source);
            manager.set_enabled(id, true).unwrap();
        }
        let save =
            |id: &str, n| manager.plugin_config(id.to_owned(), Some(json!({"patch":{"count":n}})));
        let call = |id, method| manager.ui_call(id, "", method, Value::Null);
        save("writer", 2).await.unwrap();
        assert!(lock(&manager.services).is_empty());
        save("command", 5).await.unwrap();
        for (id, n) in [("command", 5), ("writer", 2)] {
            let result = manager.invoke(id, "run", "", HashMap::new(), None).await;
            if let Err(error) = &result {
                if error.to_string().contains("Node.js 20 or newer") {
                    return;
                }
            }
            assert_eq!(result.unwrap().data, Some(json!({"count":n})));
        }
        assert_eq!(call("reader", "save").await.unwrap(), -32003);
        save("reader", 8).await.unwrap();
        save("writer", 3).await.unwrap();
        manager
            .plugin_config("writer".into(), Some(json!({"patch":{"count":3.0}})))
            .await
            .unwrap();
        assert_eq!(call("writer", "save").await.unwrap(), json!({"count":4}));
        assert_eq!(call("writer", "reset").await.unwrap(), json!({"count":1}));
        assert_eq!(
            call("writer", "read").await.unwrap(),
            json!({"changes":[3,4,1],"config":{"count":1},"private":{"count":99}})
        );
        assert_eq!(
            call("reader", "read").await.unwrap(),
            json!({"changes":[],"config":{"count":8},"private":{}})
        );
        manager.set_enabled("reader", false).unwrap();
        manager.set_enabled("writer", false).unwrap();
    }

    #[tokio::test]
    async fn service_permissions_gate_events_and_host_writes() {
        let root = TempRoot::new("permissions");
        let manager = PluginManager::new(root.0.join("plugins"));
        let bundle = [
            SDK_SOURCE,
            r#"
const events = [];
await runService({
  onEvent({ event }) { events.push(event); },
  async uiCall({ host }) {
    let code = null;
    try {
      await host.settings.set({ saved: true });
    } catch (error) {
      code = error.code;
    }
    const { settings } = await host.settings.get();
    return { events, code, settings };
  }
});"#,
        ]
        .join("\n");
        for id in ["legacy", "readonly"] {
            let source = root.0.join(id);
            let mut manifest = serde_json::json!({
                "apiVersion": 1, "id": id, "name": id, "version": "1", "runtime": "service"
            });
            if id == "readonly" {
                manifest["permissions"] = serde_json::json!(["settings/get"]);
            }
            write_file(&source.join("plugin.json"), manifest.to_string().as_bytes());
            write_file(&source.join("bundle.mjs"), bundle.as_bytes());
            install(&manager, &source);
            manager.set_enabled(id, true).unwrap();
        }
        manager.notify_event("run/started", None, Value::Null).await;
        assert!(!lock(&manager.services).contains_key("readonly"));
        let call = |id| manager.ui_call(id, "", "probe", Value::Null);
        let legacy = match call("legacy").await {
            Err(error) if error.to_string().contains("Node.js 20 or newer") => return,
            result => result.unwrap(),
        };
        assert_eq!(
            legacy,
            serde_json::json!({
                "events": ["run/started"], "code": null, "settings": {"saved": true}
            })
        );
        assert_eq!(
            call("readonly").await.unwrap(),
            serde_json::json!({
                "events": [], "code": -32003, "settings": {}
            })
        );
        manager.set_enabled("legacy", false).unwrap();
        manager.set_enabled("readonly", false).unwrap();
    }

    #[tokio::test]
    async fn service_plugin_handles_commands_tools_hooks_and_ui_calls() {
        let root = TempRoot::new("service");
        let plugins = root.0.join("plugins");
        let source = root.0.join("source-svc.demo");
        write_file(
            &source.join("plugin.json"),
            br#"{
  "apiVersion": 1,
  "id": "svc.demo",
  "name": "Service Demo",
  "version": "1.0.0",
  "runtime": "service",
  "commands": [{"id": "run", "title": "Run"}],
  "tools": [{"name": "svc_echo", "description": "Echo arguments", "parameters": {"type": "object"}}],
  "agent": {"systemPrompt": "Service prompt", "beforeTurn": true, "requestContext": true, "afterStep": true},
  "panels": [{"id": "main", "title": "Main", "ui": "ui.html", "placement": "workbench"}]
}"#,
        );
        write_file(
            &source.join("ui.html"),
            b"<!doctype html><html><body>service ui</body></html>",
        );
        write_file(
            &source.join("bundle.mjs"),
            br#"import { createInterface } from "node:readline";
const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
reader.on("line", (line) => {
  if (!line.trim()) return;
  const request = JSON.parse(line);
  let result = {};
  if (request.method === "command/run") {
    result = { message: `svc:${request.params.command}:${request.params.args}` };
  } else if (request.method === "tool/call") {
    result = {
      content: [{ type: "text", text: JSON.stringify(request.params.arguments) }],
      details: { sessionId: request.params.sessionId },
    };
  } else if (request.method === "hook/beforeTurn") {
    result = { reminder: `reminder:${request.params.sessionId}` };
  } else if (request.method === "hook/requestContext") {
    result = {
      systemPrompt: `ctx:${request.params.isSubagent}`,
      reminder: `ctxrem:${request.params.runId}`,
    };
  } else if (request.method === "hook/afterStep") {
    result = request.params.hasToolCalls
      ? { blockTools: { message: `blocked:${request.params.toolCalls[0].name}` } }
      : {};
  } else if (request.method === "ui/call") {
    result = { method: request.params.method };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
});
reader.on("close", () => process.exit(0));
"#,
        );
        let manager = PluginManager::new(plugins);
        let inspected = manager.inspect(source.to_str().unwrap()).unwrap();
        let digest = inspected.digest.unwrap();
        let installed = manager.install(source.to_str().unwrap(), &digest).unwrap();
        assert!(!installed.is_builtin);
        manager.set_enabled("svc.demo", true).unwrap();

        let result = match manager
            .invoke("svc.demo", "run", "hi", HashMap::new(), Some("s1".into()))
            .await
        {
            Ok(result) => result,
            Err(error) => {
                let message = error.to_string();
                if message.contains("Node.js 20 or newer") {
                    eprintln!("skipping service plugin test: Node.js 20+ not available");
                    return;
                }
                panic!("service invoke failed: {message}");
            }
        };
        assert_eq!(result.message.as_deref(), Some("svc:run:hi"));

        let tools = manager.enabled_service_tool_definitions(false);
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].1.name, "svc_echo");
        assert_eq!(
            manager.tool_owner("svc_echo", false).as_deref(),
            Some("svc.demo")
        );
        assert!(manager.tool_owner("svc_echo", true).is_none());
        assert_eq!(manager.plugin_agent_prompt(false), "Service prompt");

        let tool_out = manager
            .call_tool(
                "svc.demo",
                "svc_echo",
                "s1",
                "call-1",
                serde_json::json!({"x": 1}),
                &CancellationToken::new(),
            )
            .await
            .expect("tool call");
        assert!(!tool_out.is_error);
        match &tool_out.content[0] {
            ToolResultContentPart::Text { text } => assert_eq!(text, "{\"x\":1}"),
            _ => panic!("expected text tool content"),
        }
        assert_eq!(
            tool_out.details,
            Some(serde_json::json!({"sessionId": "s1"}))
        );

        let reminders = manager.before_turn_reminders("s1", true).await;
        assert_eq!(reminders, vec!["reminder:s1".to_string()]);
        let context = manager.request_context("s1", "run-1", false).await;
        assert_eq!(context.system_prompts, vec!["ctx:false".to_string()]);
        assert_eq!(context.reminders, vec!["ctxrem:run-1".to_string()]);
        let block = manager
            .after_step(
                "s1",
                "run-1",
                false,
                false,
                true,
                vec![serde_json::json!({"id": "c1", "name": "bash"})],
                Some("toolUse"),
            )
            .await;
        assert_eq!(block.as_deref(), Some("blocked:bash"));
        assert_eq!(
            manager
                .after_step("s1", "run-1", true, true, false, Vec::new(), Some("stop"))
                .await,
            None
        );
        let ui = manager
            .ui_call("svc.demo", "s1", "hello", serde_json::json!({"a": 1}))
            .await
            .unwrap();
        assert_eq!(ui, serde_json::json!({"method": "hello"}));
        let html = manager.load_enabled_ui("svc.demo").unwrap();
        assert!(html.contains("service ui"));
        manager.set_enabled("svc.demo", false).unwrap();
        manager.uninstall("svc.demo").unwrap();
    }

    #[test]
    fn embedded_instructions_plugin_installs_disabled_and_migrates_legacy_settings() {
        let root = TempRoot::new("builtin-instructions");
        let plugins = root.0.join("plugins");
        let settings = root.0.join("settings.json");
        write_file(
            &settings,
            br#"{
  "projectDocMaxBytes": 65536,
  "projectDocFallbackFilenames": ["CLAUDE.md", "TEAM.md"],
  "enableCodexGlobalGuidance": false,
  "permissionMode": "readOnly"
}"#,
        );
        let manager = PluginManager::new(plugins.clone());
        manager.ensure_builtin_plugins().unwrap();

        let listed = manager.list().unwrap();
        let instructions = listed
            .iter()
            .find(|plugin| plugin.id == BUILTIN_INSTRUCTIONS_PLUGIN_ID)
            .expect("bundled instructions plugin");
        assert!(instructions.is_builtin);
        assert!(
            !instructions.enabled,
            "instructions plugin must default to disabled"
        );
        assert_eq!(instructions.version, "1.0.0");
        assert_eq!(instructions.runtime, PluginRuntime::Service);
        assert!(instructions.agent.request_context);
        assert!(!instructions.agent.after_step);
        assert_eq!(instructions.panels.len(), 1);
        assert_eq!(
            instructions.panels[0].placement,
            PluginPanelPlacement::Settings
        );
        assert_eq!(instructions.panels[0].ui.as_deref(), Some("ui.html"));
        assert!(manager.uninstall(BUILTIN_INSTRUCTIONS_PLUGIN_ID).is_err());

        let plugin_data: Value = serde_json::from_str(
            &std::fs::read_to_string(
                plugins
                    .join(".data")
                    .join(format!("{BUILTIN_INSTRUCTIONS_PLUGIN_ID}.json")),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(plugin_data["maxBytes"], 65536);
        assert_eq!(
            plugin_data["fallbackFilenames"],
            serde_json::json!(["CLAUDE.md", "TEAM.md"])
        );
        assert_eq!(plugin_data["codexGlobalEnabled"], false);

        let saved_settings: Value =
            serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap();
        assert!(saved_settings.get("projectDocMaxBytes").is_none());
        assert!(saved_settings.get("projectDocFallbackFilenames").is_none());
        assert!(saved_settings.get("enableCodexGlobalGuidance").is_none());
        assert_eq!(saved_settings["permissionMode"], "readOnly");

        let enabled = manager
            .set_enabled(BUILTIN_INSTRUCTIONS_PLUGIN_ID, true)
            .unwrap();
        assert!(enabled.enabled);
        assert!(manager
            .load_enabled_ui(BUILTIN_INSTRUCTIONS_PLUGIN_ID)
            .is_ok());
        manager.ensure_builtin_plugins().unwrap();
        assert!(manager.is_enabled(BUILTIN_INSTRUCTIONS_PLUGIN_ID));

        // Re-running startup keeps migrated data instead of re-reading legacy keys.
        write_file(
            &plugins
                .join(".data")
                .join(format!("{BUILTIN_INSTRUCTIONS_PLUGIN_ID}.json")),
            br#"{"maxBytes": 1024}"#,
        );
        write_file(&settings, br#"{"projectDocMaxBytes": 2048}"#);
        manager.ensure_builtin_plugins().unwrap();
        let kept: Value = serde_json::from_str(
            &std::fs::read_to_string(
                plugins
                    .join(".data")
                    .join(format!("{BUILTIN_INSTRUCTIONS_PLUGIN_ID}.json")),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(kept["maxBytes"], 1024);
    }

    #[test]
    fn retires_removed_builtin_timeline_plugin_on_startup() {
        let root = TempRoot::new("retire-builtin-timeline");
        let plugins = root.0.join("plugins");
        let legacy_dir = plugins.join(RETIRED_TIMELINE_PLUGIN_ID);
        std::fs::create_dir_all(&legacy_dir).unwrap();
        std::fs::write(legacy_dir.join("plugin.json"), b"{}").unwrap();
        let mut initial = PluginsState::default();
        initial.plugins.insert(
            RETIRED_TIMELINE_PLUGIN_ID.to_string(),
            PluginStateEntry {
                development_path: None,
                enabled: true,
                digest: Some("old-digest".to_string()),
            },
        );
        save_state(&plugins, &initial).unwrap();

        let manager = PluginManager::new(plugins);
        manager.ensure_builtin_plugins().unwrap();

        assert!(!legacy_dir.exists());
        assert!(!manager.is_enabled(RETIRED_TIMELINE_PLUGIN_ID));
        let listed = manager.list().unwrap();
        assert!(!listed
            .iter()
            .any(|plugin| plugin.id == RETIRED_TIMELINE_PLUGIN_ID));
        assert!(listed
            .iter()
            .any(|plugin| plugin.id == BUILTIN_PROGRESS_RULES_PLUGIN_ID && plugin.is_builtin));
    }

    #[test]
    fn embedded_progress_rules_plugin_repairs_missing_manifest() {
        let root = TempRoot::new("builtin-progress-rules-repair");
        let plugins = root.0.join("plugins");
        let manager = PluginManager::new(plugins.clone());
        let id = BUILTIN_PROGRESS_RULES_PLUGIN_ID;
        manager.ensure_builtin_plugins().unwrap();
        manager.set_enabled(id, false).unwrap();

        let dir = plugins.join(id);
        let manifest = dir.join(store::MANIFEST_FILE_NAME);
        #[cfg(windows)]
        let _directory_in_use = {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_READ, FILE_SHARE_WRITE,
            };

            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(&dir)
                .unwrap()
        };

        std::fs::remove_file(&manifest).unwrap();
        manager.ensure_builtin_plugins().unwrap();
        assert!(manifest.is_file());
        assert!(!manager.is_enabled(id));

        std::fs::remove_file(&manifest).unwrap();
        assert!(manager.set_enabled(id, true).unwrap().enabled);
        assert!(manager.load_enabled_ui(id).is_ok());
    }

    #[test]
    fn embedded_progress_rules_plugin_migrates_legacy_settings_once() {
        let root = TempRoot::new("builtin-progress-rules");
        let plugins = root.0.join("plugins");
        let settings = root.0.join("settings.json");
        write_file(
            &settings,
            br#"{
  "progressRules": {
    "enabled": false,
    "everySteps": 4,
    "nudge": false,
    "failOnSilent": true,
    "reminder": "legacy reminder",
    "gateMessage": "legacy gate",
    "text": "legacy prompt"
  },
  "permissionMode": "readOnly"
}"#,
        );
        let manager = PluginManager::new(plugins.clone());
        manager.ensure_builtin_plugins().unwrap();

        let listed = manager.list().unwrap();
        let progress = listed
            .iter()
            .find(|plugin| plugin.id == BUILTIN_PROGRESS_RULES_PLUGIN_ID)
            .expect("bundled progress rules plugin");
        assert!(progress.is_builtin);
        assert!(
            !progress.enabled,
            "legacy enabled=false should migrate to plugin state"
        );
        assert_eq!(progress.version, "2.0.0");
        assert_eq!(progress.runtime, PluginRuntime::Service);
        assert!(progress.agent.request_context);
        assert!(progress.agent.after_step);
        assert!(progress.tools.is_empty());
        assert_eq!(progress.panels.len(), 1);
        assert_eq!(progress.panels[0].placement, PluginPanelPlacement::Settings);
        assert!(progress.panels[0].ui.as_deref() == Some("ui.html"));
        let html = manager.load_enabled_ui(BUILTIN_PROGRESS_RULES_PLUGIN_ID);
        assert!(
            html.is_err(),
            "disabled migrated plugin should not load UI yet"
        );
        assert!(manager.uninstall(BUILTIN_PROGRESS_RULES_PLUGIN_ID).is_err());

        let plugin_data: Value = serde_json::from_str(
            &std::fs::read_to_string(
                plugins
                    .join(".data")
                    .join(format!("{BUILTIN_PROGRESS_RULES_PLUGIN_ID}.json")),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(plugin_data["everySteps"], 4);
        assert_eq!(plugin_data["nudge"], false);
        assert_eq!(plugin_data["failOnSilent"], true);
        assert_eq!(plugin_data["reminder"], "legacy reminder");
        assert_eq!(plugin_data["gateMessage"], "legacy gate");
        assert_eq!(plugin_data["text"], "legacy prompt");
        assert!(plugin_data.get("enabled").is_none());

        let saved_settings: Value =
            serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap();
        assert!(saved_settings.get("progressRules").is_none());
        assert_eq!(saved_settings["permissionMode"], "readOnly");

        // Re-running startup must not overwrite the migrated data or user state.
        write_file(
            &plugins
                .join(".data")
                .join(format!("{BUILTIN_PROGRESS_RULES_PLUGIN_ID}.json")),
            br#"{"everySteps": 9}"#,
        );
        write_file(&settings, br#"{"progressRules":{"everySteps":2}}"#);
        manager
            .set_enabled(BUILTIN_PROGRESS_RULES_PLUGIN_ID, true)
            .unwrap();
        manager.ensure_builtin_plugins().unwrap();
        let reloaded = manager
            .list()
            .unwrap()
            .into_iter()
            .find(|plugin| plugin.id == BUILTIN_PROGRESS_RULES_PLUGIN_ID)
            .unwrap();
        assert!(reloaded.enabled);
        assert!(reloaded.error.is_none());
        let kept: Value = serde_json::from_str(
            &std::fs::read_to_string(
                plugins
                    .join(".data")
                    .join(format!("{BUILTIN_PROGRESS_RULES_PLUGIN_ID}.json")),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(kept["everySteps"], 9);
    }

    #[test]
    fn embedded_progress_rules_plugin_cleans_null_legacy_setting() {
        let root = TempRoot::new("builtin-progress-rules-null");
        let plugins = root.0.join("plugins");
        let settings = root.0.join("settings.json");
        write_file(
            &settings,
            br#"{"progressRules":null,"permissionMode":"readOnly"}"#,
        );
        let manager = PluginManager::new(plugins.clone());
        manager.ensure_builtin_plugins().unwrap();

        let progress = manager
            .list()
            .unwrap()
            .into_iter()
            .find(|plugin| plugin.id == BUILTIN_PROGRESS_RULES_PLUGIN_ID)
            .unwrap();
        assert!(progress.enabled);
        assert!(progress.error.is_none());
        let saved: Value =
            serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap();
        assert!(saved.get("progressRules").is_none());
        assert_eq!(saved["permissionMode"], "readOnly");
        let data: Value = serde_json::from_str(
            &std::fs::read_to_string(
                plugins
                    .join(".data")
                    .join(format!("{BUILTIN_PROGRESS_RULES_PLUGIN_ID}.json")),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(data, serde_json::json!({}));
    }
}
