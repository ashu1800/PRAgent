//! 声明式配置只保存用户覆盖值，与插件自行管理的 .data/<id>.json 分开。
use std::collections::HashSet;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::Emitter;

use super::{lock, manifest::present, store, PluginHostShared};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConfigField {
    key: String,
    title: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    description: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    renamed_from: Option<String>,
    default: Value,
    #[serde(flatten)]
    kind: FieldKind,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum FieldKind {
    Boolean {},
    String {
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        min_length: Option<usize>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        max_length: Option<usize>,
    },
    Number {
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        min: Option<f64>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        max: Option<f64>,
    },
    Enum {
        options: Vec<String>,
    },
}

impl ConfigField {
    fn accepts(&self, value: &Value) -> bool {
        match &self.kind {
            FieldKind::Boolean {} => value.is_boolean(),
            FieldKind::String {
                min_length,
                max_length,
            } => value.as_str().is_some_and(|text| {
                !text.chars().any(char::is_control)
                    && (min_length.unwrap_or(0)..=max_length.unwrap_or(256))
                        .contains(&text.chars().count())
            }),
            FieldKind::Number { min, max } => value
                .as_f64()
                .is_some_and(|n| min.is_none_or(|lo| n >= lo) && max.is_none_or(|hi| n <= hi)),
            FieldKind::Enum { options } => value
                .as_str()
                .is_some_and(|s| options.iter().any(|v| v == s)),
        }
    }

    fn current(&self, saved: &Map<String, Value>) -> Value {
        saved
            .get(&self.key)
            .or_else(|| self.renamed_from.as_ref().and_then(|old| saved.get(old)))
            .filter(|value| self.accepts(value))
            .unwrap_or(&self.default)
            .clone()
    }
}

fn label(text: &str, limit: usize) -> bool {
    !text.is_empty()
        && text == text.trim()
        && text.chars().count() <= limit
        && !text.chars().any(char::is_control)
}

pub(super) fn validate(fields: &[ConfigField]) -> Result<(), String> {
    if !(1..=32).contains(&fields.len()) {
        return Err("configuration 需要 1–32 个配置项".into());
    }
    let mut keys = HashSet::new();
    for (index, field) in fields.iter().enumerate() {
        for key in std::iter::once(&field.key).chain(&field.renamed_from) {
            if !key.starts_with(|c: char| c.is_ascii_lowercase())
                || key.len() > 64
                || !key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                || matches!(key.as_str(), "constructor" | "prototype")
            {
                return Err(format!(
                    "configuration[{index}] 的 key 或 renamedFrom 不合法"
                ));
            }
            if !keys.insert(key) {
                return Err(format!("configuration[{index}] 的键 `{key}` 重复"));
            }
        }
        if !label(&field.title, 120)
            || field
                .description
                .as_ref()
                .is_some_and(|text| !label(text, 512))
        {
            return Err(format!("configuration[{index}] 的标题或说明不合法"));
        }
        match &field.kind {
            FieldKind::String {
                max_length: Some(max),
                ..
            } if *max > 256 => {
                return Err(format!("configuration[{index}].maxLength 不能超过 256"));
            }
            FieldKind::Enum { options } => {
                let mut seen = HashSet::new();
                if !(1..=32).contains(&options.len())
                    || !options.iter().all(|s| label(s, 120) && seen.insert(s))
                {
                    return Err(format!(
                        "configuration[{index}].options 需要 1–32 个不重复的非空选项"
                    ));
                }
            }
            _ => {}
        }
        // 必须存在合法默认值，因此也排除了上下限颠倒的情况。
        if !field.accepts(&field.default) {
            return Err(format!(
                "configuration[{index}].default 不满足 `{}` 的类型或范围约束",
                field.key
            ));
        }
    }
    Ok(())
}

// 与 JavaScript 的 number 一致：3 和 3.0 不表示两次不同的设置。
fn same_value(left: &Value, right: &Value) -> bool {
    left == right || (left.is_number() && left.as_f64() == right.as_f64())
}

fn read_overrides(path: &Path) -> Result<Map<String, Value>, String> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(error) => return Err(format!("无法访问插件配置：{error}")),
        Ok(_) => {}
    }
    let bytes = store::read_regular_file_capped(path, 64 * 1024, "插件配置")?;
    serde_json::from_slice(&bytes).map_err(|error| format!("无法解析插件配置：{error}"))
}

/// 桌面表单和服务 RPC 共享同一条读改写路径。返回完整快照及有效值是否发生变化。
pub(super) fn access(
    shared: &PluginHostShared,
    id: &str,
    fields: &[ConfigField],
    change: Option<&Value>,
) -> Result<(Value, bool), String> {
    if fields.is_empty() {
        return Err("插件未声明 configuration".into());
    }
    let dir = shared.root.join(".config");
    fs::create_dir_all(&dir).map_err(|error| format!("无法创建插件配置目录：{error}"))?;
    store::ensure_plain_directory(&dir, "插件配置目录")?;
    let path = dir.join(format!("{id}.json"));
    // 两个并行补丁不能相互覆盖；纯读取依赖原子替换，不占用写锁。
    let _guard = change.map(|_| lock(&shared.config_writes));
    let saved = read_overrides(&path)?;
    let mut values: Map<_, _> = fields
        .iter()
        .map(|f| (f.key.clone(), f.current(&saved)))
        .collect();
    let Some(change) = change else {
        return Ok((Value::Object(values), false));
    };
    let before = values.clone();
    match (change.get("patch"), change.get("reset")) {
        (Some(Value::Object(patch)), None) => {
            for (key, value) in patch {
                let field = fields
                    .iter()
                    .find(|f| &f.key == key)
                    .ok_or_else(|| format!("未声明配置项 `{key}`"))?;
                if !field.accepts(value) {
                    return Err(format!("配置项 `{key}` 的值不符合类型或范围约束"));
                }
                values.insert(key.clone(), value.clone());
            }
        }
        (None, Some(Value::Bool(true))) => {
            for field in fields {
                values.insert(field.key.clone(), field.default.clone());
            }
        }
        _ => return Err("配置更新必须指定 patch 对象或 reset: true".into()),
    }
    // 读旧配置时不改文件；用户保存时才迁移旧键、清理已移除或失效的覆盖值。
    let mut overrides = Map::new();
    let mut changed = false;
    for field in fields {
        let value = &values[&field.key];
        changed |= !same_value(value, &before[&field.key]);
        if !same_value(value, &field.default) {
            overrides.insert(field.key.clone(), value.clone());
        }
    }
    if overrides != saved {
        let bytes = serde_json::to_vec_pretty(&overrides).map_err(|error| error.to_string())?;
        crate::config::write_file_atomic_private(&path, &bytes)
            .map_err(|error| error.to_string())?;
    }
    if changed {
        if let Some(app) = shared.app_handle.get() {
            let _ = app.emit(
                "plugin://config-changed",
                json!({"pluginId":id,"config":values}),
            );
        }
    }
    Ok((Value::Object(values), changed))
}
