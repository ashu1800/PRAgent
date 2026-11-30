mod run;

use std::fs::{File, OpenOptions, TryLockError};
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use crate::config::{
    models::{build_resolved_providers, load_models_config, ModelsConfig, ResolvedModel},
    paths::PiPaths,
    project_trust::ProjectTrust,
    write_file_atomic_private,
};
use crate::error::{AppError, AppResult};

const MIN_INTERVAL: u32 = 5;
const MAX_INTERVAL: u32 = 43_200;
const GRACE_SECONDS: i64 = 75;
const MAX_TASKS: usize = 64;
const MAX_ACTIVITY: usize = 200;
const MAX_PROMPT: usize = 16 * 1024;
const MAX_STORE: u64 = 4 * 1024 * 1024;

pub const HELP: &str = "Usage:\n  pragent-cli schedule add <name> --cwd <dir> --every <minutes> --provider <id> --model <id> --prompt-file <file> --confirm\n  pragent-cli schedule list|history|run\n  pragent-cli schedule pause|resume|remove <id>";

#[derive(Debug, Clone)]
pub enum ScheduleCommand {
    Help,
    Add {
        name: String,
        cwd: PathBuf,
        minutes: u32,
        provider: String,
        model: String,
        prompt_file: PathBuf,
    },
    List,
    History,
    Run,
    Pause(String),
    Resume(String),
    Remove(String),
}

pub fn parse(args: &[String]) -> Result<ScheduleCommand, String> {
    let command = match args {
        [] => ScheduleCommand::Help,
        [action] => match action.as_str() {
            "list" => ScheduleCommand::List,
            "history" => ScheduleCommand::History,
            "run" => ScheduleCommand::Run,
            "--help" | "-h" => ScheduleCommand::Help,
            _ => return Err(HELP.into()),
        },
        [action, id] => {
            let id = uuid::Uuid::parse_str(id)
                .map_err(|_| "Invalid schedule ID")?
                .to_string();
            match action.as_str() {
                "pause" => ScheduleCommand::Pause(id),
                "resume" => ScheduleCommand::Resume(id),
                "remove" => ScheduleCommand::Remove(id),
                _ => return Err(HELP.into()),
            }
        }
        [action, name, cwd_flag, cwd, every_flag, every, provider_flag, provider, model_flag, model, prompt_flag, prompt, confirm]
            if action == "add"
                && cwd_flag == "--cwd"
                && every_flag == "--every"
                && provider_flag == "--provider"
                && model_flag == "--model"
                && prompt_flag == "--prompt-file"
                && confirm == "--confirm" =>
        {
            let minutes = every
                .parse::<u32>()
                .ok()
                .filter(|minutes| (MIN_INTERVAL..=MAX_INTERVAL).contains(minutes))
                .ok_or("Schedule interval must be 5 to 43200 minutes")?;
            if [name, provider, model].iter().any(|value| {
                value.trim().is_empty() || value.len() > 200 || value.chars().any(char::is_control)
            }) || cwd.trim().is_empty()
                || prompt.trim().is_empty()
            {
                return Err("Invalid schedule name, workspace, route or prompt file".into());
            }
            ScheduleCommand::Add {
                name: name.trim().into(),
                cwd: cwd.into(),
                minutes,
                provider: provider.clone(),
                model: model.clone(),
                prompt_file: prompt.into(),
            }
        }
        _ => return Err(HELP.into()),
    };
    Ok(command)
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Route {
    provider: String,
    model: String,
    fingerprint: String,
}

impl Route {
    fn from_model(model: &ResolvedModel) -> AppResult<Self> {
        let mut headers = model.headers.iter().collect::<Vec<_>>();
        headers.sort_unstable();
        let route = serde_json::to_vec(&(&model.base_url, model.api, model.auth_header, headers))?;
        Ok(Self {
            provider: model.provider.clone(),
            model: model.id.clone(),
            fingerprint: format!("{:x}", Sha256::digest(route)),
        })
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Task {
    id: String,
    name: String,
    cwd: PathBuf,
    trust_revision: String,
    trust_grant: String,
    route: Route,
    prompt: String,
    interval_minutes: u32,
    next_at: i64,
    enabled: bool,
}

impl Task {
    fn summary(&self) -> Value {
        json!({"id": self.id, "name": self.name, "cwd": self.cwd, "model": self.route.model,
            "provider": self.route.provider, "intervalMinutes": self.interval_minutes,
            "nextAt": timestamp(self.next_at), "enabled": self.enabled, "tools": "disabled"})
    }

    fn resolve(&self, paths: &PiPaths) -> AppResult<(ResolvedModel, ModelsConfig)> {
        let trust = ProjectTrust::inspect(paths, &self.cwd)?;
        if trust.trusted_root().is_none()
            || trust.approval_binding() != (&self.trust_revision, Some(&self.trust_grant))
        {
            return Err(AppError::Config(
                "Scheduled workspace approval changed".into(),
            ));
        }
        let config = load_models_config(&paths.models_path())?;
        let model = exact_model(&config, &self.route.provider, &self.route.model)?;
        if self.route != Route::from_model(&model)? {
            return Err(AppError::Config("Scheduled model route changed".into()));
        }
        Ok((model, config))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Running,
    Completed,
    Failed,
    Rejected,
    Missed,
    Interrupted,
    Cancelled,
    TimedOut,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Activity {
    task_id: String,
    task_name: String,
    scheduled_at: i64,
    status: Status,
    occurrences: u64,
    session_path: Option<PathBuf>,
}

impl Activity {
    fn summary(&self) -> Value {
        json!({"taskId": self.task_id, "taskName": self.task_name, "scheduledAt": timestamp(self.scheduled_at),
            "status": self.status, "occurrences": self.occurrences, "sessionPath": self.session_path})
    }
}

#[derive(Serialize, Deserialize)]
struct Store {
    version: u8,
    tasks: Vec<Task>,
    activity: Vec<Activity>,
}

impl Default for Store {
    fn default() -> Self {
        Self {
            version: 1,
            tasks: vec![],
            activity: vec![],
        }
    }
}

fn timestamp(unix: i64) -> Option<String> {
    chrono::DateTime::from_timestamp(unix, 0).map(|date| date.to_rfc3339())
}

fn exact_model(config: &ModelsConfig, provider: &str, model: &str) -> AppResult<ResolvedModel> {
    let providers = build_resolved_providers(config);
    providers
        .into_iter()
        .find(|entry| entry.id == provider)
        .and_then(|entry| entry.models.into_iter().find(|entry| entry.id == model))
        .ok_or_else(|| {
            AppError::Config(
                "Choose an exact configured provider and model for the schedule".into(),
            )
        })
}

fn store_lock(paths: &PiPaths, file_name: &str) -> AppResult<Option<File>> {
    std::fs::create_dir_all(&paths.agent_dir)?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(paths.agent_dir.join(file_name))?;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(Some(file)),
            Err(TryLockError::WouldBlock) => return Ok(None),
            Err(TryLockError::Error(error)) if error.kind() == ErrorKind::Interrupted => {}
            Err(TryLockError::Error(error)) => return Err(error.into()),
        }
    }
}

fn transaction<T>(
    paths: &PiPaths,
    apply: impl FnOnce(&mut Store) -> AppResult<(T, bool)>,
) -> AppResult<T> {
    let lock = (0..20)
        .find_map(|_| match store_lock(paths, "schedules.lock") {
            Ok(None) => {
                std::thread::sleep(Duration::from_millis(10));
                None
            }
            Ok(Some(file)) => Some(Ok(file)),
            Err(error) => Some(Err(error)),
        })
        .transpose()?
        .ok_or_else(|| AppError::Config("Schedule data is busy; try again shortly".into()))?;
    let path = paths.agent_dir.join("schedules.json");
    let mut store: Store = match File::open(&path) {
        Ok(file) => {
            let mut data = Vec::new();
            file.take(MAX_STORE + 1).read_to_end(&mut data)?;
            if data.len() as u64 > MAX_STORE {
                return Err(AppError::Config("Schedule storage limit exceeded".into()));
            }
            serde_json::from_slice(&data)?
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Store::default(),
        Err(error) => return Err(error.into()),
    };
    if store.version != 1
        || store.tasks.len() > MAX_TASKS
        || store.activity.len() > MAX_ACTIVITY
        || store.tasks.iter().any(|task| {
            !(MIN_INTERVAL..=MAX_INTERVAL).contains(&task.interval_minutes) || task.next_at <= 0
        })
    {
        return Err(AppError::Config("Invalid schedule store".into()));
    }
    let (result, changed) = apply(&mut store)?;
    if changed {
        let data = serde_json::to_vec(&store)?;
        if data.len() as u64 > MAX_STORE {
            return Err(AppError::Config("Schedule storage limit exceeded".into()));
        }
        write_file_atomic_private(&path, &data)?;
    }
    lock.unlock()?;
    Ok(result)
}

impl Store {
    fn record(&mut self, task: &Task, at: i64, status: Status, occurrences: u64) {
        if self.activity.len() == MAX_ACTIVITY {
            self.activity.remove(0);
        }
        self.activity.push(Activity {
            task_id: task.id.clone(),
            task_name: task.name.clone(),
            scheduled_at: at,
            status,
            occurrences,
            session_path: None,
        });
    }

    fn claim_due(&mut self, now: i64, online_since: i64) -> (Option<(Task, i64)>, bool) {
        let mut changed = false;
        let mut due = None;
        for index in 0..self.tasks.len() {
            let task = &self.tasks[index];
            if !task.enabled || task.next_at > now {
                continue;
            }
            let task = task.clone();
            let interval = i64::from(task.interval_minutes) * 60;
            let previous = (now - task.next_at) / interval;
            let latest = task.next_at + previous * interval;
            let eligible = latest >= online_since && now - latest <= GRACE_SECONDS;
            let missed = previous + i64::from(!eligible);
            if missed > 0 {
                self.record(
                    &task,
                    latest - if eligible { interval } else { 0 },
                    Status::Missed,
                    missed as u64,
                );
            }
            if eligible {
                self.record(&task, latest, Status::Running, 1);
                due = Some((task, latest));
            }
            self.tasks[index].next_at = latest + interval;
            changed = true;
            if due.is_some() {
                break;
            }
        }
        (due, changed)
    }
}

fn read_prompt(path: &Path) -> AppResult<String> {
    let mut prompt = String::new();
    if !std::fs::metadata(path)?.is_file() {
        return Err(AppError::InvalidArg(
            "Prompt must be a UTF-8 text file".into(),
        ));
    }
    let file = File::open(path)?;
    file.take((MAX_PROMPT + 1) as u64)
        .read_to_string(&mut prompt)?;
    if prompt.len() > MAX_PROMPT {
        return Err(AppError::InvalidArg(
            "Schedule prompt must be at most 16384 bytes".into(),
        ));
    }
    let prompt = prompt.trim_start_matches('\u{feff}').trim();
    if prompt.is_empty() || prompt.len() > MAX_PROMPT || prompt.contains('\0') {
        return Err(AppError::InvalidArg(
            "Schedule prompt must be 1 to 16384 bytes of UTF-8 text".into(),
        ));
    }
    Ok(prompt.to_owned())
}

pub fn execute(paths: PiPaths, command: ScheduleCommand) -> AppResult<i32> {
    let result = match command {
        ScheduleCommand::Help => {
            println!("{HELP}");
            return Ok(0);
        }
        ScheduleCommand::Add {
            name,
            cwd,
            minutes,
            provider,
            model,
            prompt_file,
        } => {
            let cwd = cwd.canonicalize()?;
            let trust = ProjectTrust::inspect(&paths, &cwd)?;
            let (revision, grant) = trust.approval_binding();
            let grant = grant
                .filter(|_| trust.trusted_root().is_some())
                .ok_or_else(|| {
                    AppError::Config("Explicitly trust the workspace before scheduling it".into())
                })?;
            let task = Task {
                id: uuid::Uuid::new_v4().to_string(),
                name,
                cwd,
                trust_revision: revision.into(),
                trust_grant: grant.into(),
                route: Route::from_model(&exact_model(
                    &load_models_config(&paths.models_path())?,
                    &provider,
                    &model,
                )?)?,
                prompt: read_prompt(&prompt_file)?,
                interval_minutes: minutes,
                next_at: Utc::now().timestamp() + i64::from(minutes) * 60,
                enabled: true,
            };
            transaction(&paths, |store| {
                if store.tasks.len() == MAX_TASKS {
                    return Err(AppError::Config("Too many schedules".into()));
                }
                let view = task.summary();
                store.tasks.push(task);
                Ok((view, true))
            })?
        }
        ScheduleCommand::List => transaction(&paths, |store| {
            Ok((
                json!(store.tasks.iter().map(Task::summary).collect::<Vec<_>>()),
                false,
            ))
        })?,
        ScheduleCommand::History => transaction(&paths, |store| {
            Ok((
                json!(store
                    .activity
                    .iter()
                    .rev()
                    .map(Activity::summary)
                    .collect::<Vec<_>>()),
                false,
            ))
        })?,
        ScheduleCommand::Run => {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()?;
            runtime.block_on(run_worker(paths))?;
            return Ok(0);
        }
        command => {
            let (id, enabled) = match &command {
                ScheduleCommand::Pause(id) => (id, Some(false)),
                ScheduleCommand::Resume(id) => (id, Some(true)),
                ScheduleCommand::Remove(id) => (id, None),
                _ => unreachable!(),
            };
            transaction(&paths, |store| {
                let index = store
                    .tasks
                    .iter()
                    .position(|task| &task.id == id)
                    .ok_or_else(|| AppError::NotFound("Schedule not found".into()))?;
                let task = &mut store.tasks[index];
                if let Some(enabled) = enabled {
                    if enabled && !task.enabled {
                        task.resolve(&paths)?;
                        task.next_at =
                            Utc::now().timestamp() + i64::from(task.interval_minutes) * 60;
                    }
                    task.enabled = enabled;
                    Ok((task.summary(), true))
                } else {
                    store.tasks.remove(index);
                    Ok((json!({"id": id, "removed": true}), true))
                }
            })?
        }
    };
    println!("{result}");
    Ok(0)
}

async fn run_worker(paths: PiPaths) -> AppResult<()> {
    let _worker_lock = store_lock(&paths, "schedules-worker.lock")?.ok_or_else(|| {
        AppError::Config("A schedule worker is already online for this profile".into())
    })?;
    let online_since = Utc::now().timestamp().saturating_add(1);
    transaction(&paths, |store| {
        let mut changed = false;
        for activity in &mut store.activity {
            if activity.status == Status::Running {
                activity.status = Status::Interrupted;
                changed = true;
            }
        }
        Ok(((), changed))
    })?;
    eprintln!(
        "Schedule worker online. Stop with Ctrl+C; elapsed offline occurrences are not replayed."
    );
    let cancel = CancellationToken::new();
    let interrupted = cancel.clone();
    let listener = tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        interrupted.cancel();
    });
    let result = worker_loop(&paths, online_since, &cancel).await;
    listener.abort();
    result
}

async fn worker_loop(
    paths: &PiPaths,
    online_since: i64,
    cancel: &CancellationToken,
) -> AppResult<()> {
    loop {
        if cancel.is_cancelled() {
            return Ok(());
        }
        let due = transaction(paths, |store| {
            Ok(store.claim_due(Utc::now().timestamp(), online_since))
        })?;
        if let Some((task, at)) = due {
            let (status, session) = run::execute(paths, &task, cancel.child_token()).await;
            transaction(paths, |store| {
                let activity = store
                    .activity
                    .iter_mut()
                    .find(|entry| {
                        entry.task_id == task.id
                            && entry.scheduled_at == at
                            && entry.status == Status::Running
                    })
                    .ok_or_else(|| AppError::Internal("Schedule activity disappeared".into()))?;
                activity.status = status;
                activity.session_path = session;
                Ok(((), true))
            })?;
            eprintln!(
                "{} {} {status:?}",
                task.id,
                timestamp(at).unwrap_or_default()
            );
        } else {
            tokio::select! {
                _ = cancel.cancelled() => return Ok(()),
                _ = tokio::time::sleep(Duration::from_secs(5)) => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Task {
        Task {
            id: "scheduled-test".into(),
            name: "测试定时任务".into(),
            cwd: PathBuf::new(),
            trust_revision: String::new(),
            trust_grant: String::new(),
            route: Route {
                provider: "mock".into(),
                model: "model".into(),
                fingerprint: String::new(),
            },
            prompt: "private prompt".into(),
            interval_minutes: 5,
            next_at: 600,
            enabled: true,
        }
    }

    #[test]
    fn coalesces_missed_occurrences_and_claims_the_current_slot_only_once() {
        let mut store = Store {
            tasks: vec![fixture()],
            ..Default::default()
        };
        let (claim, changed) = store.claim_due(1_220, 1_180);
        assert!(changed);
        assert_eq!(claim.unwrap().1, 1_200);
        assert_eq!(store.activity[0].status, Status::Missed);
        assert_eq!(store.activity[0].occurrences, 2);
        assert_eq!(store.activity[1].status, Status::Running);
        assert_eq!(store.tasks[0].next_at, 1_500);
        assert!(!store.claim_due(1_220, 1_180).1);
        assert!(!store.claim_due(1_100, 1_180).1);
        assert!(store.claim_due(1_510, 1_505).0.is_none());
        assert_eq!(store.activity[2].status, Status::Missed);
        assert_eq!(store.activity[2].occurrences, 1);
        store.tasks[0].enabled = false;
        assert!(!store.claim_due(4_000, 1_505).1);
        assert!(!store.tasks[0]
            .summary()
            .to_string()
            .contains("private prompt"));
    }
}
