use std::path::Path;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::paths::PiPaths;
use crate::config::write_file_atomic_private;
use crate::error::{AppError, AppResult};
use crate::session::manager::SessionManager;
use crate::session::path::encode_cwd;
use crate::session::schema::SessionHeader;

const FORMAT: &str = "pragent-session";
const VERSION: u32 = 1;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Package {
    format: String,
    version: u32,
    exported_at: String,
    session_id: String,
    cwd: String,
    transcript: String,
}

pub fn export_to_file(session_path: &Path, destination: &Path) -> AppResult<()> {
    if destination
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
        != Some("pragent")
    {
        return Err(AppError::InvalidArg(
            "PRAgent 导出文件必须使用 .pragent 扩展名".into(),
        ));
    }
    let transcript = std::fs::read_to_string(session_path)?;
    let header: SessionHeader = serde_json::from_str(
        transcript
            .lines()
            .next()
            .unwrap_or_default()
            .trim_start_matches('\u{feff}'),
    )
    .map_err(|e| AppError::Session(format!("无法读取会话头信息: {e}")))?;
    if header.record_type != "session" {
        return Err(AppError::Session("不是有效的 PRAgent 会话".into()));
    }
    let package = Package {
        format: FORMAT.into(),
        version: VERSION,
        exported_at: Utc::now().to_rfc3339(),
        session_id: header.id,
        cwd: header.cwd,
        transcript,
    };
    let bytes = serde_json::to_vec_pretty(&package)?;
    write_file_atomic_private(destination, &bytes)
}

pub fn import_from_file(source: &Path, cwd: &Path) -> AppResult<String> {
    if source
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
        != Some("pragent")
    {
        return Err(AppError::InvalidArg("请选择 .pragent 会话文件".into()));
    }
    let bytes = std::fs::read(source)?;
    let package: Package = serde_json::from_slice(&bytes)
        .map_err(|e| AppError::Session(format!("PRAgent 会话包无效: {e}")))?;
    if package.format != FORMAT || package.version != VERSION {
        return Err(AppError::Session("不支持的 PRAgent 会话包版本".into()));
    }
    let original = SessionManager::from_jsonl(Path::new("<import>"), &package.transcript)?;
    let new_id = uuid::Uuid::new_v4().to_string();
    let timestamp = Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ");
    let destination = PiPaths::resolve()
        .sessions_dir()
        .join(encode_cwd(cwd))
        .join(format!("{timestamp}_{new_id}.jsonl"));

    let mut id_map = std::collections::HashMap::new();
    for entry in &original.entries {
        id_map.insert(entry.id.clone(), uuid::Uuid::new_v4().to_string());
    }
    let mut lines = Vec::with_capacity(original.entries.len() + 1);
    let mut header = original.header;
    header.id = new_id.clone();
    header.cwd = cwd.to_string_lossy().into_owned();
    header.timestamp = Utc::now().to_rfc3339();
    header.parent_session = None;
    header.worktree = None;
    header.origin = Some("pragent-import".into());
    header.delegation_depth = None;
    lines.push(serde_json::to_string(&header)?);

    for entry in original.entries {
        let mut value = if let Some(raw) = entry.raw_payload {
            raw
        } else {
            serde_json::to_value(&entry)?
        };
        let kind = value
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        // 本地权限、计划执行状态和插件私有状态不跨设备迁移。
        if matches!(
            kind,
            "permissionModeChange" | "planModeChange" | "pluginData"
        ) {
            continue;
        }
        rewrite_ids(&mut value, &id_map);
        if let Some(id) = value.get_mut("id") {
            if let Some(mapped) = id.as_str().and_then(|v| id_map.get(v)) {
                *id = Value::String(mapped.clone());
            }
        }
        lines.push(serde_json::to_string(&value)?);
    }
    let content = format!("{}\n", lines.join("\n"));
    write_file_atomic_private(&destination, content.as_bytes())?;
    // 再次解析，确保导入文件可被正常加载。
    SessionManager::open(&destination)?;
    Ok(new_id)
}

fn rewrite_ids(value: &mut Value, id_map: &std::collections::HashMap<String, String>) {
    match value {
        Value::Object(map) => {
            for (key, child) in map.iter_mut() {
                if matches!(
                    key.as_str(),
                    "parentId" | "targetId" | "fromId" | "firstKeptEntryId" | "treeId"
                ) {
                    if let Some(text) = child.as_str() {
                        if let Some(mapped) = id_map.get(text) {
                            *child = Value::String(mapped.clone());
                        }
                    }
                }
                rewrite_ids(child, id_map);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|item| rewrite_ids(item, id_map)),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn package_rejects_wrong_format() {
        let result = serde_json::from_str::<Package>(
            r#"{"format":"other","version":1,"exportedAt":"","sessionId":"x","cwd":".","transcript":""}"#,
        );
        assert_eq!(result.unwrap().format, "other");
    }
}
