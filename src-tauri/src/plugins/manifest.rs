//! 插件清单（`plugin.json`）的解析与校验。
//!
//! 清单一律使用 camelCase 字段，且只接受 `apiVersion: 1`。这里做的是“结构与命名空间”
//! 校验：ID 必须是小写 ASCII 安全名称，贡献点数量/文本长度有上限，panel action 必须
//! 指向本插件声明的 command。真正的文件字节数上限与摘要绑定在 `store` 模块完成。

use serde::Deserialize;

use super::{PluginCommand, PluginField, PluginPanel, PluginPanelAction, PluginPrompt};

/// 当前支持的清单版本。
pub(crate) const API_VERSION: u32 = 1;

const MAX_ID_LEN: usize = 64;
const BUILTIN_TIMELINE_PLUGIN_ID: &str = "pragent.timeline";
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

/// 通过校验的清单，已经转换成对外序列化的扁平结构。
#[derive(Debug, Clone)]
pub(crate) struct ValidatedManifest {
    pub api_version: u32,
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: Option<String>,
    pub commands: Vec<PluginCommand>,
    pub prompts: Vec<PluginPrompt>,
    pub panels: Vec<PluginPanel>,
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
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    commands: Option<Vec<RawCommand>>,
    #[serde(default)]
    prompts: Option<Vec<RawPrompt>>,
    #[serde(default)]
    panels: Option<Vec<RawPanel>>,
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

        panels.push(PluginPanel {
            id: panel_id,
            title,
            text,
            fields,
            actions,
        });
    }

    Ok(ValidatedManifest {
        api_version,
        id,
        name,
        version,
        description,
        commands,
        prompts,
        panels,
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
    if id == BUILTIN_TIMELINE_PLUGIN_ID {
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
        assert!(validate_installable_plugin_id(BUILTIN_TIMELINE_PLUGIN_ID).is_err());
        assert!(validate_plugin_id(BUILTIN_TIMELINE_PLUGIN_ID).is_ok());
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
