//! 插件清单（`plugin.json`）的解析与校验。
//!
//! 清单一律使用 camelCase 字段，且只接受 `apiVersion: 1`。这里做的是“结构与命名空间”
//! 校验：ID 必须是小写 ASCII 安全名称，贡献点数量/文本长度有上限，panel action 必须
//! 指向本插件声明的 command。真正的文件字节数上限与摘要绑定在 `store` 模块完成。

use serde::Deserialize;

use super::config::{self, ConfigField};
use super::{
    PluginAgent, PluginCommand, PluginField, PluginPanel, PluginPanelAction, PluginPanelPlacement,
    PluginPrompt, PluginRuntime, PluginTool, PluginToolScope,
};

/// 当前支持的清单版本。
pub(crate) const API_VERSION: u32 = 1;

const MAX_ID_LEN: usize = 64;
const MAX_TOOL_NAME_LEN: usize = 64;
const BUILTIN_PROGRESS_RULES_PLUGIN_ID: &str = "pragent.progress-rules";
const BUILTIN_INSTRUCTIONS_PLUGIN_ID: &str = "pragent.instructions";
const RETIRED_TIMELINE_PLUGIN_ID: &str = "pragent.timeline";
const MAX_NAME_CHARS: usize = 120;
const MAX_VERSION_CHARS: usize = 64;
const MAX_DESCRIPTION_CHARS: usize = 4096;
const MAX_COMMANDS: usize = 64;
const MAX_PROMPTS: usize = 64;
const MAX_PROMPT_TEXT_BYTES: usize = 64 * 1024;
const MAX_PANELS: usize = 32;
const MAX_PANEL_TEXT_BYTES: usize = 64 * 1024;
const MAX_PANEL_FIELDS: usize = 32;
const MAX_PANEL_ACTIONS: usize = 32;
const MAX_TOOLS: usize = 64;
const MAX_TOOL_DESCRIPTION_CHARS: usize = 4096;
const MAX_TOOL_PARAMETERS_BYTES: usize = 64 * 1024;
const MAX_AGENT_PROMPT_BYTES: usize = 64 * 1024;

// 权限直接使用协议方法名。未声明的 v1 插件保留旧行为，显式空数组不授予任何受控调用。
const SERVICE_PERMISSIONS: &[&str] = &[
    "session/info",
    "session/messages",
    "session/entries",
    "session/plugin-log",
    "session/plugin-append",
    "session/enqueue",
    "sessions/loaded",
    "llm/complete",
    "ui/publish",
    "settings/get",
    "settings/set",
    "workspace/read-text",
    "instructions/get-overview",
    "instructions/save-global-file",
    "instructions/delete-global-file",
    "event/notify",
];
const PANEL_PERMISSIONS: &[&str] = &[
    "session.sendPrompt",
    "shell.setMainView",
    "shell.openSettings",
    "shell.toast",
];

/// 未声明权限的旧插件不自动获得新增的全局指令读写权限；这些权限必须显式声明。
pub(crate) fn allows(permissions: Option<&[String]>, method: &str) -> bool {
    match permissions {
        Some(list) => list.iter().any(|permission| permission == method),
        None => !method.starts_with("instructions/"),
    }
}

/// 通过校验的清单，已经转换成对外序列化的扁平结构。
#[derive(Debug, Clone)]
pub(crate) struct ValidatedManifest {
    pub api_version: u32,
    pub id: String,
    pub name: String,
    pub version: String,
    pub min_host_version: Option<String>,
    pub min_sdk_version: Option<String>,
    pub permissions: Option<Vec<String>>,
    pub configuration: Vec<ConfigField>,
    pub description: Option<String>,
    pub commands: Vec<PluginCommand>,
    pub prompts: Vec<PluginPrompt>,
    pub panels: Vec<PluginPanel>,
    pub runtime: PluginRuntime,
    pub tools: Vec<PluginTool>,
    pub agent: PluginAgent,
}

impl ValidatedManifest {
    pub(crate) fn requires_ui_file(&self) -> bool {
        self.panels.iter().any(|panel| panel.ui.is_some())
    }

    /// 旧版未声明权限时，也只拥有当前运行时和面板实际可用的接口。
    pub(super) fn effective_permissions(&self) -> Vec<&'static str> {
        let mut methods = Vec::new();
        if self.runtime == PluginRuntime::Service {
            methods.extend_from_slice(SERVICE_PERMISSIONS);
        }
        if self.requires_ui_file() {
            methods.extend_from_slice(PANEL_PERMISSIONS);
        }
        methods.retain(|method| allows(self.permissions.as_deref(), method));
        methods
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawManifest {
    #[serde(default)]
    api_version: Option<u32>,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    version: Option<String>,
    #[serde(default, deserialize_with = "present")]
    min_host_version: Option<String>,
    #[serde(default, deserialize_with = "present")]
    min_sdk_version: Option<String>,
    #[serde(default, deserialize_with = "present")]
    permissions: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present")]
    configuration: Option<Vec<ConfigField>>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    commands: Option<Vec<RawCommand>>,
    #[serde(default)]
    prompts: Option<Vec<RawPrompt>>,
    #[serde(default)]
    panels: Option<Vec<RawPanel>>,
    #[serde(default)]
    runtime: Option<String>,
    #[serde(default)]
    tools: Option<Vec<RawTool>>,
    #[serde(default)]
    agent: Option<RawAgent>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCommand {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    title: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPrompt {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    text: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPanel {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    fields: Option<Vec<RawField>>,
    #[serde(default)]
    actions: Option<Vec<RawAction>>,
    #[serde(default)]
    ui: Option<String>,
    #[serde(default)]
    placement: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawTool {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    parameters: Option<serde_json::Value>,
    #[serde(default)]
    mutating: bool,
    #[serde(default)]
    scope: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawAgent {
    #[serde(default)]
    system_prompt: Option<String>,
    #[serde(default)]
    worker_system_prompt: Option<String>,
    #[serde(default)]
    before_turn: bool,
    #[serde(default)]
    request_context: bool,
    #[serde(default)]
    after_step: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawField {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    label: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawAction {
    #[serde(default)]
    command: Option<String>,
    #[serde(default)]
    label: Option<String>,
}

// 仅省略字段才表示兼容模式，显式 null 不能被反序列化为未声明权限。
pub(super) fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

pub(super) fn version_parts(value: &str, field: &str) -> Result<[u32; 3], String> {
    let invalid = || format!("{field} 必须为 X.Y.Z，每段为 1–9 位数字且不含前导零");
    let mut parts = value.split('.');
    let mut version = [0; 3];
    for number in &mut version {
        let part = parts.next().ok_or_else(invalid)?;
        if part.len() > 9
            || (part.len() > 1 && part.starts_with('0'))
            || !part.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(invalid());
        }
        *number = part.parse().map_err(|_| invalid())?;
    }
    if parts.next().is_some() {
        return Err(invalid());
    }
    Ok(version)
}

fn validate_permissions(
    permissions: &[String],
    runtime: PluginRuntime,
    has_ui: bool,
) -> Result<(), String> {
    let mut seen = std::collections::HashSet::new();
    for name in permissions {
        if !seen.insert(name) {
            return Err(format!("permissions 重复声明了 `{name}`"));
        }
        if SERVICE_PERMISSIONS.contains(&name.as_str()) {
            if runtime != PluginRuntime::Service {
                return Err(format!("权限 `{name}` 要求 runtime 为 service"));
            }
        } else if PANEL_PERMISSIONS.contains(&name.as_str()) {
            if !has_ui {
                return Err(format!("权限 `{name}` 要求声明 ui.html 面板"));
            }
        } else {
            return Err(format!("permissions 包含未知权限 `{name}`"));
        }
    }
    Ok(())
}

/// 解析并校验 `plugin.json` 的 UTF-8 字节。
///
/// 未知顶层字段会被忽略，便于同一 `apiVersion` 下向前兼容；已知字段则严格校验。
pub(crate) fn parse_manifest(bytes: &[u8]) -> Result<ValidatedManifest, String> {
    let text =
        std::str::from_utf8(bytes).map_err(|error| format!("plugin.json is not UTF-8: {error}"))?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let raw: RawManifest = serde_json::from_str(text)
        .map_err(|error| format!("plugin.json is not valid JSON: {error}"))?;

    let api_version = raw
        .api_version
        .ok_or_else(|| "plugin.json is missing `apiVersion`".to_string())?;
    if api_version != API_VERSION {
        return Err(format!(
            "unsupported plugin apiVersion {api_version}; expected {API_VERSION}"
        ));
    }

    let id = required_text(raw.id, "id", MAX_ID_LEN)?;
    validate_plugin_id(&id)?;
    let name = required_text(raw.name, "name", MAX_NAME_CHARS)?;
    let version = required_text(raw.version, "version", MAX_VERSION_CHARS)?;
    if let Some(minimum) = &raw.min_host_version {
        let host = env!("CARGO_PKG_VERSION");
        if version_parts(minimum, "minHostVersion")? > version_parts(host, "PRAgent 版本")? {
            return Err(format!(
                "插件要求 PRAgent {minimum} 或更高版本，当前版本为 {host}"
            ));
        }
    }
    // SDK 随 bundle 一起构建，只有开发工具能比对其版本，宿主仅校验格式。
    if let Some(minimum) = &raw.min_sdk_version {
        version_parts(minimum, "minSdkVersion")?;
    }

    let description = match raw.description {
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                None
            } else {
                if trimmed.chars().count() > MAX_DESCRIPTION_CHARS {
                    return Err(format!(
                        "plugin description exceeds {MAX_DESCRIPTION_CHARS} characters"
                    ));
                }
                reject_controls(trimmed, "description", true)?;
                Some(trimmed.to_string())
            }
        }
        None => None,
    };

    let runtime = match raw.runtime.as_deref().map(str::trim) {
        None | Some("") | Some("command") => PluginRuntime::Command,
        Some("service") => PluginRuntime::Service,
        Some(other) => {
            return Err(format!(
                "unsupported plugin runtime `{other}`; expected `command` or `service`"
            ))
        }
    };

    let raw_commands = raw.commands.unwrap_or_default();
    if raw_commands.len() > MAX_COMMANDS {
        return Err(format!("plugin declares more than {MAX_COMMANDS} commands"));
    }
    let mut commands = Vec::with_capacity(raw_commands.len());
    let mut command_ids = std::collections::HashSet::new();
    for command in raw_commands {
        let command_id = required_text(command.id, "commands[].id", MAX_ID_LEN)?;
        validate_contribution_id("command", &command_id)?;
        if !command_ids.insert(command_id.clone()) {
            return Err(format!("duplicate command id `{command_id}`"));
        }
        let title = required_text(command.title, "commands[].title", MAX_NAME_CHARS)?;
        commands.push(PluginCommand {
            id: command_id,
            title,
        });
    }

    let raw_prompts = raw.prompts.unwrap_or_default();
    if raw_prompts.len() > MAX_PROMPTS {
        return Err(format!("plugin declares more than {MAX_PROMPTS} prompts"));
    }
    let mut prompts = Vec::with_capacity(raw_prompts.len());
    let mut prompt_ids = std::collections::HashSet::new();
    for prompt in raw_prompts {
        let prompt_id = required_text(prompt.id, "prompts[].id", MAX_ID_LEN)?;
        validate_contribution_id("prompt", &prompt_id)?;
        if !prompt_ids.insert(prompt_id.clone()) {
            return Err(format!("duplicate prompt id `{prompt_id}`"));
        }
        let title = required_text(prompt.title, "prompts[].title", MAX_NAME_CHARS)?;
        let text = required_body(prompt.text, "prompts[].text", MAX_PROMPT_TEXT_BYTES)?;
        prompts.push(PluginPrompt {
            id: prompt_id,
            title,
            text,
        });
    }

    let raw_panels = raw.panels.unwrap_or_default();
    if raw_panels.len() > MAX_PANELS {
        return Err(format!("plugin declares more than {MAX_PANELS} panels"));
    }
    let mut panels = Vec::with_capacity(raw_panels.len());
    let mut panel_ids = std::collections::HashSet::new();
    for panel in raw_panels {
        let panel_id = required_text(panel.id, "panels[].id", MAX_ID_LEN)?;
        validate_contribution_id("panel", &panel_id)?;
        if !panel_ids.insert(panel_id.clone()) {
            return Err(format!("duplicate panel id `{panel_id}`"));
        }
        let title = required_text(panel.title, "panels[].title", MAX_NAME_CHARS)?;
        let text = match panel.text {
            Some(value) => {
                let trimmed = value.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    if trimmed.len() > MAX_PANEL_TEXT_BYTES {
                        return Err(format!(
                            "panel `{panel_id}` text exceeds {MAX_PANEL_TEXT_BYTES} bytes"
                        ));
                    }
                    reject_controls(trimmed, "panels[].text", true)?;
                    Some(trimmed.to_string())
                }
            }
            None => None,
        };

        let raw_fields = panel.fields.unwrap_or_default();
        if raw_fields.len() > MAX_PANEL_FIELDS {
            return Err(format!(
                "panel `{panel_id}` declares more than {MAX_PANEL_FIELDS} fields"
            ));
        }
        let mut fields = Vec::with_capacity(raw_fields.len());
        let mut field_ids = std::collections::HashSet::new();
        for field in raw_fields {
            let field_id = required_text(field.id, "panels[].fields[].id", MAX_ID_LEN)?;
            validate_contribution_id("panel field", &field_id)?;
            if !field_ids.insert(field_id.clone()) {
                return Err(format!(
                    "panel `{panel_id}` has duplicate field id `{field_id}`"
                ));
            }
            let label = required_text(field.label, "panels[].fields[].label", MAX_NAME_CHARS)?;
            fields.push(PluginField {
                id: field_id,
                label,
            });
        }

        let raw_actions = panel.actions.unwrap_or_default();
        if raw_actions.len() > MAX_PANEL_ACTIONS {
            return Err(format!(
                "panel `{panel_id}` declares more than {MAX_PANEL_ACTIONS} actions"
            ));
        }
        let mut actions = Vec::with_capacity(raw_actions.len());
        for action in raw_actions {
            let command_id =
                required_text(action.command, "panels[].actions[].command", MAX_ID_LEN)?;
            validate_contribution_id("panel action command", &command_id)?;
            if !command_ids.contains(&command_id) {
                return Err(format!(
                    "panel `{panel_id}` action references undeclared command `{command_id}`"
                ));
            }
            let label = required_text(action.label, "panels[].actions[].label", MAX_NAME_CHARS)?;
            actions.push(PluginPanelAction {
                command: command_id,
                label,
            });
        }

        let ui = match panel.ui {
            Some(value) => {
                let trimmed = value.trim();
                if trimmed.is_empty() {
                    None
                } else if trimmed != "ui.html" {
                    return Err(format!(
                        "panel `{panel_id}` ui must be `ui.html` (got `{trimmed}`)"
                    ));
                } else {
                    Some(trimmed.to_string())
                }
            }
            None => None,
        };
        let placement = match panel.placement.as_deref().map(str::trim) {
            None | Some("") | Some("workbench") => PluginPanelPlacement::Workbench,
            Some("tool-tab") => PluginPanelPlacement::ToolTab,
            Some("chat-dock") => PluginPanelPlacement::ChatDock,
            Some("settings") => PluginPanelPlacement::Settings,
            Some(other) => {
                return Err(format!(
                    "panel `{panel_id}` has unsupported placement `{other}`"
                ))
            }
        };

        if placement == PluginPanelPlacement::ToolTab && ui.is_none() {
            return Err(format!(
                "panel `{panel_id}` tool-tab placement requires `ui: \"ui.html\"`"
            ));
        }

        panels.push(PluginPanel {
            id: panel_id,
            title,
            text,
            fields,
            actions,
            ui,
            placement,
        });
    }

    let raw_tools = raw.tools.unwrap_or_default();
    if raw_tools.len() > MAX_TOOLS {
        return Err(format!("plugin declares more than {MAX_TOOLS} tools"));
    }
    let mut tools = Vec::with_capacity(raw_tools.len());
    let mut tool_names = std::collections::HashSet::new();
    for tool in raw_tools {
        let tool_name = required_text(tool.name, "tools[].name", MAX_TOOL_NAME_LEN)?;
        validate_tool_name(&tool_name)?;
        if is_reserved_tool_name(&tool_name) {
            return Err(format!("tool name `{tool_name}` is reserved by the host"));
        }
        if !tool_names.insert(tool_name.clone()) {
            return Err(format!("duplicate tool name `{tool_name}`"));
        }
        let title = match tool.title {
            Some(value) => Some(required_text(Some(value), "tools[].title", MAX_NAME_CHARS)?),
            None => None,
        };
        let description = required_text(
            tool.description,
            "tools[].description",
            MAX_TOOL_DESCRIPTION_CHARS,
        )?;
        let parameters = tool.parameters.ok_or_else(|| {
            format!("plugin.json is missing `tools[].parameters` for `{tool_name}`")
        })?;
        if !parameters.is_object() {
            return Err(format!(
                "tool `{tool_name}` parameters must be a JSON object"
            ));
        }
        let parameters_bytes = parameters.to_string().len();
        if parameters_bytes > MAX_TOOL_PARAMETERS_BYTES {
            return Err(format!(
                "tool `{tool_name}` parameters exceed {MAX_TOOL_PARAMETERS_BYTES} bytes"
            ));
        }
        let scope = match tool.scope.as_deref().map(str::trim) {
            None | Some("") | Some("root") => PluginToolScope::Root,
            Some("subagent") => PluginToolScope::Subagent,
            Some("all") => PluginToolScope::All,
            Some(other) => {
                return Err(format!(
                    "tool `{tool_name}` has unsupported scope `{other}`"
                ))
            }
        };
        tools.push(PluginTool {
            name: tool_name,
            title,
            description,
            parameters,
            mutating: tool.mutating,
            scope,
        });
    }

    let (
        agent_system_prompt,
        agent_worker_system_prompt,
        agent_before_turn,
        agent_request_context,
        agent_after_step,
    ) = match raw.agent {
        Some(agent) => (
            optional_body(
                agent.system_prompt,
                "agent.systemPrompt",
                MAX_AGENT_PROMPT_BYTES,
            )?,
            optional_body(
                agent.worker_system_prompt,
                "agent.workerSystemPrompt",
                MAX_AGENT_PROMPT_BYTES,
            )?,
            agent.before_turn,
            agent.request_context,
            agent.after_step,
        ),
        None => (None, None, false, false, false),
    };
    let agent = PluginAgent {
        system_prompt: agent_system_prompt,
        worker_system_prompt: agent_worker_system_prompt,
        before_turn: agent_before_turn,
        request_context: agent_request_context,
        after_step: agent_after_step,
    };
    if runtime == PluginRuntime::Command
        && (!tools.is_empty()
            || agent.before_turn
            || agent.request_context
            || agent.after_step
            || agent.system_prompt.is_some()
            || agent.worker_system_prompt.is_some())
    {
        return Err("tools and agent hooks require `runtime: \"service\"`".to_string());
    }

    if let Some(permissions) = &raw.permissions {
        validate_permissions(permissions, runtime, panels.iter().any(|p| p.ui.is_some()))?;
    }
    if let Some(fields) = &raw.configuration {
        config::validate(fields)?;
        if runtime == PluginRuntime::Service && !allows(raw.permissions.as_deref(), "settings/get")
        {
            return Err("声明 configuration 的服务需要 settings/get 权限".into());
        }
    }

    Ok(ValidatedManifest {
        api_version,
        id,
        name,
        version,
        min_host_version: raw.min_host_version,
        min_sdk_version: raw.min_sdk_version,
        permissions: raw.permissions,
        configuration: raw.configuration.unwrap_or_default(),
        description,
        commands,
        prompts,
        panels,
        runtime,
        tools,
        agent,
    })
}

fn required_text(value: Option<String>, field: &str, max: usize) -> Result<String, String> {
    let value = value.ok_or_else(|| format!("plugin.json is missing `{field}`"))?;
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(format!("plugin.json field `{field}` must not be empty"));
    }
    if trimmed.chars().count() > max {
        return Err(format!(
            "plugin.json field `{field}` exceeds {max} characters"
        ));
    }
    reject_controls(trimmed, field, false)?;
    Ok(trimmed.to_string())
}

/// prompt 正文保留原始换行与缩进，只限制空值、字节数与控制字符。
fn required_body(value: Option<String>, field: &str, max_bytes: usize) -> Result<String, String> {
    let value = value.ok_or_else(|| format!("plugin.json is missing `{field}`"))?;
    if value.trim().is_empty() {
        return Err(format!("plugin.json field `{field}` must not be empty"));
    }
    if value.len() > max_bytes {
        return Err(format!(
            "plugin.json field `{field}` exceeds {max_bytes} bytes"
        ));
    }
    reject_controls(&value, field, true)?;
    Ok(value)
}

fn optional_body(
    value: Option<String>,
    field: &str,
    max_bytes: usize,
) -> Result<Option<String>, String> {
    match value {
        Some(text) if text.trim().is_empty() => Ok(None),
        Some(text) => {
            if text.len() > max_bytes {
                return Err(format!(
                    "plugin.json field `{field}` exceeds {max_bytes} bytes"
                ));
            }
            reject_controls(&text, field, true)?;
            Ok(Some(text))
        }
        None => Ok(None),
    }
}

fn validate_tool_name(name: &str) -> Result<(), String> {
    let first = name.chars().next().unwrap_or('\0');
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return Err(format!(
            "tool name `{name}` must start with a lowercase ASCII letter or digit"
        ));
    }
    if let Some(bad) = name
        .chars()
        .find(|ch| !(ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, '_' | '-')))
    {
        return Err(format!(
            "tool name `{name}` contains unsupported character `{bad}`"
        ));
    }
    Ok(())
}

fn is_reserved_tool_name(name: &str) -> bool {
    matches!(
        name,
        "read"
            | "write"
            | "edit"
            | "bash"
            | "grep"
            | "code_navigate"
            | "code_structure"
            | "code_refactor"
            | "code_advisor"
            | "code_graph"
            | "code_debug"
            | "team_coordination"
            | "find"
            | "ls"
            | "web_search"
            | "web_fetch"
            | "record_verification"
            | "context_search"
            | "ask_user"
            | "exit_plan_mode"
            | "get_goal"
            | "create_goal"
            | "update_goal"
            | "subagent"
            | "subagent_fork"
            | "list_subagent_models"
            | "list_agents"
            | "send_message"
            | "wait_agent"
            | "interrupt_agent"
            | "team_task_create"
            | "team_task_list"
            | "team_task_get"
            | "team_task_update"
    )
}

fn reject_controls(value: &str, field: &str, allow_newlines: bool) -> Result<(), String> {
    let invalid = value.chars().any(|ch| {
        if allow_newlines && matches!(ch, '\n' | '\r' | '\t') {
            return false;
        }
        ch.is_control()
    });
    if invalid {
        return Err(format!(
            "plugin.json field `{field}` contains control characters"
        ));
    }
    Ok(())
}

/// 插件 ID 同时用作安装目录名，因此必须是小写 ASCII、无路径分隔符/冒号、无首尾点，
/// 并且避开 Windows 保留设备名与宿主内部文件名。
pub(crate) fn validate_plugin_id(id: &str) -> Result<(), String> {
    if id.is_empty() {
        return Err("plugin id must not be empty".to_string());
    }
    if id.len() > MAX_ID_LEN {
        return Err(format!("plugin id exceeds {MAX_ID_LEN} bytes"));
    }
    let first = id.chars().next().unwrap_or('\0');
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return Err(format!(
            "plugin id `{id}` must start with a lowercase ASCII letter or digit"
        ));
    }
    if id.starts_with('.') || id.ends_with('.') || id.contains("..") {
        return Err(format!(
            "plugin id `{id}` may not start/end with or repeat dots"
        ));
    }
    if let Some(bad) = id.chars().find(|ch| {
        !(ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, '.' | '-' | '_'))
    }) {
        return Err(format!(
            "plugin id `{id}` contains unsupported character `{bad}`"
        ));
    }
    if id.eq_ignore_ascii_case("state.json") {
        return Err("plugin id `state.json` is reserved by the host".to_string());
    }
    if is_windows_reserved(id) {
        return Err(format!("plugin id `{id}` is a reserved Windows name"));
    }
    Ok(())
}

pub(crate) fn validate_installable_plugin_id(id: &str) -> Result<(), String> {
    validate_plugin_id(id)?;
    if id == BUILTIN_PROGRESS_RULES_PLUGIN_ID
        || id == BUILTIN_INSTRUCTIONS_PLUGIN_ID
        || id == RETIRED_TIMELINE_PLUGIN_ID
    {
        return Err(format!("plugin id `{id}` is reserved by the host"));
    }
    Ok(())
}

/// command / prompt / panel / field ID 共用的安全命名空间规则。
pub(crate) fn validate_contribution_id(kind: &str, id: &str) -> Result<(), String> {
    if id.is_empty() {
        return Err(format!("{kind} id must not be empty"));
    }
    if id.len() > MAX_ID_LEN {
        return Err(format!("{kind} id exceeds {MAX_ID_LEN} bytes"));
    }
    let first = id.chars().next().unwrap_or('\0');
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return Err(format!(
            "{kind} id `{id}` must start with a lowercase ASCII letter or digit"
        ));
    }
    if id.starts_with('.') || id.ends_with('.') || id.contains("..") {
        return Err(format!(
            "{kind} id `{id}` may not start/end with or repeat dots"
        ));
    }
    if let Some(bad) = id.chars().find(|ch| {
        !(ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, '.' | '-' | '_'))
    }) {
        return Err(format!(
            "{kind} id `{id}` contains unsupported character `{bad}`"
        ));
    }
    Ok(())
}

fn is_windows_reserved(id: &str) -> bool {
    let base = id.split('.').next().unwrap_or(id).to_ascii_lowercase();
    matches!(
        base.as_str(),
        "con"
            | "prn"
            | "aux"
            | "nul"
            | "com1"
            | "com2"
            | "com3"
            | "com4"
            | "com5"
            | "com6"
            | "com7"
            | "com8"
            | "com9"
            | "lpt1"
            | "lpt2"
            | "lpt3"
            | "lpt4"
            | "lpt5"
            | "lpt6"
            | "lpt7"
            | "lpt8"
            | "lpt9"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(json: &str) -> Result<ValidatedManifest, String> {
        parse_manifest(json.as_bytes())
    }

    #[test]
    fn accepts_minimal_manifest_and_dot_plugin_ids() {
        let parsed = manifest(
            r#"{
                "apiVersion": 1,
                "id": "acme.tools",
                "name": "Acme Tools",
                "version": "1.2.3"
            }"#,
        )
        .expect("valid manifest");
        assert_eq!(parsed.id, "acme.tools");
        assert!(parsed.commands.is_empty());
    }

    #[test]
    fn validates_configuration_and_preserves_field_types() {
        use serde_json::json;
        let fields = json!([
            {"key":"name","title":"名称","type":"string","minLength":1,"maxLength":4,"default":"会话"},
            {"key":"rate","title":"比例","type":"number","min":0.1,"max":1.5,"default":0.5},
            {"key":"showAll","title":"显示全部","type":"boolean","default":false,"renamedFrom":"all"},
            {"key":"mode","title":"模式","type":"enum","options":["详细","简洁"],"default":"详细"}
        ]);
        let mut value = json!({"apiVersion":1,"id":"demo","name":"示例","version":"1","configuration":fields,"permissions":[]});
        let parse = |v: &serde_json::Value| manifest(&v.to_string());
        let info = parse(&value).unwrap().into_info();
        assert_eq!(serde_json::to_value(info).unwrap()["configuration"], fields);
        value["runtime"] = "service".into();
        assert!(parse(&value).unwrap_err().contains("settings/get"));
        value["permissions"] = json!(["settings/get"]);
        assert!(parse(&value).is_ok());
        for invalid in [
            json!(null),
            json!([]),
            json!([fields[0], fields[0]]),
            json!([{"key":"showAll","title":"选项","type":"boolean","default":false,"max":1}]),
            json!([{"key":"mode","title":"模式","type":"enum","options":["a","a"],"default":"a"}]),
            json!([{"key":"rate","title":"比例","type":"number","min":2,"default":1}]),
            json!([{"key":"note","title":"说明","type":"string","maxLength":1,"default":"过长"}]),
            json!([{"key":"note","title":"说明","type":"string","renamedFrom":"note","default":""}]),
        ] {
            value["configuration"] = invalid;
            assert!(parse(&value).is_err(), "{}", value["configuration"]);
        }
    }

    #[test]
    fn permission_names_match_sdk_schema() {
        let schema: serde_json::Value = serde_json::from_str(include_str!(
            "../../../packages/extension-sdk/plugin.schema.json"
        ))
        .unwrap();
        let mut names: Vec<String> =
            serde_json::from_value(schema["definitions"]["permission"]["enum"].clone()).unwrap();
        let mut supported = [SERVICE_PERMISSIONS, PANEL_PERMISSIONS].concat();
        names.sort();
        supported.sort();
        assert_eq!(names, supported);
    }

    #[test]
    fn distinguishes_legacy_empty_and_explicit_permissions() {
        let mut value = serde_json::json!({
            "apiVersion": 1, "id": "demo", "name": "示例", "version": "1", "runtime": "service"
        });
        let parse = |v: &serde_json::Value| manifest(&v.to_string());
        let legacy = parse(&value).unwrap();
        assert!(allows(legacy.permissions.as_deref(), "settings/set"));
        assert!(!allows(
            legacy.permissions.as_deref(),
            "instructions/get-overview"
        ));
        assert!(!allows(None, "instructions/save-global-file"));
        assert!(allows(
            Some(&["instructions/save-global-file".to_string()]),
            "instructions/save-global-file"
        ));
        value["permissions"] = serde_json::json!([]);
        let empty = parse(&value).unwrap().into_info();
        assert!(!allows(empty.permissions.as_deref(), "settings/get"));
        assert_eq!(
            serde_json::to_value(empty).unwrap()["permissions"],
            serde_json::json!([])
        );
        for invalid in [
            "null",
            "{}",
            r#"["unknown"]"#,
            r#"["settings/get","settings/get"]"#,
            r#"["shell.toast"]"#,
        ] {
            value["permissions"] = serde_json::from_str(invalid).unwrap();
            assert!(parse(&value).is_err(), "{invalid}");
        }
        value["runtime"] = "command".into();
        value["permissions"] = serde_json::json!(["settings/get"]);
        assert!(parse(&value).is_err());
        value["permissions"] = serde_json::json!(["shell.toast"]);
        value["panels"] = serde_json::json!([{"id":"main", "title":"面板", "ui":"ui.html"}]);
        assert!(parse(&value).is_ok());
    }

    #[test]
    fn checks_minimum_host_version_but_sdk_is_bundled() {
        let mut value = serde_json::json!({
            "apiVersion": 1, "id": "demo", "name": "示例", "version": "自定义",
            "minHostVersion": env!("CARGO_PKG_VERSION"), "minSdkVersion": "999.0.0"
        });
        let info = manifest(&value.to_string()).unwrap().into_info();
        assert_eq!(
            info.min_host_version.as_deref(),
            Some(env!("CARGO_PKG_VERSION"))
        );
        assert_eq!(info.min_sdk_version.as_deref(), Some("999.0.0"));
        assert!(version_parts("1.10.0", "host").unwrap() > version_parts("1.9.9", "host").unwrap());
        value["minHostVersion"] = "999.0.0".into();
        let error = manifest(&value.to_string()).unwrap_err();
        assert!(error.contains("999.0.0") && error.contains(env!("CARGO_PKG_VERSION")));
        value["minHostVersion"] = serde_json::Value::Null;
        assert!(manifest(&value.to_string()).is_err());
        value["minHostVersion"] = "0.0.0".into();
        for invalid in [
            "1.0",
            "1.02.3",
            "1.0.0-beta",
            "+1.0.0",
            "1.0.0.0",
            "1000000000.0.0",
        ] {
            value["minSdkVersion"] = invalid.into();
            assert!(manifest(&value.to_string()).is_err(), "{invalid}");
        }
    }

    #[test]
    fn accepts_commands_prompts_and_panels() {
        let parsed = manifest(
            r#"{
                "apiVersion": 1,
                "id": "acme.tools",
                "name": "Acme Tools",
                "version": "1.2.3",
                "description": "demo",
                "commands": [{"id": "run", "title": "Run"}],
                "prompts": [{"id": "review", "title": "Review", "text": "Please review $ARGUMENTS"}],
                "panels": [{
                    "id": "main",
                    "title": "Acme",
                    "text": "hello",
                    "fields": [{"id": "target", "label": "Target"}],
                    "actions": [{"command": "run", "label": "Run it"}]
                }]
            }"#,
        )
        .expect("valid manifest");
        assert_eq!(parsed.commands.len(), 1);
        assert_eq!(parsed.prompts.len(), 1);
        assert_eq!(parsed.panels[0].actions[0].command, "run");
    }

    #[test]
    fn rejects_wrong_api_version() {
        assert!(manifest(r#"{"apiVersion":2,"id":"a","name":"A","version":"1"}"#).is_err());
    }

    #[test]
    fn rejects_unsafe_plugin_ids() {
        for id in [
            "",
            "UPPER",
            "../evil",
            "a/b",
            "a\\b",
            "a:b",
            ".hidden",
            "a..b",
            "con",
            "state.json",
        ] {
            let json = format!(r#"{{"apiVersion":1,"id":"{id}","name":"A","version":"1"}}"#);
            assert!(manifest(&json).is_err(), "id `{id}` should be rejected");
        }
    }

    #[test]
    fn rejects_reserved_builtin_id_for_new_plugins() {
        assert!(validate_installable_plugin_id(BUILTIN_PROGRESS_RULES_PLUGIN_ID).is_err());
        assert!(validate_installable_plugin_id(BUILTIN_INSTRUCTIONS_PLUGIN_ID).is_err());
        assert!(validate_installable_plugin_id(RETIRED_TIMELINE_PLUGIN_ID).is_err());
        assert!(validate_plugin_id(BUILTIN_PROGRESS_RULES_PLUGIN_ID).is_ok());
        assert!(validate_plugin_id(BUILTIN_INSTRUCTIONS_PLUGIN_ID).is_ok());
    }

    #[test]
    fn command_and_prompt_namespaces_are_separate_but_each_is_unique() {
        let json = r#"{
            "apiVersion":1,"id":"a","name":"A","version":"1",
            "commands":[{"id":"same","title":"One"}],
            "prompts":[{"id":"same","title":"Two","text":"text"}]
        }"#;
        assert!(manifest(json).is_ok());

        let duplicate = r#"{
            "apiVersion":1,"id":"a","name":"A","version":"1",
            "commands":[{"id":"same","title":"One"},{"id":"same","title":"Two"}]
        }"#;
        assert!(manifest(duplicate).is_err());
    }

    #[test]
    fn rejects_action_without_declared_command() {
        let json = r#"{
            "apiVersion":1,"id":"a","name":"A","version":"1",
            "panels":[{"id":"p","title":"P","actions":[{"command":"missing","label":"Go"}]}]
        }"#;
        assert!(manifest(json).is_err());
    }

    #[test]
    fn keeps_multiline_prompt_bodies() {
        let json = serde_json::json!({
            "apiVersion": 1,
            "id": "a",
            "name": "A",
            "version": "1",
            "prompts": [{
                "id": "p",
                "title": "P",
                "text": "line one\nline two\n\tindented"
            }]
        })
        .to_string();
        let parsed = manifest(&json).expect("multiline prompt");
        assert_eq!(parsed.prompts[0].text, "line one\nline two\n\tindented");
    }

    #[test]
    fn rejects_oversized_prompt_text() {
        let json = format!(
            r#"{{"apiVersion":1,"id":"a","name":"A","version":"1","prompts":[{{"id":"p","title":"P","text":"{}"}}]}}"#,
            "x".repeat(MAX_PROMPT_TEXT_BYTES + 1)
        );
        assert!(manifest(&json).is_err());
    }
}
