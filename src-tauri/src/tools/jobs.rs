use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::tools::{format_display_path, truncate_utf8_suffix};

pub(super) const JOB_OUTPUT_BYTES: usize = 32 * 1024;
const JOB_TTL: Duration = Duration::from_secs(3600);
const MAX_FINISHED: usize = 100;
const MAX_ACTIVE: usize = 32;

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
            },
        }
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum JobStatus {
    Running,
    Stopping,
    Succeeded,
    Failed,
    TimedOut,
    Cancelled,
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
