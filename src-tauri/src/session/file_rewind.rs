pub(crate) mod batch;

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::{write_file_atomic, write_file_atomic_private};
use crate::error::{AppError, AppResult};
use crate::llm::{AgentMessage, AssistantContentPart};
use crate::session::manager::SessionManager;
use crate::session::schema::{SessionHeader, SessionPayload};
use crate::workspace::format_display_path;

const MAX_FILE_BYTES: u64 = 256 * 1024;
const MAX_RECORD_BYTES: u64 = MAX_FILE_BYTES * 13;
const MAX_OPERATIONS: usize = 32;
const MAX_SESSION_RECORDS: usize = 512;
const PATH_LOCK_SHARDS: usize = 64;

/// 全局回滚写锁与按路径分段互斥锁：单文件修改仅持有读锁 + 对应路径分片锁，
/// 不同路径的并发 `edit`/`write` 可真正并行；整轮回滚则持有全局写锁以保证一致性。
static FILE_REWIND_GLOBAL_LOCK: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());
static PATH_MUTATION_LOCKS: std::sync::LazyLock<[tokio::sync::Mutex<()>; PATH_LOCK_SHARDS]> =
    std::sync::LazyLock::new(|| std::array::from_fn(|_| tokio::sync::Mutex::new(())));

pub(crate) struct FileMutationGuard<'a> {
    _path_guard: tokio::sync::MutexGuard<'a, ()>,
    _global_guard: tokio::sync::RwLockReadGuard<'a, ()>,
}

fn normalized_lock_key(path: &Path) -> String {
    let mut prefix = path;
    let mut tail: Vec<Component<'_>> = Vec::new();
    while !prefix.exists() {
        let mut comps = prefix.components();
        let Some(last) = comps.next_back() else {
            break;
        };
        if !matches!(
            last,
            Component::Normal(_) | Component::CurDir | Component::ParentDir
        ) {
            break;
        }
        tail.push(last);
        match prefix.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => prefix = parent,
            _ => break,
        }
    }
    let mut resolved = fs::canonicalize(prefix).unwrap_or_else(|_| prefix.to_path_buf());
    // 对不存在的后缀部分做 `.` 与 `..` 词法归一化，防止同文件并发写落入不同锁分片。
    let mut normalized_tail: Vec<std::ffi::OsString> = Vec::new();
    for part in tail.into_iter().rev() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                if normalized_tail.pop().is_none() {
                    resolved.pop();
                }
            }
            Component::Normal(name) => normalized_tail.push(name.to_os_string()),
            _ => {}
        }
    }
    for name in normalized_tail {
        resolved.push(name);
    }
    let text = resolved.to_string_lossy();
    #[cfg(windows)]
    {
        text.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        text.into_owned()
    }
}

pub(crate) async fn lock_file_mutation(path: &Path) -> FileMutationGuard<'static> {
    use std::hash::{Hash, Hasher};
    let global_guard = FILE_REWIND_GLOBAL_LOCK.read().await;
    let key = normalized_lock_key(path);
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    key.hash(&mut hasher);
    let shard = (hasher.finish() as usize) % PATH_LOCK_SHARDS;
    let path_guard = PATH_MUTATION_LOCKS[shard].lock().await;
    FileMutationGuard {
        _path_guard: path_guard,
        _global_guard: global_guard,
    }
}

pub(crate) async fn lock_global_rewind() -> tokio::sync::RwLockWriteGuard<'static, ()> {
    FILE_REWIND_GLOBAL_LOCK.write().await
}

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

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Snapshot {
    stamp: FileStamp,
    text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    after_text: Option<String>,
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

fn open_regular_candidate(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options.open(path)
}

fn snapshot(path: &Path) -> AppResult<Option<Snapshot>> {
    let file = match open_regular_candidate(path) {
        Ok(file) => file,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    snapshot_open(file).map(Some)
}

fn snapshot_open(file: File) -> AppResult<Snapshot> {
    let meta = file.metadata()?;
    if !meta.is_file() || is_link(&meta) || meta.len() > MAX_FILE_BYTES {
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
    Ok(Snapshot {
        stamp: FileStamp {
            hash,
            identity,
            modified,
        },
        text,
    })
}

#[cfg(target_os = "linux")]
fn opened_path(file: &File) -> std::io::Result<PathBuf> {
    use std::os::fd::AsRawFd;
    fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))
}

#[cfg(target_os = "macos")]
fn opened_path(file: &File) -> std::io::Result<PathBuf> {
    use std::ffi::OsStr;
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;

    let mut path = [0u8; libc::MAXPATHLEN as usize];
    if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPATH, path.as_mut_ptr()) } == -1 {
        return Err(std::io::Error::last_os_error());
    }
    let length = path
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(path.len());
    Ok(PathBuf::from(OsStr::from_bytes(&path[..length])))
}

#[cfg(windows)]
fn opened_path(file: &File) -> std::io::Result<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFinalPathNameByHandleW, FILE_NAME_NORMALIZED, VOLUME_NAME_DOS,
    };

    let mut path = vec![0; 32_768];
    let length = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle() as _,
            path.as_mut_ptr(),
            path.len() as u32,
            FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
        )
    } as usize;
    if length == 0 {
        return Err(std::io::Error::last_os_error());
    }
    if length >= path.len() {
        return Err(std::io::Error::other("Opened path is too long"));
    }
    Ok(PathBuf::from(OsString::from_wide(&path[..length])))
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn opened_path(_file: &File) -> std::io::Result<PathBuf> {
    Err(std::io::ErrorKind::Unsupported.into())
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
            after_text: Some(actual.text),
        };
        let data = serde_json::to_vec(&record).ok()?;
        if write_file_atomic_private(&self.directory.join(&key), &data).is_err() {
            return None;
        }
        Some((key, record.relative))
    }
}

fn checked_record_dir(base: &Path, session_id: &str) -> AppResult<PathBuf> {
    let directory = record_directory(base, session_id);
    let metadata = fs::symlink_metadata(&directory).map_err(|_| unsupported())?;
    if !metadata.is_dir() || is_link(&metadata) {
        return Err(unsupported());
    }
    Ok(directory)
}

fn load_record(directory: &Path, key: &str, session_id: &str, call_id: &str) -> AppResult<Record> {
    if uuid::Uuid::parse_str(key)
        .map(|id| id.to_string())
        .as_deref()
        != Ok(key)
    {
        return Err(unsupported());
    }
    let path = directory.join(key);
    let metadata = fs::symlink_metadata(&path).map_err(|_| unsupported())?;
    if !metadata.is_file() || is_link(&metadata) || metadata.len() > MAX_RECORD_BYTES {
        return Err(unsupported());
    }
    let mut data = Vec::new();
    let file = open_regular_candidate(&path).map_err(|_| unsupported())?;
    let opened_metadata = file.metadata()?;
    if !opened_metadata.is_file() || is_link(&opened_metadata) {
        return Err(unsupported());
    }
    file.take(MAX_RECORD_BYTES + 1).read_to_end(&mut data)?;
    if data.len() as u64 > MAX_RECORD_BYTES {
        return Err(unsupported());
    }
    let record: Record = serde_json::from_slice(&data)?;
    if record.session_id != session_id || record.call_id != call_id {
        return Err(unsupported());
    }
    Ok(record)
}

pub(crate) struct ReceiptRecord {
    pub path: String,
    pub before: Option<String>,
    pub after: String,
    before_stamp: Option<FileStamp>,
    after_stamp: FileStamp,
}

impl ReceiptRecord {
    pub(crate) fn follows(&self, previous: &Self) -> bool {
        self.path == previous.path && self.before_stamp.as_ref() == Some(&previous.after_stamp)
    }

    pub(crate) fn observe(&self, root: &Path) -> AppResult<ReceiptObservation> {
        let target = checked_path(root, Path::new(&self.path))?;
        let file = match open_regular_candidate(&target) {
            Ok(file) => file,
            Err(err) if err.kind() == ErrorKind::NotFound => {
                return Ok(ReceiptObservation::Removed)
            }
            Err(err) => return Err(err.into()),
        };
        if opened_path(&file)? != target {
            return Err(unsupported());
        }
        let actual = snapshot_open(file)?;
        if actual.stamp.hash == self.after_stamp.hash {
            return Ok(ReceiptObservation::Unchanged);
        }
        Ok(ReceiptObservation::Changed(actual.text))
    }
}

pub(crate) enum ReceiptObservation {
    Unchanged,
    Changed(String),
    Removed,
}

pub(crate) struct ReceiptReader {
    pub root: PathBuf,
    directory: PathBuf,
    session_id: String,
}

impl ReceiptReader {
    pub(crate) fn new(header: &SessionHeader, base: &Path) -> AppResult<Self> {
        header.ensure_workspace_available()?;
        let cwd = Path::new(&header.cwd);
        if !cwd.is_absolute() {
            return Err(unsupported());
        }
        Ok(Self {
            root: cwd.canonicalize()?,
            directory: checked_record_dir(base, &header.id)?,
            session_id: header.id.clone(),
        })
    }

    pub(crate) fn load(&self, key: &str, call_id: &str, path: &str) -> Option<ReceiptRecord> {
        let record = load_record(&self.directory, key, &self.session_id, call_id).ok()?;
        let after = record.after_text?;
        if record.root != format_display_path(&self.root)
            || record.relative != path
            || !Path::new(path)
                .components()
                .all(|component| matches!(component, Component::Normal(_)))
            || !matches_text(&after, &record.after)
            || record
                .before
                .as_ref()
                .is_some_and(|before| !matches_text(&before.text, &before.stamp))
        {
            return None;
        }
        let (before, before_stamp) = record.before.map_or((None, None), |before| {
            (Some(before.text), Some(before.stamp))
        });
        Some(ReceiptRecord {
            path: record.relative,
            before,
            after,
            before_stamp,
            after_stamp: record.after,
        })
    }
}

fn matches_text(content: &str, stamp: &FileStamp) -> bool {
    content.len() as u64 <= MAX_FILE_BYTES
        && !content.contains('\0')
        && stamp.hash == <[u8; 32]>::from(Sha256::digest(content.as_bytes()))
}

// 预览和影响分析不计为写入。旧 edit/write 沿用单条详情，重构的每个文件单独核对。
pub(crate) fn edit_details<'a>(
    tool: &str,
    details: &'a serde_json::Value,
) -> Option<&'a [serde_json::Value]> {
    if details
        .get("fileUnchanged")
        .and_then(serde_json::Value::as_bool)
        == Some(true)
    {
        return Some(&[]);
    }
    if tool == "code_refactor" {
        let files = details.get("files")?.as_array()?;
        return (1..=batch::MAX_FILES)
            .contains(&files.len())
            .then_some(files);
    }
    Some(std::slice::from_ref(details))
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
        .position(|entry| entry.id == user_entry && entry.payload.is_turn_boundary())
        .ok_or_else(|| AppError::InvalidArg("Turn is not on the active branch".into()))?;
    let cwd = Path::new(&session.header.cwd);
    let root = cwd.canonicalize()?;
    let root_name = format_display_path(&root);
    let directory = checked_record_dir(directory, &session.header.id)?;
    let mut files = BTreeMap::<String, Record>::new();
    let mut keys = Vec::new();
    let mut awaiting_results = std::collections::HashSet::new();
    for entry in path
        .into_iter()
        .skip(start + 1)
        .take_while(|entry| !entry.payload.is_turn_boundary())
    {
        if let SessionPayload::Message {
            message: AgentMessage::Assistant { content, .. },
        } = &entry.payload
        {
            awaiting_results.extend(content.iter().filter_map(|part| match part {
                AssistantContentPart::ToolCall { id, name, .. }
                    if matches!(name.as_str(), "write" | "edit" | "code_refactor") =>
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
        if !matches!(tool_name.as_str(), "write" | "edit" | "code_refactor") {
            continue;
        }
        awaiting_results.remove(tool_call_id.as_str());
        if *is_error {
            continue;
        }
        let details = details
            .as_ref()
            .and_then(|d| edit_details(tool_name, d))
            .ok_or_else(unsupported)?;
        for detail in details {
            let key = detail
                .get("fileRewindId")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(unsupported)?;
            if keys.len() == MAX_OPERATIONS {
                return Err(unsupported());
            }
            let mut record = load_record(&directory, key, &session.header.id, tool_call_id)?;
            if record.root != root_name
                || (tool_name == "code_refactor" && detail["recordedPath"] != record.relative)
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
                        content: vec![crate::llm::UserContentPart::Text {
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
                json!({"file_path": "中文.txt", "old_string": "原文", "new_string": "第一次"}),
                true,
            )
            .await;
            self.call(
                EditTool,
                json!({"file_path": "中文.txt", "old_string": "第一次", "new_string": "第二次"}),
                true,
            )
            .await;
            self.call(
                WriteTool,
                json!({"file_path": "新文件.txt", "content": "新增"}),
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

    #[test]
    fn refactor_restores_written_bytes_if_checkpoint_cannot_be_saved() {
        use batch::{commit, Change};
        let f = Fixture::new();
        let root = f.cwd.canonicalize().unwrap();
        let original = "\u{feff}old();\r\n";
        let changes = ["a.ts", "b.ts"].map(|name| {
            fs::write(root.join(name), original).unwrap();
            Change::new(&root, name.into(), original, "newCall();\r\n".into(), 1).unwrap()
        });
        // 用普通文件阻挡检查点目录的创建，触发首个文件落盘后的真实失败。
        fs::write(&f.records, "not a directory").unwrap();
        let ctx = ToolContext {
            cwd: root.clone(),
            file_rewind: Some(FileRewindRecorder {
                directory: record_directory(&f.records, &f.session.header.id),
                session_id: f.session.header.id.clone(),
                call_id: "batch".into(),
            }),
            ..Default::default()
        };
        let err = commit(&ctx, &root, &changes, &CancellationToken::new()).unwrap_err();
        assert!(err.to_string().contains("无法保存 a.ts"), "{err}");
        for change in &changes {
            assert_eq!(
                fs::read(root.join(&change.path)).unwrap(),
                original.as_bytes()
            );
        }
    }

    #[tokio::test]
    async fn identical_write_preserves_previous_rewind_receipt() {
        let mut f = Fixture::new();
        let path = f.cwd.join("a.txt");
        fs::write(&path, "before").unwrap();
        let args = json!({"file_path":"a.txt", "content":"after"});
        f.call(WriteTool, args.clone(), true).await;
        let details = f.call(WriteTool, args, true).await;
        assert_eq!(details["fileUnchanged"], true);
        assert!(details.get("fileRewindId").is_none());
        let view = preview(&f.session, &f.records, &f.turn).unwrap();
        assert_eq!(
            apply(&f.session, &f.records, &f.turn, &view.token).unwrap(),
            1
        );
        assert_eq!(fs::read_to_string(path).unwrap(), "before");
    }

    #[tokio::test]
    async fn canonical_edit_records_one_receipt_and_rewinds_exact_bytes() {
        let mut f = Fixture::new();
        let path = f.cwd.join("中文.txt");
        let before = "\u{feff}首行\r\n内容\n末行";
        fs::write(&path, before).unwrap();
        let details = f
            .call(
                EditTool,
                json!({"file_path":"中文.txt", "old_string":"行", "new_string":"段", "replace_all":true}),
                true,
            )
            .await;
        assert!(details["fileRewindId"].is_string());
        assert!(details.get("before").is_none());
        assert!(details.get("after").is_none());
        let after = "\u{feff}首段\r\n内容\n末段";
        assert_eq!(fs::read(&path).unwrap(), after.as_bytes());
        let view = preview(&f.session, &f.records, &f.turn).unwrap();
        assert_eq!(
            apply(&f.session, &f.records, &f.turn, &view.token).unwrap(),
            1
        );
        assert_eq!(fs::read_to_string(path).unwrap(), before);
    }

    #[tokio::test]
    async fn edit_lf_input_in_crlf_file_rewinds_exact_bytes() {
        let mut f = Fixture::new();
        let path = f.cwd.join("中文.txt");
        let before = "\u{feff}首行\r\n内容\r\n末行\n尾行";
        fs::write(&path, before).unwrap();
        f.call(
            EditTool,
            json!({"file_path":"中文.txt", "old_string":"首行\n内容", "new_string":"首段\n新内容\n新增"}),
            true,
        )
        .await;
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "\u{feff}首段\r\n新内容\r\n新增\r\n末行\n尾行"
        );
        let view = preview(&f.session, &f.records, &f.turn).unwrap();
        assert_eq!(
            apply(&f.session, &f.records, &f.turn, &view.token).unwrap(),
            1
        );
        assert_eq!(fs::read(path).unwrap(), before.as_bytes());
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
            .call(
                WriteTool,
                json!({"file_path": "a", "content": "same"}),
                true,
            )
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
            .call(
                WriteTool,
                json!({"file_path": "a", "content": "same"}),
                true,
            )
            .await;
        fixture
            .call(
                WriteTool,
                json!({"file_path": "b", "content": "unrecorded"}),
                false,
            )
            .await;
        assert!(preview(&fixture.session, &fixture.records, &fixture.turn).is_err());
    }

    #[test]
    fn normalized_lock_key_collapses_dot_and_dotdot_in_missing_tail() {
        let fixture = Fixture::new();
        let plain = fixture.cwd.join("missing/target.txt");
        let with_cur = fixture.cwd.join("missing/./target.txt");
        let with_parent = fixture.cwd.join("missing/sub/../target.txt");
        assert_eq!(normalized_lock_key(&plain), normalized_lock_key(&with_cur));
        assert_eq!(
            normalized_lock_key(&plain),
            normalized_lock_key(&with_parent)
        );
    }
}
