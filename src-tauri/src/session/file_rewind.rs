use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{ErrorKind, Read};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::{write_file_atomic, write_file_atomic_private};
use crate::error::{AppError, AppResult};
use crate::llm::{AgentMessage, AssistantContentPart, UserContentPart};
use crate::session::manager::SessionManager;
use crate::session::schema::SessionPayload;
use crate::workspace::format_display_path;

const MAX_FILE_BYTES: u64 = 256 * 1024;
const MAX_RECORD_BYTES: u64 = MAX_FILE_BYTES * 7;
const MAX_OPERATIONS: usize = 32;
const MAX_SESSION_RECORDS: usize = 256;

pub(crate) static FILE_MUTATION_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(crate) fn record_directory(base: &Path, session_id: &str) -> PathBuf {
    base.join(format!("{:x}", Sha256::digest(session_id.as_bytes())))
}

pub(crate) fn remove_session_records(base: &Path, session_id: &str) -> std::io::Result<()> {
    let directory = record_directory(base, session_id);
    match fs::symlink_metadata(&directory) {
        Ok(meta) if meta.is_dir() && !is_link(&meta) => {}
        Ok(_) => return Err(std::io::Error::other("Invalid rewind record directory")),
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    }
    for entry in fs::read_dir(&directory)? {
        let entry = entry?;
        if entry
            .file_name()
            .to_str()
            .is_some_and(|key| uuid::Uuid::parse_str(key).is_ok())
            && entry.file_type()?.is_file()
        {
            fs::remove_file(entry.path())?;
        }
    }
    fs::remove_dir(directory)
}

#[derive(Debug, Clone)]
pub struct FileRewindRecorder {
    pub(crate) directory: PathBuf,
    pub(crate) session_id: String,
    pub(crate) call_id: String,
}

pub(crate) struct PendingFileChange {
    relative: String,
    before: Option<Snapshot>,
}

#[derive(Debug, Serialize, Deserialize)]
struct Snapshot {
    stamp: FileStamp,
    text: String,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
struct FileStamp {
    hash: [u8; 32],
    identity: (u64, u64),
    modified: std::time::SystemTime,
}

#[derive(Serialize, Deserialize)]
struct Record {
    session_id: String,
    call_id: String,
    root: String,
    relative: String,
    before: Option<Snapshot>,
    after: FileStamp,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindFile {
    path: String,
    action: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindPreview {
    files: Vec<RewindFile>,
    token: String,
}

struct RewindOperation {
    relative: String,
    before: Option<Snapshot>,
    current: Snapshot,
}

fn unsupported() -> AppError {
    AppError::InvalidArg("This turn has an unrecorded or unsupported file edit".into())
}

fn conflict(path: &str) -> AppError {
    AppError::InvalidArg(format!(
        "File changed or is no longer safe to restore: {path}"
    ))
}

fn checked_path(root: &Path, relative: &Path) -> AppResult<PathBuf> {
    let mut target = root.to_path_buf();
    let mut components = relative.components().peekable();
    if components.peek().is_none() {
        return Err(unsupported());
    }
    while let Some(component) = components.next() {
        let Component::Normal(name) = component else {
            return Err(unsupported());
        };
        let name_text = name.to_str().ok_or_else(unsupported)?;
        if name_text.eq_ignore_ascii_case(".git")
            || cfg!(windows) && (name_text.contains(':') || name_text.ends_with([' ', '.']))
        {
            return Err(unsupported());
        }
        target.push(name);
        match fs::symlink_metadata(&target) {
            Ok(meta) => {
                let is_leaf = components.peek().is_none();
                if is_link(&meta) || (is_leaf && !meta.is_file()) || (!is_leaf && !meta.is_dir()) {
                    return Err(unsupported());
                }
            }
            Err(err) if err.kind() == ErrorKind::NotFound && components.peek().is_none() => {}
            Err(err) => return Err(err.into()),
        }
    }
    Ok(target)
}

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        meta.is_symlink()
    }
}

#[cfg(unix)]
fn identity(_file: &File, meta: &fs::Metadata) -> std::io::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    if meta.nlink() != 1 {
        return Err(std::io::Error::other("Non-exclusive file link"));
    }
    Ok((meta.dev(), meta.ino()))
}

#[cfg(windows)]
fn identity(file: &File, _meta: &fs::Metadata) -> std::io::Result<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, info.as_mut_ptr()) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let info = unsafe { info.assume_init() };
    if info.nNumberOfLinks != 1 {
        return Err(std::io::Error::other("Non-exclusive file link"));
    }
    Ok((
        u64::from(info.dwVolumeSerialNumber),
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    ))
}

fn snapshot(path: &Path) -> AppResult<Option<Snapshot>> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
        return Err(unsupported());
    }
    let identity = identity(&file, &meta)?;
    let modified = meta.modified()?;
    let mut text = String::new();
    file.take(MAX_FILE_BYTES + 1).read_to_string(&mut text)?;
    if text.len() as u64 != meta.len() || text.contains('\0') {
        return Err(unsupported());
    }
    let hash = Sha256::digest(text.as_bytes()).into();
    Ok(Some(Snapshot {
        stamp: FileStamp {
            hash,
            identity,
            modified,
        },
        text,
    }))
}

impl FileRewindRecorder {
    pub(crate) fn capture(
        cwd: &Path,
        path: &Path,
        expected_before: Option<&str>,
        after: &str,
    ) -> Option<PendingFileChange> {
        if expected_before == Some(after) || after.len() as u64 > MAX_FILE_BYTES {
            return None;
        }
        let root = cwd.canonicalize().ok()?;
        let resolved = crate::workspace::ensure_write_path_within_workspace(cwd, path).ok()?;
        let relative = resolved.strip_prefix(&root).ok()?;
        let original_parent = path.parent()?.canonicalize().ok()?;
        if original_parent.join(path.file_name()?) != resolved
            || fs::symlink_metadata(path).is_ok_and(|meta| is_link(&meta))
        {
            return None;
        }
        let target = checked_path(&root, relative).ok()?;
        let before = snapshot(&target).ok()?;
        if before.as_ref().map(|state| state.text.as_str()) != expected_before {
            return None;
        }
        Some(PendingFileChange {
            relative: relative.to_str()?.to_owned(),
            before,
        })
    }

    pub(crate) fn finish(
        &self,
        cwd: &Path,
        pending: PendingFileChange,
        expected_after: &str,
    ) -> Option<(String, String)> {
        if let Ok(existing) = fs::read_dir(&self.directory) {
            if existing.take(MAX_SESSION_RECORDS).count() == MAX_SESSION_RECORDS {
                return None;
            }
        }
        let root = cwd.canonicalize().ok()?;
        let path = checked_path(&root, Path::new(&pending.relative)).ok()?;
        let actual_path = path.canonicalize().ok()?;
        let relative = actual_path.strip_prefix(&root).ok()?;
        if checked_path(&root, relative).ok()? != actual_path {
            return None;
        }
        let actual = snapshot(&actual_path).ok()??;
        if expected_after != actual.text {
            return None;
        }
        let key = uuid::Uuid::new_v4().to_string();
        let record = Record {
            session_id: self.session_id.clone(),
            call_id: self.call_id.clone(),
            root: format_display_path(&root),
            relative: relative.to_str()?.to_owned(),
            before: pending.before,
            after: actual.stamp,
        };
        let data = serde_json::to_vec(&record).ok()?;
        if write_file_atomic_private(&self.directory.join(&key), &data).is_err() {
            return None;
        }
        Some((key, record.relative))
    }
}

fn is_turn_boundary(payload: &SessionPayload) -> bool {
    let SessionPayload::Message {
        message: AgentMessage::User { content, .. },
    } = payload
    else {
        return false;
    };
    let text = content
        .iter()
        .filter_map(|part| match part {
            UserContentPart::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n");
    let text = text.trim();
    !(text.starts_with("<goal_continue ") && text.ends_with("</goal_continue>"))
}

fn prepare(
    session: &SessionManager,
    directory: &Path,
    user_entry: &str,
) -> AppResult<(PathBuf, RewindPreview, Vec<RewindOperation>)> {
    if !session.persist {
        return Err(unsupported());
    }
    session.header.ensure_workspace_available()?;
    let path = session.active_path_entries();
    let start = path
        .iter()
        .position(|entry| entry.id == user_entry && is_turn_boundary(&entry.payload))
        .ok_or_else(|| AppError::InvalidArg("Turn is not on the active branch".into()))?;
    let cwd = Path::new(&session.header.cwd);
    let root = cwd.canonicalize()?;
    let root_name = format_display_path(&root);
    let directory = record_directory(directory, &session.header.id);
    let record_meta = fs::symlink_metadata(&directory).map_err(|_| unsupported())?;
    if !record_meta.is_dir() || is_link(&record_meta) {
        return Err(unsupported());
    }
    let mut files = BTreeMap::<String, Record>::new();
    let mut keys = Vec::new();
    let mut awaiting_results = std::collections::HashSet::new();
    for entry in path
        .into_iter()
        .skip(start + 1)
        .take_while(|entry| !is_turn_boundary(&entry.payload))
    {
        if let SessionPayload::Message {
            message: AgentMessage::Assistant { content, .. },
        } = &entry.payload
        {
            awaiting_results.extend(content.iter().filter_map(|part| match part {
                AssistantContentPart::ToolCall { id, name, .. }
                    if matches!(name.as_str(), "write" | "edit") =>
                {
                    Some(id.as_str())
                }
                _ => None,
            }));
        }
        let SessionPayload::Message {
            message:
                AgentMessage::ToolResult {
                    tool_call_id,
                    tool_name,
                    is_error,
                    details,
                    ..
                },
        } = &entry.payload
        else {
            continue;
        };
        if !matches!(tool_name.as_str(), "write" | "edit") {
            continue;
        }
        awaiting_results.remove(tool_call_id.as_str());
        if *is_error {
            continue;
        }
        let detail = details.as_ref().ok_or_else(unsupported)?;
        if detail
            .get("fileUnchanged")
            .and_then(serde_json::Value::as_bool)
            == Some(true)
        {
            continue;
        }
        let key = detail
            .get("fileRewindId")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(unsupported)?;
        if keys.len() == MAX_OPERATIONS
            || uuid::Uuid::parse_str(key)
                .map(|id| id.to_string())
                .as_deref()
                != Ok(key)
        {
            return Err(unsupported());
        }
        let record_path = directory.join(key);
        let meta = fs::symlink_metadata(&record_path).map_err(|_| unsupported())?;
        if !meta.is_file() || is_link(&meta) || meta.len() > MAX_RECORD_BYTES {
            return Err(unsupported());
        }
        let mut data = Vec::new();
        File::open(record_path)
            .map_err(|_| unsupported())?
            .take(MAX_RECORD_BYTES + 1)
            .read_to_end(&mut data)?;
        if data.len() as u64 > MAX_RECORD_BYTES {
            return Err(unsupported());
        }
        let mut record: Record = serde_json::from_slice(&data)?;
        if record.session_id != session.header.id
            || record.call_id != *tool_call_id
            || record.root != root_name
        {
            return Err(unsupported());
        }
        if let Some(previous) = files.remove(&record.relative) {
            if record.before.as_ref().map(|state| &state.stamp) != Some(&previous.after) {
                return Err(conflict(&record.relative));
            }
            record.before = previous.before;
        }
        keys.push(key.to_owned());
        files.insert(record.relative.clone(), record);
    }
    if files.is_empty() || !awaiting_results.is_empty() {
        return Err(unsupported());
    }
    let mut entries = Vec::with_capacity(files.len());
    let mut operations = Vec::with_capacity(files.len());
    for (relative, record) in files {
        let target = checked_path(&root, Path::new(&relative)).map_err(|_| conflict(&relative))?;
        if target.canonicalize().ok().as_deref() != Some(target.as_path()) {
            return Err(conflict(&relative));
        }
        let current = snapshot(&target)
            .map_err(|_| conflict(&relative))?
            .ok_or_else(|| conflict(&relative))?;
        if current.stamp != record.after {
            return Err(conflict(&relative));
        }
        entries.push(RewindFile {
            path: relative.clone(),
            action: if record.before.is_some() {
                "restore"
            } else {
                "delete"
            },
        });
        operations.push(RewindOperation {
            relative,
            before: record.before,
            current,
        });
    }
    let token_data = serde_json::to_vec(&(
        &session.header.id,
        &session.active_leaf_id,
        user_entry,
        keys,
    ))?;
    let token = format!("{:x}", Sha256::digest(token_data));
    Ok((
        root,
        RewindPreview {
            files: entries,
            token,
        },
        operations,
    ))
}

pub(crate) fn preview(
    session: &SessionManager,
    directory: &Path,
    user_entry: &str,
) -> AppResult<RewindPreview> {
    prepare(session, directory, user_entry).map(|(_, preview, _)| preview)
}

pub(crate) fn apply(
    session: &SessionManager,
    directory: &Path,
    user_entry: &str,
    token: &str,
) -> AppResult<usize> {
    let (root, preview, operations) = prepare(session, directory, user_entry)?;
    if token != preview.token {
        return Err(AppError::InvalidArg(
            "Turn changed after preview; review again".into(),
        ));
    }
    let mut applied = Vec::new();
    for op in &operations {
        let result = (|| -> AppResult<Option<FileStamp>> {
            let path =
                checked_path(&root, Path::new(&op.relative)).map_err(|_| conflict(&op.relative))?;
            if snapshot(&path)?.as_ref().map(|state| &state.stamp) != Some(&op.current.stamp) {
                return Err(conflict(&op.relative));
            }
            if let Some(before) = &op.before {
                write_file_atomic(&path, before.text.as_bytes())?;
                Ok(snapshot(&path)
                    .ok()
                    .flatten()
                    .filter(|actual| actual.text == before.text)
                    .map(|actual| actual.stamp))
            } else {
                fs::remove_file(&path)?;
                Ok(None)
            }
        })();
        match result {
            Ok(stamp) => applied.push((op, stamp)),
            Err(err) => {
                let mut failures = Vec::new();
                for (prior, stamp) in applied.into_iter().rev() {
                    let restored = (|| -> AppResult<()> {
                        let path = checked_path(&root, Path::new(&prior.relative))?;
                        let observed = snapshot(&path)?;
                        if prior.before.is_some() != stamp.is_some()
                            || observed.as_ref().map(|state| &state.stamp) != stamp.as_ref()
                        {
                            return Err(conflict(&prior.relative));
                        }
                        write_file_atomic(&path, prior.current.text.as_bytes())
                    })();
                    if restored.is_err() {
                        failures.push(prior.relative.as_str());
                    }
                }
                return if failures.is_empty() {
                    Err(err)
                } else {
                    Err(AppError::Tool(format!(
                        "{err}; could not compensate: {}",
                        failures.join(", ")
                    )))
                };
            }
        }
    }
    Ok(operations.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::settings::ThinkingLevel;
    use crate::tools::{edit::EditTool, write::WriteTool, AgentTool, ToolContext};
    use serde_json::{json, Value};
    use tokio_util::sync::CancellationToken;

    struct Fixture {
        root: PathBuf,
        cwd: PathBuf,
        records: PathBuf,
        session: SessionManager,
        turn: String,
    }

    impl Fixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("pragent-rewind-{}", uuid::Uuid::new_v4()));
            let cwd = root.join("workspace");
            fs::create_dir_all(&cwd).unwrap();
            let records = root.join("checkpoints");
            let mut session = SessionManager::create_with_options(
                &cwd,
                Some(&root.join("sessions")),
                true,
                "",
                "",
                ThinkingLevel::Off,
                None,
            )
            .unwrap();
            let turn = session
                .append_payload(SessionPayload::Message {
                    message: AgentMessage::User {
                        content: vec![UserContentPart::Text {
                            text: "修改文件".into(),
                        }],
                        timestamp: 1,
                    },
                })
                .unwrap()
                .id;
            Self {
                root,
                cwd,
                records,
                session,
                turn,
            }
        }

        async fn call(&mut self, tool: impl AgentTool, args: Value, recorded: bool) -> Value {
            let call_id = uuid::Uuid::new_v4().to_string();
            let ctx = ToolContext {
                cwd: self.cwd.clone(),
                file_rewind: recorded.then(|| FileRewindRecorder {
                    directory: record_directory(&self.records, &self.session.header.id),
                    session_id: self.session.header.id.clone(),
                    call_id: call_id.clone(),
                }),
                ..Default::default()
            };
            let output = tool
                .execute(args, &ctx, CancellationToken::new())
                .await
                .unwrap();
            assert!(!output.is_error, "{:?}", output.content);
            let details = output.details.unwrap();
            self.session
                .append_payload(SessionPayload::Message {
                    message: AgentMessage::ToolResult {
                        tool_call_id: call_id,
                        tool_name: tool.definition().name,
                        content: output.content,
                        details: Some(details.clone()),
                        is_error: false,
                        timestamp: 2,
                    },
                })
                .unwrap();
            details
        }

        async fn edit_and_create(&mut self) {
            fs::write(self.cwd.join("中文.txt"), "\u{feff}第一行\r\n原文\r\n").unwrap();
            self.call(
                EditTool,
                json!({"path": "中文.txt", "oldText": "原文", "newText": "第一次"}),
                true,
            )
            .await;
            self.call(
                EditTool,
                json!({"path": "中文.txt", "oldText": "第一次", "newText": "第二次"}),
                true,
            )
            .await;
            self.call(
                WriteTool,
                json!({"path": "新文件.txt", "content": "新增"}),
                true,
            )
            .await;
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[tokio::test]
    async fn restores_exact_bytes_and_removes_only_recorded_file_after_reload() {
        let mut fixture = Fixture::new();
        let git = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .current_dir(&fixture.cwd)
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            output.stdout
        };
        git(&["init", "--quiet"]);
        fs::write(fixture.cwd.join("staged.txt"), "staged").unwrap();
        git(&["add", "--", "staged.txt"]);
        let before_index = fs::read(fixture.cwd.join(".git/index")).unwrap();
        fixture.edit_and_create().await;
        let unrelated = fixture.cwd.join("其他.txt");
        fs::write(&unrelated, "用户内容").unwrap();
        fixture.session = SessionManager::from_jsonl(
            &fixture.session.file_path,
            &fs::read_to_string(&fixture.session.file_path).unwrap(),
        )
        .unwrap();
        let view = preview(&fixture.session, &fixture.records, &fixture.turn).unwrap();
        assert_eq!(view.files.len(), 2);
        assert_eq!(
            apply(
                &fixture.session,
                &fixture.records,
                &fixture.turn,
                &view.token
            )
            .unwrap(),
            2
        );
        assert_eq!(
            fs::read_to_string(fixture.cwd.join("中文.txt")).unwrap(),
            "\u{feff}第一行\r\n原文\r\n"
        );
        assert!(!fixture.cwd.join("新文件.txt").exists());
        assert_eq!(fs::read_to_string(unrelated).unwrap(), "用户内容");
        assert_eq!(
            fs::read(fixture.cwd.join(".git/index")).unwrap(),
            before_index
        );
        assert!(preview(&fixture.session, &fixture.records, &fixture.turn).is_err());
        remove_session_records(&fixture.records, &fixture.session.header.id).unwrap();
        assert!(!record_directory(&fixture.records, &fixture.session.header.id).exists());
    }

    #[tokio::test]
    async fn rejects_entire_batch_if_externally_changed_after_preview() {
        let mut fixture = Fixture::new();
        fixture.edit_and_create().await;
        let view = preview(&fixture.session, &fixture.records, &fixture.turn).unwrap();
        let changed = fixture.cwd.join("中文.txt");
        fs::write(&changed, "用户改动").unwrap();
        assert!(apply(
            &fixture.session,
            &fixture.records,
            &fixture.turn,
            &view.token
        )
        .is_err());
        assert_eq!(fs::read_to_string(changed).unwrap(), "用户改动");
        assert_eq!(
            fs::read_to_string(fixture.cwd.join("新文件.txt")).unwrap(),
            "新增"
        );
    }

    #[tokio::test]
    async fn rejects_replaced_file_with_identical_content_and_unrecorded_edits() {
        let mut fixture = Fixture::new();
        fixture
            .call(WriteTool, json!({"path": "a", "content": "same"}), true)
            .await;
        let view = preview(&fixture.session, &fixture.records, &fixture.turn).unwrap();
        fs::rename(fixture.cwd.join("a"), fixture.cwd.join("original")).unwrap();
        fs::write(fixture.cwd.join("a"), "same").unwrap();
        assert!(apply(
            &fixture.session,
            &fixture.records,
            &fixture.turn,
            &view.token
        )
        .is_err());
        assert!(fixture.cwd.join("a").exists());

        let mut fixture = Fixture::new();
        fixture
            .call(WriteTool, json!({"path": "a", "content": "same"}), true)
            .await;
        fixture
            .call(
                WriteTool,
                json!({"path": "b", "content": "unrecorded"}),
                false,
            )
            .await;
        assert!(preview(&fixture.session, &fixture.records, &fixture.turn).is_err());
    }
}
