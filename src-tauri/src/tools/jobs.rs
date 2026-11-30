use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::tools::{format_display_path, truncate_utf8_suffix};

pub(super) const JOB_OUTPUT_BYTES: usize = 32 * 1024;
const JOB_TTL: Duration = Duration::from_secs(3600);
const MAX_FINISHED: usize = 100;
const MAX_ACTIVE: usize = 32;
const MAX_RECEIPTS: usize = 32;
const MAX_RECEIPT_BYTES: u64 = 16 * 1024;
static RECEIPT_WRITE: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone)]
pub struct JobContext {
    pub(super) registry: Arc<JobRegistry>,
    owner: JobOwner,
}

#[derive(Debug, Clone)]
struct JobOwner {
    session_id: String,
    root_session_id: String,
    workspace: PathBuf,
    run_id: String,
    agent_name: Option<String>,
    receipt_directory: Option<PathBuf>,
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
            },
        }
    }

    pub(crate) fn with_receipts(mut self, directory: PathBuf) -> Self {
        self.owner.receipt_directory = Some(directory);
        self
    }

    pub(super) fn launch<T>(
        &self,
        command: &str,
        cwd: &Path,
        output: Arc<Mutex<JobOutput>>,
        cancel: CancellationToken,
        spawn: impl FnOnce() -> AppResult<T>,
    ) -> AppResult<(Arc<BackgroundJob>, T)> {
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
        let started_at = Instant::now();
        let child = spawn()?;
        let job = Arc::new(BackgroundJob {
            id: format!("bash-{}", uuid::Uuid::new_v4().simple()),
            owner: self.owner.clone(),
            command: command.to_string(),
            cwd: format_display_path(cwd),
            started_at,
            cancel,
            completion: watch::channel(None).0,
            output,
        });
        registry.jobs.insert(job.id.clone(), Arc::clone(&job));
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
    run_id: String,
    agent_name: Option<String>,
    command: String,
    cwd: String,
    pub(super) status: JobStatus,
    pub(super) elapsed_ms: u64,
    pub(super) exit_code: Option<i32>,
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

#[derive(Debug)]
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
    pub(super) cancel: CancellationToken,
    pub(super) completion: watch::Sender<Option<JobCompletion>>,
    output: Arc<Mutex<JobOutput>>,
}

impl BackgroundJob {
    pub(super) async fn finish(self: &Arc<Self>, completion: JobCompletion) {
        if let Some(directory) = &self.owner.receipt_directory {
            let directory = directory.clone();
            let session_id = self.owner.root_session_id.clone();
            let receipt = JobReceipt {
                job_id: self.id.clone(),
                run_id: self.owner.run_id.clone(),
                status: completion.status,
                elapsed_ms: completion
                    .finished_at
                    .duration_since(self.started_at)
                    .as_millis() as u64,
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
        self.completion.send_replace(Some(completion));
    }

    pub(super) fn is_finished(&self) -> bool {
        self.completion.borrow().is_some()
    }

    fn summary_with(&self, completion: Option<&JobCompletion>) -> JobSummary {
        JobSummary {
            job_id: self.id.clone(),
            session_id: self.owner.session_id.clone(),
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
        let (bytes, mut truncated) = {
            let output = self.output.lock().unwrap_or_else(|err| err.into_inner());
            let start = output.bytes.len().saturating_sub(JOB_OUTPUT_BYTES);
            (
                output.bytes[start..].to_vec(),
                output.truncated || start > 0,
            )
        };
        let mut output = super::bash::decode_shell_output(&bytes).replace("\r\n", "\n");
        if output.len() > JOB_OUTPUT_BYTES {
            output = truncate_utf8_suffix(&output, JOB_OUTPUT_BYTES).to_string();
            truncated = true;
        }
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
                output,
                CancellationToken::new(),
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
        std::fs::remove_dir(directory).unwrap();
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
                output.clone(),
                CancellationToken::new(),
                || Ok(()),
            )
            .unwrap();
        {
            let mut output = output.lock().unwrap();
            output.push("中文".repeat(JOB_OUTPUT_BYTES).as_bytes());
            output.push(b"\nlast line\n");
        }
        let snapshot = job.snapshot();
        assert!(snapshot.output_truncated);
        assert!(snapshot.output.len() <= JOB_OUTPUT_BYTES);
        assert!(snapshot.output.ends_with("\nlast line\n"));
    }
}
