use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{watch, Notify};
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::tools::{format_display_path, truncate_utf8_suffix};

pub(super) const JOB_OUTPUT_BYTES: usize = 32 * 1024;
const MAX_JOURNAL_BYTES: u64 = 256 * 1024;
const MAX_JOURNAL_ENTRIES: usize = 50;
const JOURNAL_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// Tail of a recovered job log exposed after a restart.
const MAX_RECOVERED_LOG_BYTES: usize = 32 * 1024;
static JOURNAL_WRITE: Mutex<()> = Mutex::new(());
const JOB_TTL: Duration = Duration::from_secs(3600);
const MAX_FINISHED: usize = 100;
const MAX_ACTIVE: usize = 32;
const MAX_RECEIPTS: usize = 32;
const MAX_RECEIPT_BYTES: u64 = 16 * 1024;
static RECEIPT_WRITE: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone)]
pub struct JobWakeNotice {
    pub job_id: String,
    pub command: String,
    pub cwd: String,
    pub status: JobStatus,
    pub elapsed_ms: u64,
    pub exit_code: Option<i32>,
    pub signal: Option<i32>,
    pub error: Option<String>,
    pub output_tail: String,
    pub output_truncated: bool,
    pub full_log_path: Option<String>,
}

/// Queue for auto-promoted background jobs to wake their owning agent run without polling.
#[derive(Debug, Default)]
pub struct JobWakeInbox {
    queue: Mutex<VecDeque<JobWakeNotice>>,
    notify: Option<Arc<Notify>>,
}

impl JobWakeInbox {
    pub fn new(notify: Arc<Notify>) -> Self {
        Self {
            queue: Mutex::new(VecDeque::new()),
            notify: Some(notify),
        }
    }

    pub fn push_quiet(&self, notice: JobWakeNotice) {
        let mut guard = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        guard.push_back(notice);
    }

    pub fn notify(&self) {
        if let Some(n) = &self.notify {
            n.notify_waiters();
        }
    }

    pub fn drain(&self) -> Vec<JobWakeNotice> {
        let mut guard = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        guard.drain(..).collect()
    }

    pub fn remove_job(&self, job_id: &str) {
        let mut guard = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|n| n.job_id != job_id);
    }

    pub fn is_empty(&self) -> bool {
        self.queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty()
    }
}

#[derive(Debug, Clone)]
pub struct JobContext {
    pub(super) registry: Arc<JobRegistry>,
    owner: JobOwner,
    wake_inbox: Option<Arc<JobWakeInbox>>,
    pub(super) auto_background_secs: u64,
}

#[derive(Debug, Clone)]
struct JobOwner {
    session_id: String,
    root_session_id: String,
    workspace: PathBuf,
    run_id: String,
    agent_name: Option<String>,
    receipt_directory: Option<PathBuf>,
    journal_directory: Option<PathBuf>,
}

pub(super) struct JobOutputSink {
    pub output: Arc<Mutex<JobOutput>>,
    pub full_log_path: Option<PathBuf>,
}

impl JobContext {
    pub fn new(
        registry: Arc<JobRegistry>,
        session_id: String,
        workspace: PathBuf,
        run_id: String,
        subagent: Option<(&str, &str)>,
    ) -> Self {
        Self {
            registry,
            owner: JobOwner {
                root_session_id: subagent
                    .map_or_else(|| session_id.clone(), |(root, _)| root.to_string()),
                session_id,
                workspace,
                run_id,
                agent_name: subagent.map(|(_, name)| name.to_string()),
                receipt_directory: None,
                journal_directory: None,
            },
            wake_inbox: None,
            auto_background_secs: 0,
        }
    }

    pub(crate) fn with_receipts(mut self, directory: PathBuf) -> Self {
        self.owner.receipt_directory = Some(directory.clone());
        self.owner.journal_directory = Some(directory);
        self
    }

    pub fn with_wake_inbox(mut self, inbox: Arc<JobWakeInbox>) -> Self {
        self.wake_inbox = Some(inbox);
        self
    }

    pub fn with_auto_background_secs(mut self, secs: u64) -> Self {
        self.auto_background_secs = secs;
        self
    }

    /// Starts a detached job that does not block the current turn.
    ///
    /// `notify_on_complete` asks the UI to start a fresh turn with the completion notice
    /// once the job ends, which is how the model can keep working (or simply stop) and
    /// still be called back. Set it to `false` for true fire-and-forget daemons.
    pub(super) fn launch<T>(
        &self,
        command: &str,
        cwd: &Path,
        sink: JobOutputSink,
        cancel: CancellationToken,
        notify_on_complete: bool,
        spawn: impl FnOnce() -> AppResult<T>,
    ) -> AppResult<(Arc<BackgroundJob>, T)> {
        let JobOutputSink {
            output,
            full_log_path,
        } = sink;
        self.launch_inner(
            command,
            cwd,
            Instant::now(),
            output,
            full_log_path,
            false,
            notify_on_complete,
            cancel,
            spawn,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn launch_auto_promoted<T>(
        &self,
        command: &str,
        cwd: &Path,
        started_at: Instant,
        output: Arc<Mutex<JobOutput>>,
        full_log_path: Option<PathBuf>,
        cancel: CancellationToken,
        spawn: impl FnOnce() -> AppResult<T>,
    ) -> AppResult<(Arc<BackgroundJob>, T)> {
        self.launch_inner(
            command,
            cwd,
            started_at,
            output,
            full_log_path,
            // The owning run waits for this job, so its completion is delivered in-run.
            true,
            false,
            cancel,
            spawn,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn launch_inner<T>(
        &self,
        command: &str,
        cwd: &Path,
        started_at: Instant,
        output: Arc<Mutex<JobOutput>>,
        full_log_path: Option<PathBuf>,
        wake_owner: bool,
        notify_on_complete: bool,
        cancel: CancellationToken,
        spawn: impl FnOnce() -> AppResult<T>,
    ) -> AppResult<(Arc<BackgroundJob>, T)> {
        let started_at_ms = chrono::Utc::now().timestamp_millis();
        let mut registry = self.registry.lock();
        registry.prune();
        if registry.closing || cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }
        if registry
            .jobs
            .values()
            .filter(|job| !job.is_finished())
            .count()
            >= MAX_ACTIVE
        {
            return Err(AppError::Tool(format!(
                "At most {MAX_ACTIVE} background jobs can run at once."
            )));
        }
        let child = spawn()?;
        let job_id = format!("bash-{}", uuid::Uuid::new_v4().simple());
        let job = Arc::new(BackgroundJob {
            id: job_id.clone(),
            owner: self.owner.clone(),
            command: command.to_string(),
            cwd: format_display_path(cwd),
            started_at,
            journal_directory: self.owner.journal_directory.clone(),
            cancel,
            completion: watch::channel(None).0,
            output,
            full_log_path,
            wake_owner,
            notify_on_complete: AtomicBool::new(notify_on_complete && !wake_owner),
            wake_suppressed: AtomicBool::new(false),
            notice_claimed: AtomicBool::new(false),
            notice_delivered: AtomicBool::new(false),
            wake_inbox: if wake_owner {
                self.wake_inbox.clone()
            } else {
                None
            },
        });
        registry.jobs.insert(job.id.clone(), Arc::clone(&job));
        drop(registry);
        if let Some(directory) = &self.owner.journal_directory {
            let mut truncated = false;
            let entry = JobJournalEntry {
                job_id: job_id.clone(),
                run_id: self.owner.run_id.clone(),
                command: bounded_text(command, 1024, &mut truncated),
                cwd: job.cwd.clone(),
                started_at: started_at_ms,
                log_path: job
                    .full_log_path
                    .as_ref()
                    .map(|path| path.to_string_lossy().into_owned()),
                status: None,
                exit_code: None,
                finished_at: None,
            };
            upsert_journal_entry(directory, &self.owner.root_session_id, entry);
        }
        Ok((job, child))
    }

    pub(super) fn find(&self, id: &str) -> Option<Arc<BackgroundJob>> {
        self.registry.find(id, |owner| {
            owner.session_id == self.owner.session_id && owner.workspace == self.owner.workspace
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobStatus {
    Running,
    Stopping,
    Succeeded,
    Failed,
    TimedOut,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobReceipt {
    job_id: String,
    run_id: String,
    status: JobStatus,
    elapsed_ms: u64,
    exit_code: Option<i32>,
    finished_at: i64,
}

impl JobReceipt {
    pub(crate) fn job_id(&self) -> &str {
        &self.job_id
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobJournalEntry {
    job_id: String,
    run_id: String,
    command: String,
    cwd: String,
    started_at: i64,
    #[serde(default)]
    log_path: Option<String>,
    /// `None` while the job is running; a restart without a terminal status means the
    /// outcome is unknown and the job must never be replayed automatically.
    #[serde(default)]
    status: Option<JobStatus>,
    #[serde(default)]
    exit_code: Option<i32>,
    #[serde(default)]
    finished_at: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveredJob {
    pub job_id: String,
    pub command: String,
    pub cwd: String,
    pub started_at: i64,
    pub log_tail: String,
    pub log_truncated: bool,
}

fn journal_path(directory: &Path, session_id: &str) -> PathBuf {
    directory.join(format!(
        "journal-{:x}.json",
        Sha256::digest(session_id.as_bytes())
    ))
}

fn bounded_text(text: &str, max: usize, truncated: &mut bool) -> String {
    if text.len() > max {
        *truncated = true;
        crate::tools::truncate_utf8_prefix(text, max).to_string()
    } else {
        text.to_string()
    }
}

fn load_journal(directory: &Path, session_id: &str) -> AppResult<Vec<JobJournalEntry>> {
    let path = journal_path(directory, session_id);
    let data = match std::fs::read(&path) {
        Ok(data) => data,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    if data.len() as u64 > MAX_JOURNAL_BYTES {
        return Err(AppError::InvalidArg(
            "Background job journal exceeds its limit".into(),
        ));
    }
    let mut entries: Vec<JobJournalEntry> = serde_json::from_slice(&data)?;
    entries.retain(|entry| {
        entry
            .job_id
            .strip_prefix("bash-")
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
            && uuid::Uuid::parse_str(&entry.run_id).is_ok()
            && (0..=8_640_000_000_000_000).contains(&entry.started_at)
    });
    entries.truncate(MAX_JOURNAL_ENTRIES);
    Ok(entries)
}

fn write_journal(directory: &Path, session_id: &str, entries: &[JobJournalEntry]) -> AppResult<()> {
    std::fs::create_dir_all(directory)?;
    crate::config::write_file_atomic_private(
        &journal_path(directory, session_id),
        &serde_json::to_vec(entries)?,
    )
}

fn upsert_journal_entry(directory: &Path, session_id: &str, entry: JobJournalEntry) {
    let _guard = JOURNAL_WRITE
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let mut entries = load_journal(directory, session_id).unwrap_or_default();
    let cutoff = chrono::Utc::now().timestamp_millis() - JOURNAL_TTL_MS;
    entries.retain(|prior| prior.job_id != entry.job_id && prior.started_at >= cutoff);
    entries.insert(0, entry);
    entries.truncate(MAX_JOURNAL_ENTRIES);
    if let Err(error) = write_journal(directory, session_id, &entries) {
        tracing::warn!("Could not save background job journal: {error}");
    }
}

fn mark_journal_finished(
    directory: &Path,
    session_id: &str,
    job_id: &str,
    status: JobStatus,
    exit_code: Option<i32>,
    finished_at: i64,
) {
    let _guard = JOURNAL_WRITE
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let Ok(mut entries) = load_journal(directory, session_id) else {
        return;
    };
    let Some(entry) = entries.iter_mut().find(|entry| entry.job_id == job_id) else {
        return;
    };
    entry.status = Some(status);
    entry.exit_code = exit_code;
    entry.finished_at = Some(finished_at);
    if let Err(error) = write_journal(directory, session_id, &entries) {
        tracing::warn!("Could not update background job journal: {error}");
    }
}

pub(crate) fn safe_log_path(raw: &str) -> Option<PathBuf> {
    let path = PathBuf::from(raw);
    let metadata = std::fs::symlink_metadata(&path).ok()?;
    if metadata.file_type().is_symlink() {
        return None;
    }
    let root = crate::tools::bash::bash_logs_dir().canonicalize().ok()?;
    let path = path.canonicalize().ok()?;
    path.starts_with(root).then_some(path)
}

fn decode_tail(bytes: &[u8], bom: Option<&[u8]>, truncated: bool) -> String {
    if let Some(bom) = bom {
        let mut with_bom = Vec::with_capacity(bytes.len() + bom.len());
        with_bom.extend_from_slice(bom);
        with_bom.extend_from_slice(bytes);
        if let Some(decoded) = crate::text_encoding::decode_text(&with_bom) {
            return decoded.text.replace("\r\n", "\n");
        }
    }
    super::bash::decode_shell_tail(bytes, MAX_RECOVERED_LOG_BYTES, truncated).replace("\r\n", "\n")
}

fn read_log_tail(raw: &str) -> (String, bool) {
    let Some(path) = safe_log_path(raw) else {
        return (String::new(), false);
    };
    let Ok(len) = std::fs::metadata(&path).map(|meta| meta.len()) else {
        return (String::new(), false);
    };
    if len == 0 {
        return (String::new(), false);
    }
    let mut head = Vec::new();
    if std::fs::File::open(&path)
        .and_then(|file| file.take(4096).read_to_end(&mut head))
        .is_err()
    {
        return (String::new(), false);
    }
    let bom = if head.starts_with(crate::text_encoding::UTF16LE_BOM_BYTES) {
        Some(crate::text_encoding::UTF16LE_BOM_BYTES)
    } else if head.starts_with(crate::text_encoding::UTF16BE_BOM_BYTES) {
        Some(crate::text_encoding::UTF16BE_BOM_BYTES)
    } else if crate::text_encoding::is_utf16_sample(&head) {
        crate::text_encoding::decode_text(&head).and_then(|decoded| match decoded.encoding {
            "utf-16le" => Some(crate::text_encoding::UTF16LE_BOM_BYTES),
            "utf-16be" => Some(crate::text_encoding::UTF16BE_BOM_BYTES),
            _ => None,
        })
    } else {
        None
    };
    let mut start = len.saturating_sub(MAX_RECOVERED_LOG_BYTES as u64);
    if bom.is_some() {
        // UTF-16 is two bytes per code unit; never start in the middle of one.
        start &= !1;
    }
    let Ok(mut file) = std::fs::File::open(&path) else {
        return (String::new(), false);
    };
    if file.seek(SeekFrom::Start(start)).is_err() {
        return (String::new(), false);
    }
    let mut bytes = Vec::new();
    if file
        .take(MAX_RECOVERED_LOG_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return (String::new(), false);
    }
    let truncated = len > MAX_RECOVERED_LOG_BYTES as u64 || bytes.len() > MAX_RECOVERED_LOG_BYTES;
    let text = decode_tail(&bytes, bom, truncated);
    (
        truncate_utf8_suffix(&text, MAX_RECOVERED_LOG_BYTES).to_string(),
        truncated,
    )
}

/// Removes the per-session journal together with its receipts. The journal can
/// contain command lines and working directories, so it must not outlive the session.
pub(crate) fn remove_journal(directory: &Path, session_id: &str) -> std::io::Result<()> {
    let _guard = JOURNAL_WRITE
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    match std::fs::remove_file(journal_path(directory, session_id)) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}
/// Returns jobs that never recorded a terminal status and are not live in this process.
///
/// They are shown as "outcome unknown" after a restart. No log is replayed and no
/// process is re-attached; the journal only exposes the last saved output tail.
pub(crate) fn recover_unknown_jobs(
    directory: &Path,
    session_id: &str,
    live: &HashSet<String>,
) -> AppResult<Vec<RecoveredJob>> {
    let entries = load_journal(directory, session_id)?;
    let mut recovered = Vec::new();
    for entry in entries {
        if entry.status.is_some() || live.contains(&entry.job_id) {
            continue;
        }
        let (log_tail, log_truncated) = entry
            .log_path
            .as_deref()
            .map(read_log_tail)
            .unwrap_or_default();
        recovered.push(RecoveredJob {
            job_id: entry.job_id,
            command: entry.command,
            cwd: entry.cwd,
            started_at: entry.started_at,
            log_tail,
            log_truncated,
        });
        if recovered.len() >= 20 {
            break;
        }
    }
    Ok(recovered)
}

fn receipt_path(directory: &Path, session_id: &str) -> PathBuf {
    directory.join(format!("{:x}.json", Sha256::digest(session_id.as_bytes())))
}

pub(crate) fn load_receipts(directory: &Path, session_id: &str) -> AppResult<Vec<JobReceipt>> {
    let mut options = std::fs::OpenOptions::new();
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
    let file = match options.open(receipt_path(directory, session_id)) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    let metadata = file.metadata()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(AppError::InvalidArg(
                "Invalid background job receipt file".into(),
            ));
        }
    }
    if !metadata.is_file() || metadata.len() > MAX_RECEIPT_BYTES {
        return Err(AppError::InvalidArg(
            "Invalid background job receipt file".into(),
        ));
    }
    let mut data = Vec::new();
    file.take(MAX_RECEIPT_BYTES + 1).read_to_end(&mut data)?;
    if data.len() as u64 > MAX_RECEIPT_BYTES {
        return Err(AppError::InvalidArg(
            "Background job receipt file exceeds its limit".into(),
        ));
    }
    let mut receipts: Vec<JobReceipt> = serde_json::from_slice(&data)?;
    receipts.retain(|receipt| {
        !matches!(receipt.status, JobStatus::Running | JobStatus::Stopping)
            && receipt
                .job_id
                .strip_prefix("bash-")
                .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
            && uuid::Uuid::parse_str(&receipt.run_id).is_ok()
            && (0..=8_640_000_000_000_000).contains(&receipt.finished_at)
    });
    receipts.truncate(MAX_RECEIPTS);
    Ok(receipts)
}

pub(crate) fn remove_receipts(directory: &Path, session_id: &str) -> std::io::Result<()> {
    let _guard = RECEIPT_WRITE
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    match std::fs::remove_file(receipt_path(directory, session_id)) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobSummary {
    job_id: String,
    session_id: String,
    /// Root session that owns the task; for subagent jobs this differs from `session_id`.
    root_session_id: String,
    run_id: String,
    agent_name: Option<String>,
    command: String,
    cwd: String,
    pub(super) status: JobStatus,
    pub(super) elapsed_ms: u64,
    pub(super) exit_code: Option<i32>,
    /// Whether the owner should be woken once this job finishes (detached jobs only).
    pub(super) notify_on_complete: bool,
}

impl JobSummary {
    pub(crate) fn root_session_id(&self) -> &str {
        &self.root_session_id
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobSnapshot {
    #[serde(flatten)]
    pub(super) summary: JobSummary,
    pub(super) output: String,
    pub(super) output_truncated: bool,
    pub(super) error: Option<String>,
    pub(super) signal: Option<i32>,
}

#[derive(Debug, Clone)]
pub(super) struct JobCompletion {
    pub(super) finished_at: Instant,
    pub(super) status: JobStatus,
    pub(super) exit_code: Option<i32>,
    pub(super) signal: Option<i32>,
    pub(super) error: Option<String>,
}

#[derive(Debug, Default)]
pub(super) struct JobOutput {
    pub(super) bytes: Vec<u8>,
    pub(super) truncated: bool,
}

impl JobOutput {
    pub(super) fn push(&mut self, chunk: &[u8]) {
        self.bytes.extend_from_slice(chunk);
        if self.bytes.len() > 2 * JOB_OUTPUT_BYTES {
            self.bytes.drain(..self.bytes.len() - JOB_OUTPUT_BYTES);
            self.truncated = true;
        }
    }
}

#[derive(Debug)]
pub(super) struct BackgroundJob {
    pub(super) id: String,
    pub(super) command: String,
    owner: JobOwner,
    cwd: String,
    started_at: Instant,
    journal_directory: Option<PathBuf>,
    pub(super) cancel: CancellationToken,
    pub(super) completion: watch::Sender<Option<JobCompletion>>,
    output: Arc<Mutex<JobOutput>>,
    full_log_path: Option<PathBuf>,
    wake_owner: bool,
    /// Detached job whose completion should start a fresh turn instead of blocking this one.
    /// Auto-promoted jobs start with this unset because their owning run consumes the notice;
    /// if that run ends early the flag is raised so the completion still reaches the user.
    notify_on_complete: AtomicBool,
    wake_suppressed: AtomicBool,
    wake_inbox: Option<Arc<JobWakeInbox>>,
    /// Set once a finished job's notice has been handed out, so two open windows (or a retry)
    /// cannot both wake the same run with the same completion.
    notice_claimed: AtomicBool,
    /// Set when the run actually consumed the notice at a turn boundary. A claimed-but-never-
    /// delivered notice (the run ended first) is released so the caller can start a new turn.
    notice_delivered: AtomicBool,
}

impl BackgroundJob {
    pub(super) fn suppress_wake(&self) {
        self.wake_suppressed.store(true, Ordering::Release);
        if let Some(inbox) = &self.wake_inbox {
            inbox.remove_job(&self.id);
        }
    }

    /// Raises cross-run delivery for a completion whose owning run ended early.
    ///
    /// The job keeps draining into the dead run's inbox (harmless: nothing reads it), but it
    /// now also accepts `jobs.wake`, so the UI can start a fresh turn with the result.
    pub(super) fn enable_cross_run_notice(&self) {
        self.notify_on_complete.store(true, Ordering::Release);
    }

    fn output_tail_snapshot(&self) -> (String, bool) {
        let (bytes, mut truncated) = {
            let output = self.output.lock().unwrap_or_else(|err| err.into_inner());
            let start = output.bytes.len().saturating_sub(JOB_OUTPUT_BYTES);
            (
                output.bytes[start..].to_vec(),
                output.truncated || start > 0,
            )
        };
        let mut output = super::bash::decode_shell_tail(&bytes, JOB_OUTPUT_BYTES, truncated)
            .replace("\r\n", "\n");
        if output.len() > JOB_OUTPUT_BYTES {
            output = truncate_utf8_suffix(&output, JOB_OUTPUT_BYTES).to_string();
            truncated = true;
        }
        (output, truncated)
    }

    pub(super) async fn finish(self: &Arc<Self>, completion: JobCompletion) {
        let elapsed_ms = completion
            .finished_at
            .duration_since(self.started_at)
            .as_millis() as u64;
        if let Some(directory) = &self.owner.receipt_directory {
            let directory = directory.clone();
            let session_id = self.owner.root_session_id.clone();
            let receipt = JobReceipt {
                job_id: self.id.clone(),
                run_id: self.owner.run_id.clone(),
                status: completion.status,
                elapsed_ms,
                exit_code: completion.exit_code,
                finished_at: chrono::Utc::now().timestamp_millis(),
            };
            let persisted = tokio::task::spawn_blocking(move || -> AppResult<()> {
                let _guard = RECEIPT_WRITE
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                let mut receipts = load_receipts(&directory, &session_id)?;
                receipts.retain(|entry| entry.job_id != receipt.job_id);
                receipts.insert(0, receipt);
                receipts.truncate(MAX_RECEIPTS);
                crate::config::write_file_atomic_private(
                    &receipt_path(&directory, &session_id),
                    &serde_json::to_vec(&receipts)?,
                )
            })
            .await;
            if !matches!(persisted, Ok(Ok(()))) {
                tracing::warn!(job_id = %self.id, "Could not save background job receipt");
            }
        }
        if let Some(directory) = &self.journal_directory {
            let directory = directory.clone();
            let session_id = self.owner.root_session_id.clone();
            let job_id = self.id.clone();
            let status = completion.status;
            let exit_code = completion.exit_code;
            let finished_at = chrono::Utc::now().timestamp_millis();
            let _ = tokio::task::spawn_blocking(move || {
                mark_journal_finished(
                    &directory,
                    &session_id,
                    &job_id,
                    status,
                    exit_code,
                    finished_at,
                )
            })
            .await;
        }
        let wake_inbox = (self.wake_owner && !self.wake_suppressed.load(Ordering::Acquire))
            .then(|| self.wake_inbox.clone())
            .flatten();
        if let Some(inbox) = &wake_inbox {
            inbox.push_quiet(self.wake_notice(&completion));
        }
        self.completion.send_replace(Some(completion));
        if let Some(inbox) = &wake_inbox {
            inbox.notify();
        }
    }

    pub(super) fn is_finished(&self) -> bool {
        self.completion.borrow().is_some()
    }

    /// Builds the completion notice for a finished job.
    ///
    /// Shared by `finish` (which pushes it into the owning run's inbox) and by the re-attach
    /// command, so a run that is somehow still open sees exactly one notice shape either way.
    pub(super) fn wake_notice(&self, completion: &JobCompletion) -> JobWakeNotice {
        let (output_tail, output_truncated) = self.output_tail_snapshot();
        JobWakeNotice {
            job_id: self.id.clone(),
            command: self.command.clone(),
            cwd: self.cwd.clone(),
            status: completion.status,
            elapsed_ms: completion
                .finished_at
                .duration_since(self.started_at)
                .as_millis() as u64,
            exit_code: completion.exit_code,
            signal: completion.signal,
            error: completion.error.clone(),
            output_tail,
            output_truncated,
            full_log_path: self.available_log_path(),
        }
    }

    pub(super) fn available_log_path(&self) -> Option<String> {
        self.full_log_path
            .as_ref()
            .filter(|p| p.is_file())
            .map(|p| format_display_path(p))
    }

    fn summary_with(&self, completion: Option<&JobCompletion>) -> JobSummary {
        JobSummary {
            job_id: self.id.clone(),
            session_id: self.owner.session_id.clone(),
            root_session_id: self.owner.root_session_id.clone(),
            run_id: self.owner.run_id.clone(),
            agent_name: self.owner.agent_name.clone(),
            command: self.command.clone(),
            cwd: self.cwd.clone(),
            status: completion.map_or_else(
                || {
                    if self.cancel.is_cancelled() {
                        JobStatus::Stopping
                    } else {
                        JobStatus::Running
                    }
                },
                |done| done.status,
            ),
            notify_on_complete: self.notify_on_complete.load(Ordering::Acquire),
            elapsed_ms: completion
                .map_or_else(
                    || self.started_at.elapsed(),
                    |done| done.finished_at.duration_since(self.started_at),
                )
                .as_millis() as u64,
            exit_code: completion.and_then(|done| done.exit_code),
        }
    }

    fn summary(&self) -> JobSummary {
        self.summary_with(self.completion.borrow().as_ref())
    }

    pub(super) fn snapshot(&self) -> JobSnapshot {
        let (summary, error, signal) = {
            let done = self.completion.borrow();
            (
                self.summary_with(done.as_ref()),
                done.as_ref().and_then(|done| done.error.clone()),
                done.as_ref().and_then(|done| done.signal),
            )
        };
        let (output, truncated) = self.output_tail_snapshot();
        JobSnapshot {
            summary,
            output,
            output_truncated: truncated,
            error,
            signal,
        }
    }

    pub(super) async fn wait(&self, duration: Duration) {
        let mut completion = self.completion.subscribe();
        let _ = tokio::time::timeout(duration, completion.wait_for(Option::is_some)).await;
    }
}

/// Outcome of asking for a finished job's completion notice.
#[derive(Debug)]
pub enum WakeClaim {
    /// The notice is handed out for the first and only time.
    Claimed(JobWakeNotice),
    /// Another caller holds the notice and its run has not consumed it yet.
    InFlight,
    /// A run already consumed the notice; waking again would duplicate the answer.
    Delivered,
    /// Unknown, still running, owned by another session, or not a detached job.
    Unavailable,
}

#[derive(Debug, Default)]
struct RegistryState {
    jobs: HashMap<String, Arc<BackgroundJob>>,
    closing: bool,
}

impl RegistryState {
    fn prune(&mut self) {
        let mut recent = Vec::new();
        self.jobs.retain(|id, job| {
            let done = job.completion.borrow();
            match done.as_ref() {
                Some(done) if done.finished_at.elapsed() >= JOB_TTL => false,
                Some(done) => {
                    recent.push((done.finished_at, id.clone()));
                    true
                }
                None => true,
            }
        });
        if recent.len() > MAX_FINISHED {
            recent.sort_unstable();
            let excess = recent.len() - MAX_FINISHED;
            for (_, id) in recent.into_iter().take(excess) {
                self.jobs.remove(&id);
            }
        }
    }
}

#[derive(Debug, Default)]
pub struct JobRegistry {
    inner: Mutex<RegistryState>,
}

impl JobRegistry {
    fn lock(&self) -> std::sync::MutexGuard<'_, RegistryState> {
        self.inner.lock().unwrap_or_else(|err| err.into_inner())
    }

    fn find(
        &self,
        id: &str,
        permits: impl FnOnce(&JobOwner) -> bool,
    ) -> Option<Arc<BackgroundJob>> {
        let mut registry = self.lock();
        registry.prune();
        registry
            .jobs
            .get(id)
            .filter(|job| permits(&job.owner))
            .cloned()
    }

    pub fn has_active_wake_jobs(&self, session_id: &str, run_id: &str) -> bool {
        let mut registry = self.lock();
        registry.prune();
        registry.jobs.values().any(|job| {
            job.wake_owner
                && !job.is_finished()
                && job.owner.session_id == session_id
                && job.owner.run_id == run_id
        })
    }

    /// Hands out a finished detached job's notice exactly once per job.
    ///
    /// Used when a detached job finishes while its run is open in another state: instead of
    /// queueing a visible follow-up prompt, the notice is injected into the live run exactly
    /// like an auto-promoted job would be, so the model simply continues.
    ///
    /// Claiming prevents two windows (or a duplicate IPC call) from waking the same run twice,
    /// and lets the caller tell "already handled" apart from "there is no run to wake".
    pub fn claim_completed_notice(&self, root_session_id: &str, id: &str) -> WakeClaim {
        let registry = self.lock();
        let Some(job) = registry.jobs.get(id) else {
            return WakeClaim::Unavailable;
        };
        if job.owner.root_session_id != root_session_id
            || !job.notify_on_complete.load(Ordering::Acquire)
        {
            return WakeClaim::Unavailable;
        }
        let Some(completion) = job.completion.borrow().clone() else {
            return WakeClaim::Unavailable;
        };
        if job.notice_delivered.load(Ordering::Acquire) {
            return WakeClaim::Delivered;
        }
        let notice = job.wake_notice(&completion);
        if job
            .notice_claimed
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            // Another caller already pushed it into the same run; that run will consume it.
            return WakeClaim::InFlight;
        }
        WakeClaim::Claimed(notice)
    }

    /// Records that a run actually appended the notice to its context.
    pub fn mark_notice_delivered(&self, root_session_id: &str, id: &str) {
        let registry = self.lock();
        if let Some(job) = registry.jobs.get(id) {
            if job.owner.root_session_id == root_session_id {
                job.notice_delivered.store(true, Ordering::Release);
            }
        }
    }

    /// Returns a claimed notice that never reached a turn boundary.
    ///
    /// A run that ends between a claim and its next inbox drain would otherwise swallow the
    /// completion, because the notice dies with the run's inbox.
    pub fn release_notice(&self, root_session_id: &str, id: &str) -> bool {
        let registry = self.lock();
        let Some(job) = registry.jobs.get(id) else {
            return false;
        };
        if job.owner.root_session_id != root_session_id {
            return false;
        }
        job.notice_claimed.store(false, Ordering::Release);
        true
    }

    /// Whether a run already consumed the notice for this job.
    pub fn notice_delivered(&self, root_session_id: &str, id: &str) -> bool {
        let registry = self.lock();
        registry.jobs.get(id).is_some_and(|job| {
            job.owner.root_session_id == root_session_id
                && job.notice_delivered.load(Ordering::Acquire)
        })
    }

    /// Hands unfinished auto-promoted completions to the cross-run delivery path.
    ///
    /// Called when their owning run ends before it can drain the notice (an error, not a user
    /// abort). Finished-but-undelivered notices are included: the completion may have landed
    /// while the failing run was already unwinding.
    pub fn escalate_orphaned_wake_jobs(&self, session_id: &str, run_id: &str) -> usize {
        let mut registry = self.lock();
        registry.prune();
        let mut escalated = 0;
        for job in registry.jobs.values() {
            if job.wake_owner
                && job.owner.session_id == session_id
                && job.owner.run_id == run_id
                && !job.notice_delivered.load(Ordering::Acquire)
                && !job.wake_suppressed.load(Ordering::Acquire)
                && !job.notify_on_complete.load(Ordering::Acquire)
            {
                job.enable_cross_run_notice();
                escalated += 1;
            }
        }
        escalated
    }

    pub fn live_ids(&self, root_session_id: &str) -> HashSet<String> {
        let mut registry = self.lock();
        registry.prune();
        registry
            .jobs
            .values()
            .filter(|job| job.owner.root_session_id == root_session_id)
            .map(|job| job.id.clone())
            .collect()
    }

    pub fn list(&self, root_session_id: &str) -> Vec<JobSummary> {
        let mut registry = self.lock();
        registry.prune();
        let mut jobs: Vec<_> = registry
            .jobs
            .values()
            .filter(|job| job.owner.root_session_id == root_session_id)
            .collect();
        jobs.sort_unstable_by_key(|job| (job.is_finished(), std::cmp::Reverse(job.started_at)));
        jobs.into_iter().map(|job| job.summary()).collect()
    }

    /// Live background jobs across every session, newest first.
    pub fn list_active(&self) -> Vec<JobSummary> {
        let mut registry = self.lock();
        registry.prune();
        let mut jobs: Vec<_> = registry
            .jobs
            .values()
            .filter(|job| !job.is_finished())
            .collect();
        jobs.sort_unstable_by_key(|job| std::cmp::Reverse(job.started_at));
        jobs.into_iter().map(|job| job.summary()).collect()
    }

    pub fn snapshot(&self, root_session_id: &str, id: &str) -> AppResult<JobSnapshot> {
        self.desktop_job(root_session_id, id)
            .map(|job| job.snapshot())
    }

    pub fn stop(&self, root_session_id: &str, id: &str) -> AppResult<JobSummary> {
        let job = self.desktop_job(root_session_id, id)?;
        if !job.is_finished() {
            job.cancel.cancel();
        }
        Ok(job.summary())
    }

    fn desktop_job(&self, root_session_id: &str, id: &str) -> AppResult<Arc<BackgroundJob>> {
        self.find(id, |owner| owner.root_session_id == root_session_id)
            .ok_or_else(|| {
                AppError::NotFound("Background job is not available in this session.".to_string())
            })
    }

    pub fn remove_sessions<T>(
        &self,
        session_ids: &[String],
        delete: impl FnOnce() -> AppResult<T>,
    ) -> AppResult<T> {
        let mut registry = self.lock();
        if registry
            .jobs
            .values()
            .any(|job| session_ids.contains(&job.owner.root_session_id) && !job.is_finished())
        {
            return Err(AppError::Session(
                "Stop the session's background jobs before deleting it.".to_string(),
            ));
        }
        let result = delete()?;
        registry
            .jobs
            .retain(|_, job| !session_ids.contains(&job.owner.root_session_id));
        Ok(result)
    }

    pub async fn shutdown(&self) {
        let jobs: Vec<_> = {
            let mut registry = self.lock();
            registry.closing = true;
            registry
                .jobs
                .values()
                .filter(|job| !job.is_finished())
                .cloned()
                .collect()
        };
        for job in &jobs {
            job.cancel.cancel();
        }
        futures::future::join_all(jobs.iter().map(|job| job.wait(Duration::from_secs(6)))).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_finished_job_metadata_survives_a_cold_registry() {
        let directory =
            std::env::temp_dir().join(format!("pragent-receipts-{}", uuid::Uuid::new_v4()));
        let registry = Arc::new(JobRegistry::default());
        let context = JobContext::new(
            Arc::clone(&registry),
            "child".into(),
            PathBuf::new(),
            uuid::Uuid::new_v4().to_string(),
            Some(("root", "private-child-name")),
        )
        .with_receipts(directory.clone());
        let output = Arc::new(Mutex::new(JobOutput::default()));
        output.lock().unwrap().push(b"private-shell-output");
        let (job, ()) = context
            .launch(
                "private-command",
                Path::new("private-path"),
                JobOutputSink {
                    output,
                    full_log_path: None,
                },
                CancellationToken::new(),
                false,
                || Ok(()),
            )
            .unwrap();
        assert!(load_receipts(&directory, "root").unwrap().is_empty());
        job.finish(JobCompletion {
            finished_at: Instant::now(),
            status: JobStatus::Failed,
            exit_code: Some(7),
            signal: None,
            error: Some("private-error".into()),
        })
        .await;
        assert_eq!(registry.list("root").len(), 1);
        assert!(JobRegistry::default().list("root").is_empty());
        assert!(load_receipts(&directory, "child").unwrap().is_empty());
        let receipts = load_receipts(&directory, "root").unwrap();
        assert_eq!(receipts.len(), 1);
        assert_eq!(receipts[0].status, JobStatus::Failed);
        assert_eq!(receipts[0].exit_code, Some(7));
        let raw = std::fs::read_to_string(receipt_path(&directory, "root")).unwrap();
        assert!(!raw.contains("private"));
        remove_receipts(&directory, "root").unwrap();
        assert!(load_receipts(&directory, "root").unwrap().is_empty());
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn early_error_escalates_undelivered_auto_promoted_jobs() {
        let registry = Arc::new(JobRegistry::default());
        let context = JobContext::new(
            Arc::clone(&registry),
            "sess".into(),
            PathBuf::new(),
            "run-a".into(),
            None,
        );
        let make_job = || {
            context
                .launch_auto_promoted(
                    "sleep 30",
                    Path::new("."),
                    Instant::now(),
                    Arc::new(Mutex::new(JobOutput::default())),
                    None,
                    CancellationToken::new(),
                    || Ok(()),
                )
                .unwrap()
                .0
        };

        let running = make_job();
        assert!(!running.notify_on_complete.load(Ordering::Acquire));
        // Only the owning run escalates, never a sibling run.
        assert_eq!(registry.escalate_orphaned_wake_jobs("sess", "run-b"), 0);
        assert_eq!(registry.escalate_orphaned_wake_jobs("sess", "run-a"), 1);
        assert!(running.notify_on_complete.load(Ordering::Acquire));

        // A notice the run already consumed must stay silent after a later failure.
        registry.mark_notice_delivered("sess", &running.id);
        running.notify_on_complete.store(false, Ordering::Release);
        assert_eq!(registry.escalate_orphaned_wake_jobs("sess", "run-a"), 0);

        // A job the user stopped/suppressed must not call the model back.
        running.notify_on_complete.store(false, Ordering::Release);
        running.suppress_wake();
        assert_eq!(registry.escalate_orphaned_wake_jobs("sess", "run-a"), 0);

        // A completion that landed while the failing run was unwinding is still undelivered.
        let finished = make_job();
        finished
            .finish(JobCompletion {
                finished_at: Instant::now(),
                status: JobStatus::Succeeded,
                exit_code: Some(0),
                signal: None,
                error: None,
            })
            .await;
        assert_eq!(registry.escalate_orphaned_wake_jobs("sess", "run-a"), 1);
        assert!(finished.notify_on_complete.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn subagent_auto_promoted_jobs_escalate_through_the_owner_chain() {
        let registry = Arc::new(JobRegistry::default());
        let child = JobContext::new(
            Arc::clone(&registry),
            "child".into(),
            PathBuf::new(),
            "run-child".into(),
            Some(("root", "worker")),
        );
        let (job, ()) = child
            .launch_auto_promoted(
                "sleep 30",
                Path::new("."),
                Instant::now(),
                Arc::new(Mutex::new(JobOutput::default())),
                None,
                CancellationToken::new(),
                || Ok(()),
            )
            .unwrap();
        assert!(!job.notify_on_complete.load(Ordering::Acquire));

        // The child run owns the job, so only the child session can escalate it...
        assert_eq!(registry.escalate_orphaned_wake_jobs("root", "run-child"), 0);
        assert_eq!(
            registry.escalate_orphaned_wake_jobs("child", "run-child"),
            1
        );
        // ...while the UI still discovers and claims it under the root session.
        let listed = registry.list("root");
        assert_eq!(listed.len(), 1);
        assert!(listed[0].notify_on_complete);

        job.finish(JobCompletion {
            finished_at: Instant::now(),
            status: JobStatus::Succeeded,
            exit_code: Some(0),
            signal: None,
            error: None,
        })
        .await;
        assert!(matches!(
            registry.claim_completed_notice("root", &job.id),
            WakeClaim::Claimed(_)
        ));
    }

    #[test]
    fn snapshot_keeps_only_the_latest_bounded_output() {
        let registry = Arc::new(JobRegistry::default());
        let context = JobContext::new(registry, "owner".into(), PathBuf::new(), "run".into(), None);
        let output = Arc::new(Mutex::new(JobOutput::default()));
        let (job, ()) = context
            .launch(
                "test",
                Path::new("."),
                JobOutputSink {
                    output: output.clone(),
                    full_log_path: None,
                },
                CancellationToken::new(),
                false,
                || Ok(()),
            )
            .unwrap();
        {
            let mut output = output.lock().unwrap();
            output.push("中文".repeat(JOB_OUTPUT_BYTES).as_bytes());
            output.push(b"\nlast line!\n");
        }
        let snapshot = job.snapshot();
        assert!(snapshot.output_truncated);
        assert!(snapshot.output.len() <= JOB_OUTPUT_BYTES);
        let original = format!("{}\nlast line!\n", "中文".repeat(JOB_OUTPUT_BYTES));
        assert_eq!(
            snapshot.output,
            truncate_utf8_suffix(&original, JOB_OUTPUT_BYTES)
        );
    }

    #[tokio::test]
    async fn a_detached_completion_notice_is_claimed_only_once() {
        let registry = Arc::new(JobRegistry::default());
        let context = JobContext::new(
            Arc::clone(&registry),
            "root".into(),
            PathBuf::new(),
            "run".into(),
            None,
        );
        let output = Arc::new(Mutex::new(JobOutput::default()));
        let (job, ()) = context
            .launch(
                "echo hi",
                Path::new("."),
                JobOutputSink {
                    output,
                    full_log_path: None,
                },
                CancellationToken::new(),
                // notify_on_complete: a detached job, not an auto-promoted one.
                true,
                || Ok(()),
            )
            .unwrap();

        // Still running: there is nothing to hand out yet.
        assert!(matches!(
            registry.claim_completed_notice("root", &job.id),
            WakeClaim::Unavailable
        ));

        job.finish(JobCompletion {
            finished_at: Instant::now(),
            status: JobStatus::Succeeded,
            exit_code: Some(0),
            signal: None,
            error: None,
        })
        .await;

        // Exactly one caller wins the notice, so two windows cannot wake the run twice.
        assert!(matches!(
            registry.claim_completed_notice("root", &job.id),
            WakeClaim::Claimed(_)
        ));
        assert!(matches!(
            registry.claim_completed_notice("root", &job.id),
            WakeClaim::InFlight
        ));

        // Once the run consumes the notice, no further wake may happen for it.
        registry.mark_notice_delivered("root", &job.id);
        assert!(matches!(
            registry.claim_completed_notice("root", &job.id),
            WakeClaim::Delivered
        ));
        assert!(registry.notice_delivered("root", &job.id));
        // A different session must never claim another session's completion.
        assert!(matches!(
            registry.claim_completed_notice("other", &job.id),
            WakeClaim::Unavailable
        ));
    }

    #[tokio::test]
    async fn an_opted_in_daemon_has_no_wake_notice_to_claim() {
        let registry = Arc::new(JobRegistry::default());
        let context = JobContext::new(
            Arc::clone(&registry),
            "root".into(),
            PathBuf::new(),
            "run".into(),
            None,
        );
        let output = Arc::new(Mutex::new(JobOutput::default()));
        let (job, ()) = context
            .launch(
                "serve",
                Path::new("."),
                JobOutputSink {
                    output,
                    full_log_path: None,
                },
                CancellationToken::new(),
                false,
                || Ok(()),
            )
            .unwrap();
        job.finish(JobCompletion {
            finished_at: Instant::now(),
            status: JobStatus::Cancelled,
            exit_code: None,
            signal: Some(15),
            error: None,
        })
        .await;
        assert!(matches!(
            registry.claim_completed_notice("root", &job.id),
            WakeClaim::Unavailable
        ));
    }

    #[test]
    fn journal_recovers_only_unknown_jobs_and_exposes_log_tail() {
        let dir =
            std::env::temp_dir().join(format!("pragent-job-journal-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let session = "session";
        let logs = crate::tools::bash::bash_logs_dir();
        std::fs::create_dir_all(&logs).unwrap();
        let log = logs.join(format!("pragent-job-journal-{}.log", uuid::Uuid::new_v4()));
        let mut content = "x".repeat(40_000).into_bytes();
        content.extend_from_slice(&[13, 10]);
        content.extend_from_slice(b"tail");
        content.extend_from_slice(&[13, 10]);
        std::fs::write(&log, content).unwrap();
        let entry = |status: Option<JobStatus>| JobJournalEntry {
            job_id: format!("bash-{}", uuid::Uuid::new_v4().simple()),
            run_id: uuid::Uuid::new_v4().to_string(),
            command: "pnpm test --watch".into(),
            cwd: "/workspace".into(),
            started_at: chrono::Utc::now().timestamp_millis(),
            log_path: Some(log.to_string_lossy().into_owned()),
            status,
            exit_code: None,
            finished_at: None,
        };

        let unknown = entry(None);
        let unknown_id = unknown.job_id.clone();
        upsert_journal_entry(&dir, session, unknown);
        // Finished jobs are covered by receipts, not by the unknown list.
        upsert_journal_entry(&dir, session, entry(Some(JobStatus::Succeeded)));
        let live = entry(None);
        let live_id = live.job_id.clone();
        upsert_journal_entry(&dir, session, live);

        let recovered =
            recover_unknown_jobs(&dir, session, &HashSet::from([live_id.clone()])).unwrap();
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].job_id, unknown_id);
        assert!(recovered[0].log_truncated);
        assert!(recovered[0].log_tail.len() <= MAX_RECOVERED_LOG_BYTES);
        assert!(recovered[0].log_tail.ends_with(
            "tail
"
        ));
        assert!(!recovered[0].log_tail.contains(char::from(13)));

        mark_journal_finished(
            &dir,
            session,
            &unknown_id,
            JobStatus::Failed,
            Some(1),
            chrono::Utc::now().timestamp_millis(),
        );
        assert!(
            recover_unknown_jobs(&dir, session, &HashSet::from([live_id]))
                .unwrap()
                .is_empty()
        );
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_file(&log);
    }

    #[test]
    fn journal_tail_decodes_bomless_utf16_log() {
        let dir = std::env::temp_dir().join(format!("pragent-job-utf16-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let logs = crate::tools::bash::bash_logs_dir();
        std::fs::create_dir_all(&logs).unwrap();
        let log = logs.join(format!("pragent-job-utf16-{}.log", uuid::Uuid::new_v4()));
        let mut content = Vec::new();
        for unit in "行一\r\n行二\r\n".encode_utf16() {
            content.extend_from_slice(&unit.to_le_bytes());
        }
        std::fs::write(&log, content).unwrap();
        let session = "utf16-session";
        upsert_journal_entry(
            &dir,
            session,
            JobJournalEntry {
                job_id: format!("bash-{}", uuid::Uuid::new_v4().simple()),
                run_id: uuid::Uuid::new_v4().to_string(),
                command: "echo 行一".into(),
                cwd: "/workspace".into(),
                started_at: chrono::Utc::now().timestamp_millis(),
                log_path: Some(log.to_string_lossy().into_owned()),
                status: None,
                exit_code: None,
                finished_at: None,
            },
        );
        let recovered = recover_unknown_jobs(&dir, session, &HashSet::<String>::new()).unwrap();
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].log_tail, "行一\n行二\n");
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_file(&log);
    }
}
