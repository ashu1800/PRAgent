mod run;

use std::fs::{File, OpenOptions, TryLockError};
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

pub use crate::agent::mandate::{MandateScope, RuleMode};
use crate::agent::state::AppRuntimeState;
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

pub const HELP: &str = "Usage:\n  pragent-cli schedule add <name> --cwd <dir> --every <minutes> --provider <id> --model <id> --prompt-file <file> [--scope no-tools|read-only|workspace-write|workspace-full] [--mode observe|enforce] --confirm\n  pragent-cli schedule list|history|run\n  pragent-cli schedule pause|resume|promote|observe|remove <id>";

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
        scope: MandateScope,
        mode: RuleMode,
    },
    List,
    History,
    Run,
    Pause(String),
    Resume(String),
    Promote(String),
    Observe(String),
    Remove(String),
}

fn parse_scope(raw: &str) -> Option<MandateScope> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "no-tools" | "no_tools" | "notools" | "disabled" => Some(MandateScope::NoTools),
        "read-only" | "read_only" | "readonly" => Some(MandateScope::ReadOnly),
        "workspace-write" | "workspace_write" | "workspacewrite" => {
            Some(MandateScope::WorkspaceWrite)
        }
        "workspace-full" | "workspace_full" | "workspacefull" => Some(MandateScope::WorkspaceFull),
        _ => None,
    }
}

fn parse_mode(raw: &str) -> Option<RuleMode> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "observe" | "dry-run" => Some(RuleMode::Observe),
        "enforce" | "active" => Some(RuleMode::Enforce),
        _ => None,
    }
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
                "promote" | "enforce" => ScheduleCommand::Promote(id),
                "observe" => ScheduleCommand::Observe(id),
                "remove" => ScheduleCommand::Remove(id),
                _ => return Err(HELP.into()),
            }
        }
        [action, name, rest @ ..] if action == "add" => {
            let mut cwd: Option<PathBuf> = None;
            let mut every: Option<u32> = None;
            let mut provider: Option<String> = None;
            let mut model: Option<String> = None;
            let mut prompt_file: Option<PathBuf> = None;
            let mut scope = MandateScope::NoTools;
            let mut mode = RuleMode::Observe;
            let mut confirmed = false;

            let mut idx = 0;
            while idx < rest.len() {
                match rest[idx].as_str() {
                    "--confirm" => {
                        confirmed = true;
                        idx += 1;
                    }
                    flag => {
                        let Some(val) = rest.get(idx + 1) else {
                            return Err(HELP.into());
                        };
                        match flag {
                            "--cwd" => cwd = Some(val.into()),
                            "--every" => {
                                every = Some(
                                    val.parse::<u32>()
                                        .ok()
                                        .filter(|m| (MIN_INTERVAL..=MAX_INTERVAL).contains(m))
                                        .ok_or("Schedule interval must be 5 to 43200 minutes")?,
                                );
                            }
                            "--provider" => provider = Some(val.clone()),
                            "--model" => model = Some(val.clone()),
                            "--prompt-file" => prompt_file = Some(val.into()),
                            "--scope" => {
                                scope = parse_scope(val).ok_or(
                                    "Scope must be no-tools, read-only, workspace-write, or workspace-full",
                                )?;
                            }
                            "--mode" => {
                                mode = parse_mode(val).ok_or("Mode must be observe or enforce")?;
                            }
                            _ => return Err(HELP.into()),
                        }
                        idx += 2;
                    }
                }
            }

            let (Some(cwd), Some(minutes), Some(provider), Some(model), Some(prompt_file)) =
                (cwd, every, provider, model, prompt_file)
            else {
                return Err(HELP.into());
            };
            if !confirmed {
                return Err(HELP.into());
            }
            if [name.as_str(), provider.as_str(), model.as_str()]
                .iter()
                .any(|value| {
                    value.trim().is_empty()
                        || value.len() > 200
                        || value.chars().any(char::is_control)
                })
                || cwd.as_os_str().is_empty()
                || prompt_file.as_os_str().is_empty()
            {
                return Err("Invalid schedule name, workspace, route or prompt file".into());
            }
            ScheduleCommand::Add {
                name: name.trim().into(),
                cwd,
                minutes,
                provider,
                model,
                prompt_file,
                scope,
                mode,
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

fn default_legacy_mode() -> RuleMode {
    RuleMode::Enforce
}

fn default_legacy_scope() -> MandateScope {
    MandateScope::NoTools
}

fn default_policy_version() -> u32 {
    1
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservationSummary {
    pub would_act: bool,
    pub summary: String,
    #[serde(default)]
    pub proposed_tools: Vec<String>,
    #[serde(default)]
    pub proposed_targets: Vec<String>,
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
    #[serde(default = "default_legacy_mode")]
    mode: RuleMode,
    #[serde(default = "default_legacy_scope")]
    scope: MandateScope,
    #[serde(default = "default_policy_version")]
    policy_version: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleTaskView {
    pub id: String,
    pub name: String,
    pub cwd: PathBuf,
    pub model: String,
    pub provider: String,
    pub interval_minutes: u32,
    pub next_at: Option<String>,
    pub enabled: bool,
    pub mode: RuleMode,
    pub scope: MandateScope,
    pub policy_version: u32,
    pub prompt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleActivityView {
    pub task_id: String,
    pub task_name: String,
    pub scheduled_at: Option<String>,
    pub status: Status,
    pub occurrences: u64,
    pub session_path: Option<PathBuf>,
    pub mode: Option<RuleMode>,
    pub scope: Option<MandateScope>,
    pub observation: Option<ObservationSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleSnapshot {
    pub tasks: Vec<ScheduleTaskView>,
    pub activity: Vec<ScheduleActivityView>,
}

#[derive(Debug, Clone)]
pub struct CreateScheduleRequest {
    pub name: String,
    pub cwd: PathBuf,
    pub interval_minutes: u32,
    pub provider: String,
    pub model: String,
    pub prompt: String,
    pub scope: MandateScope,
    pub mode: RuleMode,
}

impl Task {
    fn summary(&self) -> Value {
        let allowed = self.scope.allowed_tools(self.mode);
        json!({
            "id": self.id,
            "name": self.name,
            "cwd": self.cwd,
            "model": self.route.model,
            "provider": self.route.provider,
            "intervalMinutes": self.interval_minutes,
            "nextAt": timestamp(self.next_at),
            "enabled": self.enabled,
            "mode": self.mode,
            "scope": self.scope,
            "policyVersion": self.policy_version,
            "tools": if allowed.is_empty() { json!("disabled") } else { json!(allowed) },
        })
    }

    fn to_view(&self) -> ScheduleTaskView {
        ScheduleTaskView {
            id: self.id.clone(),
            name: self.name.clone(),
            cwd: self.cwd.clone(),
            model: self.route.model.clone(),
            provider: self.route.provider.clone(),
            interval_minutes: self.interval_minutes,
            next_at: timestamp(self.next_at),
            enabled: self.enabled,
            mode: self.mode,
            scope: self.scope,
            policy_version: self.policy_version,
            prompt: self.prompt.clone(),
        }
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
pub enum Status {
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mode: Option<RuleMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    scope: Option<MandateScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    observation: Option<ObservationSummary>,
}

impl Activity {
    fn summary(&self) -> Value {
        json!({
            "taskId": self.task_id,
            "taskName": self.task_name,
            "scheduledAt": timestamp(self.scheduled_at),
            "status": self.status,
            "occurrences": self.occurrences,
            "sessionPath": self.session_path,
            "mode": self.mode,
            "scope": self.scope,
            "observation": self.observation,
        })
    }

    fn to_view(&self) -> ScheduleActivityView {
        ScheduleActivityView {
            task_id: self.task_id.clone(),
            task_name: self.task_name.clone(),
            scheduled_at: timestamp(self.scheduled_at),
            status: self.status,
            occurrences: self.occurrences,
            session_path: self.session_path.clone(),
            mode: self.mode,
            scope: self.scope,
            observation: self.observation.clone(),
        }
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
    let mut store = read_store(paths)?;
    let (result, changed) = apply(&mut store)?;
    if changed {
        let data = serde_json::to_vec(&store)?;
        if data.len() as u64 > MAX_STORE {
            return Err(AppError::Config("Schedule storage limit exceeded".into()));
        }
        write_file_atomic_private(&paths.agent_dir.join("schedules.json"), &data)?;
    }
    lock.unlock()?;
    Ok(result)
}

fn read_store(paths: &PiPaths) -> AppResult<Store> {
    let store: Store = match File::open(paths.agent_dir.join("schedules.json")) {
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
    Ok(store)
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
            mode: Some(task.mode),
            scope: Some(task.scope),
            observation: None,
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

fn validate_prompt_text(raw: &str) -> AppResult<String> {
    let prompt = raw.trim_start_matches('\u{feff}').trim();
    if prompt.is_empty() || prompt.len() > MAX_PROMPT || prompt.contains('\0') {
        return Err(AppError::InvalidArg(
            "Schedule prompt must be 1 to 16384 bytes of UTF-8 text".into(),
        ));
    }
    Ok(prompt.to_owned())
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
    validate_prompt_text(&prompt)
}

fn build_new_task(paths: &PiPaths, req: CreateScheduleRequest) -> AppResult<Task> {
    if !(MIN_INTERVAL..=MAX_INTERVAL).contains(&req.interval_minutes) {
        return Err(AppError::InvalidArg(
            "Schedule interval must be 5 to 43200 minutes".into(),
        ));
    }
    let name = req.name.trim();
    if name.is_empty() || name.len() > 200 || name.chars().any(char::is_control) {
        return Err(AppError::InvalidArg("Invalid schedule name".into()));
    }
    let cwd = req.cwd.canonicalize()?;
    let trust = ProjectTrust::inspect(paths, &cwd)?;
    let (revision, grant) = trust.approval_binding();
    let grant = grant
        .filter(|_| trust.trusted_root().is_some())
        .ok_or_else(|| {
            AppError::Config("Explicitly trust the workspace before scheduling it".into())
        })?;
    let prompt = validate_prompt_text(&req.prompt)?;
    let route = Route::from_model(&exact_model(
        &load_models_config(&paths.models_path())?,
        &req.provider,
        &req.model,
    )?)?;
    Ok(Task {
        id: uuid::Uuid::new_v4().to_string(),
        name: name.to_string(),
        cwd,
        trust_revision: revision.into(),
        trust_grant: grant.into(),
        route,
        prompt,
        interval_minutes: req.interval_minutes,
        next_at: Utc::now().timestamp() + i64::from(req.interval_minutes) * 60,
        enabled: true,
        mode: req.mode,
        scope: req.scope,
        policy_version: 1,
    })
}

pub fn list_snapshot(paths: &PiPaths) -> AppResult<ScheduleSnapshot> {
    let store = read_store(paths)?;
    Ok(ScheduleSnapshot {
        tasks: store.tasks.iter().map(Task::to_view).collect(),
        activity: store.activity.iter().rev().map(Activity::to_view).collect(),
    })
}

pub fn create_task(paths: &PiPaths, req: CreateScheduleRequest) -> AppResult<ScheduleTaskView> {
    let task = build_new_task(paths, req)?;
    transaction(paths, |store| {
        if store.tasks.len() == MAX_TASKS {
            return Err(AppError::Config("Too many schedules".into()));
        }
        let view = task.to_view();
        store.tasks.push(task);
        Ok((view, true))
    })
}

pub fn set_task_mode(paths: &PiPaths, id: &str, mode: RuleMode) -> AppResult<ScheduleTaskView> {
    let uuid = uuid::Uuid::parse_str(id)
        .map_err(|_| AppError::InvalidArg("Invalid schedule ID".into()))?
        .to_string();
    transaction(paths, |store| {
        let task = store
            .tasks
            .iter_mut()
            .find(|t| t.id == uuid)
            .ok_or_else(|| AppError::NotFound("Schedule not found".into()))?;
        task.resolve(paths)?;
        if task.mode != mode {
            task.mode = mode;
            task.policy_version = task.policy_version.saturating_add(1);
        }
        Ok((task.to_view(), true))
    })
}

pub fn set_task_enabled(paths: &PiPaths, id: &str, enabled: bool) -> AppResult<ScheduleTaskView> {
    let uuid = uuid::Uuid::parse_str(id)
        .map_err(|_| AppError::InvalidArg("Invalid schedule ID".into()))?
        .to_string();
    transaction(paths, |store| {
        let task = store
            .tasks
            .iter_mut()
            .find(|t| t.id == uuid)
            .ok_or_else(|| AppError::NotFound("Schedule not found".into()))?;
        if enabled && !task.enabled {
            task.resolve(paths)?;
            task.next_at = Utc::now().timestamp() + i64::from(task.interval_minutes) * 60;
        }
        task.enabled = enabled;
        Ok((task.to_view(), true))
    })
}

pub fn delete_task(paths: &PiPaths, id: &str) -> AppResult<()> {
    let uuid = uuid::Uuid::parse_str(id)
        .map_err(|_| AppError::InvalidArg("Invalid schedule ID".into()))?
        .to_string();
    transaction(paths, |store| {
        let index = store
            .tasks
            .iter()
            .position(|t| t.id == uuid)
            .ok_or_else(|| AppError::NotFound("Schedule not found".into()))?;
        store.tasks.remove(index);
        Ok(((), true))
    })
}

pub async fn run_task_now(
    paths: &PiPaths,
    state: Arc<AppRuntimeState>,
    id: &str,
) -> AppResult<ScheduleActivityView> {
    let uuid = uuid::Uuid::parse_str(id)
        .map_err(|_| AppError::InvalidArg("Invalid schedule ID".into()))?
        .to_string();
    let now = Utc::now().timestamp();
    let task = transaction(paths, |store| {
        let task = store
            .tasks
            .iter()
            .find(|t| t.id == uuid)
            .cloned()
            .ok_or_else(|| AppError::NotFound("Schedule not found".into()))?;
        task.resolve(paths)?;
        store.record(&task, now, Status::Running, 1);
        Ok((task, true))
    })?;
    let (status, session, observation) =
        run::execute(paths, state, &task, CancellationToken::new()).await;
    transaction(paths, |store| {
        let activity = store
            .activity
            .iter_mut()
            .rev()
            .find(|entry| {
                entry.task_id == task.id
                    && entry.scheduled_at == now
                    && entry.status == Status::Running
            })
            .ok_or_else(|| AppError::Internal("Schedule activity disappeared".into()))?;
        activity.status = status;
        activity.session_path = session;
        activity.observation = observation;
        Ok((activity.to_view(), true))
    })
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
            scope,
            mode,
        } => {
            let prompt = read_prompt(&prompt_file)?;
            let task = build_new_task(
                &paths,
                CreateScheduleRequest {
                    name,
                    cwd,
                    interval_minutes: minutes,
                    provider,
                    model,
                    prompt,
                    scope,
                    mode,
                },
            )?;
            transaction(&paths, |store| {
                if store.tasks.len() == MAX_TASKS {
                    return Err(AppError::Config("Too many schedules".into()));
                }
                let view = task.summary();
                store.tasks.push(task);
                Ok((view, true))
            })?
        }
        ScheduleCommand::List => json!(read_store(&paths)?
            .tasks
            .iter()
            .map(Task::summary)
            .collect::<Vec<_>>()),
        ScheduleCommand::History => json!(read_store(&paths)?
            .activity
            .iter()
            .rev()
            .map(Activity::summary)
            .collect::<Vec<_>>()),
        ScheduleCommand::Run => {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()?;
            runtime.block_on(run_worker(paths))?;
            return Ok(0);
        }
        ScheduleCommand::Promote(id) => {
            set_task_mode(&paths, &id, RuleMode::Enforce)?;
            json!({"id": id, "mode": "enforce"})
        }
        ScheduleCommand::Observe(id) => {
            set_task_mode(&paths, &id, RuleMode::Observe)?;
            json!({"id": id, "mode": "observe"})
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
    let state = Arc::new(AppRuntimeState::default());
    let result = worker_loop(&paths, state, online_since, &cancel).await;
    listener.abort();
    result
}

async fn worker_loop(
    paths: &PiPaths,
    state: Arc<AppRuntimeState>,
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
            let (status, session, observation) =
                run::execute(paths, Arc::clone(&state), &task, cancel.child_token()).await;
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
                activity.observation = observation;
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
            mode: RuleMode::Observe,
            scope: MandateScope::ReadOnly,
            policy_version: 1,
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

    #[test]
    fn cli_add_defaults_to_observe_mode_and_supports_scope_mode_flags() {
        let parsed = parse(&[
            "add".into(),
            "nightly".into(),
            "--cwd".into(),
            ".".into(),
            "--every".into(),
            "30".into(),
            "--provider".into(),
            "openai".into(),
            "--model".into(),
            "gpt-5".into(),
            "--prompt-file".into(),
            "prompt.txt".into(),
            "--scope".into(),
            "workspace-write".into(),
            "--confirm".into(),
        ])
        .unwrap();
        match parsed {
            ScheduleCommand::Add { scope, mode, .. } => {
                assert_eq!(scope, MandateScope::WorkspaceWrite);
                assert_eq!(mode, RuleMode::Observe);
            }
            _ => panic!("expected Add"),
        }
    }

    #[test]
    fn legacy_v1_task_deserializes_as_no_tools_enforce() {
        let json = r#"{
            "id": "11111111-1111-1111-1111-111111111111",
            "name": "legacy",
            "cwd": ".",
            "trustRevision": "r1",
            "trustGrant": "g1",
            "route": { "provider": "p", "model": "m", "fingerprint": "f" },
            "prompt": "hi",
            "intervalMinutes": 10,
            "nextAt": 12345,
            "enabled": true
        }"#;
        let task: Task = serde_json::from_str(json).unwrap();
        assert_eq!(task.mode, RuleMode::Enforce);
        assert_eq!(task.scope, MandateScope::NoTools);
        assert_eq!(task.policy_version, 1);
    }
}
