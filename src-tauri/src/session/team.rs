use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::session::schema::SessionPayload;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TeamTaskStatus {
    Pending,
    InProgress,
    Completed,
    Deleted,
}

impl TeamTaskStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            TeamTaskStatus::Pending => "pending",
            TeamTaskStatus::InProgress => "in_progress",
            TeamTaskStatus::Completed => "completed",
            TeamTaskStatus::Deleted => "deleted",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TeamTaskAction {
    Claim,
    Release,
    Edit,
    SetDependencies,
    Complete,
    Reopen,
    Reassign,
    Delete,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamTaskSnapshot {
    pub id: String,
    pub revision: u64,
    pub subject: String,
    pub description: String,
    pub status: TeamTaskStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_name: Option<String>,
    #[serde(default)]
    pub blocked_by: Vec<String>,
    #[serde(default)]
    pub write_scopes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamTaskView {
    pub id: String,
    pub revision: u64,
    pub subject: String,
    pub description: String,
    pub status: TeamTaskStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_name: Option<String>,
    #[serde(default)]
    pub blocked_by: Vec<String>,
    #[serde(default)]
    pub write_scopes: Vec<String>,
    pub ready: bool,
    #[serde(default)]
    pub write_scope_warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamView {
    pub enabled: bool,
    pub tasks: Vec<TeamTaskView>,
}

#[derive(Debug, Clone)]
pub struct TeamActor {
    pub session_id: String,
    pub name: String,
    pub is_lead: bool,
}

#[derive(Debug, Clone)]
pub struct CreateTeamTaskRequest {
    pub subject: String,
    pub description: String,
    pub blocked_by: Vec<String>,
    pub write_scopes: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct UpdateTeamTaskRequest {
    pub task_id: String,
    pub expected_revision: u64,
    pub action: TeamTaskAction,
    pub subject: Option<String>,
    pub description: Option<String>,
    pub blocked_by: Option<Vec<String>>,
    pub write_scopes: Option<Vec<String>>,
    /// Target assignee `(session_id, agent_name)` resolved by caller for `reassign`.
    pub owner: Option<(String, String)>,
}

#[derive(Debug, Clone)]
pub struct TeamState {
    pub mode_override: Option<bool>,
    pub default_enabled: bool,
    pub tasks: Vec<TeamTaskSnapshot>,
    index_by_id: HashMap<String, usize>,
    next_seq: u64,
}

impl TeamState {
    pub fn new(default_enabled: bool) -> Self {
        Self {
            mode_override: None,
            default_enabled,
            tasks: Vec::new(),
            index_by_id: HashMap::new(),
            next_seq: 1,
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.mode_override.unwrap_or(self.default_enabled)
    }

    pub fn apply_payload(&mut self, payload: &SessionPayload) {
        match payload {
            SessionPayload::TeamModeChange { enabled } => {
                self.mode_override = Some(*enabled);
            }
            SessionPayload::TeamTaskUpdate { task, .. } => {
                if let Some(num) = task
                    .id
                    .strip_prefix("task-")
                    .and_then(|s| s.parse::<u64>().ok())
                {
                    if num >= self.next_seq {
                        self.next_seq = num.saturating_add(1);
                    }
                }
                // Only apply non-stale snapshots: a branch switch may replay a path that carries an
                // older revision of a task already seen, and the CAS contract is revision-monotonic.
                if let Some(&idx) = self.index_by_id.get(&task.id) {
                    if task.revision >= self.tasks[idx].revision {
                        self.tasks[idx] = task.clone();
                    }
                } else {
                    let idx = self.tasks.len();
                    self.index_by_id.insert(task.id.clone(), idx);
                    self.tasks.push(task.clone());
                }
            }
            _ => {}
        }
    }

    pub fn rebuild<'a>(
        payloads: impl Iterator<Item = &'a SessionPayload>,
        default_enabled: bool,
    ) -> Self {
        let mut state = Self::new(default_enabled);
        for p in payloads {
            state.apply_payload(p);
        }
        state
    }

    pub fn to_view(&self) -> TeamView {
        let mut status_by_id: HashMap<&str, TeamTaskStatus> = HashMap::new();
        for t in &self.tasks {
            status_by_id.insert(t.id.as_str(), t.status);
        }

        let live_tasks: Vec<&TeamTaskSnapshot> = self
            .tasks
            .iter()
            .filter(|t| t.status != TeamTaskStatus::Deleted)
            .collect();

        let views = live_tasks
            .iter()
            .map(|task| project_task_view(task, &status_by_id, &live_tasks))
            .collect();

        TeamView {
            enabled: self.is_enabled(),
            tasks: views,
        }
    }

    /// Projects one task. A deleted task is still projected (with `ready: false`) so the `delete`
    /// transition can echo it back; callers that must reject deleted tasks check `status` themselves.
    pub fn get_task_view(&self, task_id: &str) -> Result<TeamTaskView, String> {
        let idx = self
            .index_by_id
            .get(task_id)
            .ok_or_else(|| format!("TEAM_TASK_NOT_FOUND: unknown task {task_id:?}"))?;
        let task = &self.tasks[*idx];
        let status_by_id: HashMap<&str, TeamTaskStatus> = self
            .tasks
            .iter()
            .map(|t| (t.id.as_str(), t.status))
            .collect();
        let live_tasks: Vec<&TeamTaskSnapshot> = self
            .tasks
            .iter()
            .filter(|t| t.status != TeamTaskStatus::Deleted)
            .collect();
        Ok(project_task_view(task, &status_by_id, &live_tasks))
    }

    pub fn prepare_create(&self, req: CreateTeamTaskRequest) -> Result<TeamTaskSnapshot, String> {
        let subject = validate_non_empty(&req.subject, "subject", 200)?;
        let description = validate_non_empty(&req.description, "description", 8000)?;
        let id = format!("task-{}", self.next_seq);
        let blocked_by = self.validate_dependencies(&req.blocked_by, Some(&id))?;
        let write_scopes = normalize_write_scopes(&req.write_scopes)?;

        let candidate = TeamTaskSnapshot {
            id,
            revision: 1,
            subject,
            description,
            status: TeamTaskStatus::Pending,
            owner_id: None,
            owner_name: None,
            blocked_by,
            write_scopes,
        };
        self.assert_acyclic(&candidate)?;
        Ok(candidate)
    }

    pub fn prepare_update(
        &self,
        actor: &TeamActor,
        req: UpdateTeamTaskRequest,
    ) -> Result<TeamTaskSnapshot, String> {
        let idx = self
            .index_by_id
            .get(&req.task_id)
            .ok_or_else(|| format!("TEAM_TASK_NOT_FOUND: unknown task {:?}", req.task_id))?;
        let current = &self.tasks[*idx];
        if current.status == TeamTaskStatus::Deleted {
            return Err(format!(
                "TEAM_TASK_NOT_FOUND: task {:?} was deleted",
                req.task_id
            ));
        }
        if current.revision != req.expected_revision {
            return Err(format!(
                "TEAM_REVISION_CONFLICT: task {:?} is at revision {}, not {}",
                req.task_id, current.revision, req.expected_revision
            ));
        }

        let authorize_owner_or_lead = || -> Result<(), String> {
            if actor.is_lead {
                return Ok(());
            }
            if current.owner_id.as_deref() == Some(actor.session_id.as_str()) {
                return Ok(());
            }
            Err(format!(
                "TEAM_UNAUTHORIZED: only the task owner or lead can perform {:?}",
                req.action
            ))
        };

        let mut next = current.clone();
        match req.action {
            TeamTaskAction::Claim => {
                if current.status != TeamTaskStatus::Pending || current.owner_id.is_some() {
                    return Err(
                        "TEAM_TASK_INVALID_TRANSITION: only an unowned pending task can be claimed"
                            .to_string(),
                    );
                }
                if !self.is_unblocked(current) {
                    return Err(format!(
                        "TEAM_TASK_BLOCKED: task {:?} is blocked",
                        current.id
                    ));
                }
                next.status = TeamTaskStatus::InProgress;
                next.owner_id = Some(actor.session_id.clone());
                next.owner_name = Some(actor.name.clone());
            }
            TeamTaskAction::Release => {
                authorize_owner_or_lead()?;
                if current.status != TeamTaskStatus::InProgress {
                    return Err(
                        "TEAM_TASK_INVALID_TRANSITION: only an in-progress task can be released"
                            .to_string(),
                    );
                }
                next.status = TeamTaskStatus::Pending;
                next.owner_id = None;
                next.owner_name = None;
            }
            TeamTaskAction::Edit => {
                if current.status == TeamTaskStatus::InProgress {
                    authorize_owner_or_lead()?;
                }
                if let Some(subj) = req.subject {
                    next.subject = validate_non_empty(&subj, "subject", 200)?;
                }
                if let Some(desc) = req.description {
                    next.description = validate_non_empty(&desc, "description", 8000)?;
                }
                if let Some(scopes) = req.write_scopes {
                    next.write_scopes = normalize_write_scopes(&scopes)?;
                }
            }
            TeamTaskAction::SetDependencies => {
                if current.status == TeamTaskStatus::InProgress {
                    authorize_owner_or_lead()?;
                }
                let deps = req.blocked_by.ok_or_else(|| {
                    "TEAM_INVALID_ARGUMENT: blocked_by is required for set_dependencies".to_string()
                })?;
                next.blocked_by = self.validate_dependencies(&deps, Some(&current.id))?;
            }
            TeamTaskAction::Complete => {
                authorize_owner_or_lead()?;
                if current.status != TeamTaskStatus::InProgress {
                    return Err(
                        "TEAM_TASK_INVALID_TRANSITION: only an in-progress task can complete"
                            .to_string(),
                    );
                }
                next.status = TeamTaskStatus::Completed;
            }
            TeamTaskAction::Reopen => {
                authorize_owner_or_lead()?;
                if current.status != TeamTaskStatus::Completed {
                    return Err(
                        "TEAM_TASK_INVALID_TRANSITION: only a completed task can reopen"
                            .to_string(),
                    );
                }
                next.status = TeamTaskStatus::Pending;
                next.owner_id = None;
                next.owner_name = None;
            }
            TeamTaskAction::Reassign => {
                if !actor.is_lead {
                    return Err(
                        "TEAM_LEAD_REQUIRED: only the team lead can reassign tasks".to_string()
                    );
                }
                if !matches!(
                    current.status,
                    TeamTaskStatus::Pending | TeamTaskStatus::InProgress
                ) {
                    return Err("TEAM_TASK_INVALID_TRANSITION: only a pending or in-progress task can be reassigned".to_string());
                }
                match req.owner {
                    None => {
                        next.status = TeamTaskStatus::Pending;
                        next.owner_id = None;
                        next.owner_name = None;
                    }
                    Some((owner_id, owner_name)) => {
                        if !self.is_unblocked(current) {
                            return Err(format!(
                                "TEAM_TASK_BLOCKED: task {:?} is blocked",
                                current.id
                            ));
                        }
                        next.status = TeamTaskStatus::InProgress;
                        next.owner_id = Some(owner_id);
                        next.owner_name = Some(owner_name);
                    }
                }
            }
            TeamTaskAction::Delete => {
                if current.status == TeamTaskStatus::InProgress {
                    authorize_owner_or_lead()?;
                }
                if let Some(dep) = self.tasks.iter().find(|t| {
                    t.status != TeamTaskStatus::Deleted
                        && t.id != current.id
                        && t.blocked_by.iter().any(|b| b == &current.id)
                }) {
                    return Err(format!(
                        "TEAM_TASK_HAS_DEPENDENTS: task {:?} still blocks {:?}",
                        current.id, dep.id
                    ));
                }
                next.status = TeamTaskStatus::Deleted;
            }
        }

        next.revision = current.revision.saturating_add(1);
        self.assert_acyclic(&next)?;
        Ok(next)
    }

    fn is_unblocked(&self, task: &TeamTaskSnapshot) -> bool {
        task.blocked_by.iter().all(|dep_id| {
            self.index_by_id
                .get(dep_id)
                .is_some_and(|&idx| self.tasks[idx].status == TeamTaskStatus::Completed)
        })
    }

    fn validate_dependencies(
        &self,
        raw: &[String],
        self_id: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let mut seen = HashSet::new();
        let mut out = Vec::with_capacity(raw.len());
        for dep in raw {
            let trimmed = dep.trim();
            if trimmed.is_empty() {
                return Err("TEAM_INVALID_ARGUMENT: blocker task id must not be empty".to_string());
            }
            if self_id == Some(trimmed) {
                return Err("TEAM_TASK_DEPENDENCY_CYCLE: a task cannot block itself".to_string());
            }
            if !seen.insert(trimmed.to_string()) {
                return Err(format!(
                    "TEAM_INVALID_ARGUMENT: duplicate blocker {trimmed:?}"
                ));
            }
            let Some(&idx) = self.index_by_id.get(trimmed) else {
                return Err(format!(
                    "TEAM_TASK_NOT_FOUND: blocker task {trimmed:?} not found"
                ));
            };
            if self.tasks[idx].status == TeamTaskStatus::Deleted {
                return Err(format!(
                    "TEAM_TASK_NOT_FOUND: blocker task {trimmed:?} was deleted"
                ));
            }
            out.push(trimmed.to_string());
        }
        Ok(out)
    }

    fn assert_acyclic(&self, candidate: &TeamTaskSnapshot) -> Result<(), String> {
        let mut adj: HashMap<&str, &[String]> = HashMap::new();
        for t in &self.tasks {
            if t.status != TeamTaskStatus::Deleted && t.id != candidate.id {
                adj.insert(t.id.as_str(), t.blocked_by.as_slice());
            }
        }
        if candidate.status != TeamTaskStatus::Deleted {
            adj.insert(candidate.id.as_str(), candidate.blocked_by.as_slice());
        }

        // Check whether candidate.id is reachable from any of its blockers.
        let mut stack: Vec<&str> = candidate.blocked_by.iter().map(String::as_str).collect();
        let mut visited: HashSet<&str> = HashSet::new();
        while let Some(cur) = stack.pop() {
            if cur == candidate.id {
                return Err(format!(
                    "TEAM_TASK_DEPENDENCY_CYCLE: setting dependencies on {:?} creates a cycle",
                    candidate.id
                ));
            }
            if !visited.insert(cur) {
                continue;
            }
            if let Some(next_deps) = adj.get(cur) {
                for dep in *next_deps {
                    stack.push(dep.as_str());
                }
            }
        }
        Ok(())
    }
}

fn validate_non_empty(raw: &str, field: &str, max_chars: usize) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("TEAM_INVALID_ARGUMENT: {field} must not be empty"));
    }
    if trimmed.chars().count() > max_chars {
        return Err(format!(
            "TEAM_INVALID_ARGUMENT: {field} exceeds maximum length of {max_chars} characters"
        ));
    }
    Ok(trimmed.to_string())
}

pub fn normalize_write_scope(raw: &str) -> Result<String, String> {
    let replaced = raw.trim().replace('\\', "/");
    if replaced.is_empty() {
        return Err("TEAM_INVALID_ARGUMENT: write scope must not be empty".to_string());
    }
    // Absolute POSIX path, or a Windows drive letter (`C:`); `a:b` style relative names stay valid.
    let bytes = replaced.as_bytes();
    let has_drive_letter = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if replaced.starts_with('/') || has_drive_letter {
        return Err(format!(
            "TEAM_INVALID_ARGUMENT: write scope {raw:?} must be workspace-relative"
        ));
    }
    let mut segments = Vec::new();
    for seg in replaced.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(format!(
                "TEAM_INVALID_ARGUMENT: write scope {raw:?} must not contain '..'"
            ));
        }
        segments.push(seg);
    }
    if segments.is_empty() {
        return Err(format!(
            "TEAM_INVALID_ARGUMENT: write scope {raw:?} must target a workspace file or directory"
        ));
    }
    Ok(segments.join("/"))
}

fn normalize_write_scopes(raw: &[String]) -> Result<Vec<String>, String> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(raw.len());
    for item in raw {
        let norm = normalize_write_scope(item)?;
        if seen.insert(norm.clone()) {
            out.push(norm);
        }
    }
    Ok(out)
}

pub(crate) fn scopes_overlap(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    let a_prefix = a.strip_prefix(b).is_some_and(|rest| rest.starts_with('/'));
    let b_prefix = b.strip_prefix(a).is_some_and(|rest| rest.starts_with('/'));
    a_prefix || b_prefix
}

fn project_task_view(
    task: &TeamTaskSnapshot,
    status_by_id: &HashMap<&str, TeamTaskStatus>,
    live_tasks: &[&TeamTaskSnapshot],
) -> TeamTaskView {
    let unblocked = task
        .blocked_by
        .iter()
        .all(|dep| status_by_id.get(dep.as_str()) == Some(&TeamTaskStatus::Completed));
    let ready = task.status == TeamTaskStatus::Pending && task.owner_id.is_none() && unblocked;

    let mut warnings = Vec::new();
    if task.status != TeamTaskStatus::Completed && !task.write_scopes.is_empty() {
        let mut seen = HashSet::new();
        for other in live_tasks {
            if other.id == task.id
                || other.status == TeamTaskStatus::Completed
                || other.write_scopes.is_empty()
            {
                continue;
            }
            for s in &task.write_scopes {
                for os in &other.write_scopes {
                    if scopes_overlap(s, os) {
                        let msg = format!(
                            "Overlaps with {} ({})",
                            other.id,
                            other.owner_name.as_deref().unwrap_or(os.as_str())
                        );
                        if seen.insert(msg.clone()) {
                            warnings.push(msg);
                        }
                    }
                }
            }
        }
    }

    TeamTaskView {
        id: task.id.clone(),
        revision: task.revision,
        subject: task.subject.clone(),
        description: task.description.clone(),
        status: task.status,
        owner_id: task.owner_id.clone(),
        owner_name: task.owner_name.clone(),
        blocked_by: task.blocked_by.clone(),
        write_scopes: task.write_scopes.clone(),
        ready,
        write_scope_warnings: warnings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lead() -> TeamActor {
        TeamActor {
            session_id: "root-1".to_string(),
            name: "lead".to_string(),
            is_lead: true,
        }
    }

    fn worker(id: &str, name: &str) -> TeamActor {
        TeamActor {
            session_id: id.to_string(),
            name: name.to_string(),
            is_lead: false,
        }
    }

    #[test]
    fn test_team_task_dag_cas_and_write_scope_warnings() {
        let mut state = TeamState::new(true);
        assert!(state.is_enabled());

        let t1 = state
            .prepare_create(CreateTeamTaskRequest {
                subject: "Build backend API".to_string(),
                description: "Implement endpoints".to_string(),
                blocked_by: vec![],
                write_scopes: vec!["./src-tauri/src/agent/".to_string()],
            })
            .unwrap();
        assert_eq!(t1.id, "task-1");
        assert_eq!(t1.write_scopes, vec!["src-tauri/src/agent"]);
        state.apply_payload(&SessionPayload::TeamTaskUpdate {
            task: t1,
            completion: None,
        });

        let t2 = state
            .prepare_create(CreateTeamTaskRequest {
                subject: "Add runner integration".to_string(),
                description: "Wire runner dispatch".to_string(),
                blocked_by: vec!["task-1".to_string()],
                write_scopes: vec!["src-tauri\\src\\agent\\runner.rs".to_string()],
            })
            .unwrap();
        assert_eq!(t2.id, "task-2");
        state.apply_payload(&SessionPayload::TeamTaskUpdate {
            task: t2,
            completion: None,
        });

        let view = state.to_view();
        assert_eq!(view.tasks.len(), 2);
        assert!(view.tasks[0].ready);
        assert!(!view.tasks[1].ready);
        assert!(!view.tasks[0].write_scope_warnings.is_empty());
        assert!(!view.tasks[1].write_scope_warnings.is_empty());

        // Worker cannot claim blocked task-2 yet
        let err = state
            .prepare_update(
                &worker("c1", "backend"),
                UpdateTeamTaskRequest {
                    task_id: "task-2".to_string(),
                    expected_revision: 1,
                    action: TeamTaskAction::Claim,
                    subject: None,
                    description: None,
                    blocked_by: None,
                    write_scopes: None,
                    owner: None,
                },
            )
            .unwrap_err();
        assert!(err.contains("TEAM_TASK_BLOCKED"));

        // Worker claims task-1; stale revision fails CAS
        let claimed = state
            .prepare_update(
                &worker("c1", "backend"),
                UpdateTeamTaskRequest {
                    task_id: "task-1".to_string(),
                    expected_revision: 1,
                    action: TeamTaskAction::Claim,
                    subject: None,
                    description: None,
                    blocked_by: None,
                    write_scopes: None,
                    owner: None,
                },
            )
            .unwrap();
        assert_eq!(claimed.revision, 2);
        assert_eq!(claimed.status, TeamTaskStatus::InProgress);
        assert_eq!(claimed.owner_name.as_deref(), Some("backend"));
        state.apply_payload(&SessionPayload::TeamTaskUpdate {
            task: claimed,
            completion: None,
        });

        let conflict = state
            .prepare_update(
                &worker("c2", "frontend"),
                UpdateTeamTaskRequest {
                    task_id: "task-1".to_string(),
                    expected_revision: 1,
                    action: TeamTaskAction::Claim,
                    subject: None,
                    description: None,
                    blocked_by: None,
                    write_scopes: None,
                    owner: None,
                },
            )
            .unwrap_err();
        assert!(conflict.contains("TEAM_REVISION_CONFLICT"));

        // Other worker cannot complete c1's task; c1 completes it -> task-2 becomes ready
        let unauth = state
            .prepare_update(
                &worker("c2", "frontend"),
                UpdateTeamTaskRequest {
                    task_id: "task-1".to_string(),
                    expected_revision: 2,
                    action: TeamTaskAction::Complete,
                    subject: None,
                    description: None,
                    blocked_by: None,
                    write_scopes: None,
                    owner: None,
                },
            )
            .unwrap_err();
        assert!(unauth.contains("TEAM_UNAUTHORIZED"));

        let done1 = state
            .prepare_update(
                &worker("c1", "backend"),
                UpdateTeamTaskRequest {
                    task_id: "task-1".to_string(),
                    expected_revision: 2,
                    action: TeamTaskAction::Complete,
                    subject: None,
                    description: None,
                    blocked_by: None,
                    write_scopes: None,
                    owner: None,
                },
            )
            .unwrap();
        state.apply_payload(&SessionPayload::TeamTaskUpdate {
            task: done1,
            completion: None,
        });

        let view2 = state.to_view();
        assert!(view2.tasks[1].ready);
        assert!(view2.tasks[1].write_scope_warnings.is_empty());

        // Cycle rejection: task-1 cannot depend on task-2
        let cycle_err = state
            .prepare_update(
                &lead(),
                UpdateTeamTaskRequest {
                    task_id: "task-1".to_string(),
                    expected_revision: 3,
                    action: TeamTaskAction::SetDependencies,
                    subject: None,
                    description: None,
                    blocked_by: Some(vec!["task-2".to_string()]),
                    write_scopes: None,
                    owner: None,
                },
            )
            .unwrap_err();
        assert!(cycle_err.contains("TEAM_TASK_DEPENDENCY_CYCLE"));

        // Reassign requires lead
        let lead_only = state
            .prepare_update(
                &worker("c1", "backend"),
                UpdateTeamTaskRequest {
                    task_id: "task-2".to_string(),
                    expected_revision: 1,
                    action: TeamTaskAction::Reassign,
                    subject: None,
                    description: None,
                    blocked_by: None,
                    write_scopes: None,
                    owner: Some(("c2".to_string(), "frontend".to_string())),
                },
            )
            .unwrap_err();
        assert!(lead_only.contains("TEAM_LEAD_REQUIRED"));

        let reassigned = state
            .prepare_update(
                &lead(),
                UpdateTeamTaskRequest {
                    task_id: "task-2".to_string(),
                    expected_revision: 1,
                    action: TeamTaskAction::Reassign,
                    subject: None,
                    description: None,
                    blocked_by: None,
                    write_scopes: None,
                    owner: Some(("c2".to_string(), "frontend".to_string())),
                },
            )
            .unwrap();
        assert_eq!(reassigned.status, TeamTaskStatus::InProgress);
        assert_eq!(reassigned.owner_name.as_deref(), Some("frontend"));

        // Write scope rejection for unsafe paths
        assert!(normalize_write_scope("/etc/passwd").is_err());
        assert!(normalize_write_scope("../secret").is_err());
        assert!(normalize_write_scope("C:\\Windows").is_err());
        assert!(normalize_write_scope("c:/temp").is_err());
        assert!(normalize_write_scope(".").is_err());
    }

    #[test]
    fn test_team_replay_ignores_stale_revision() {
        let mut state = TeamState::new(true);
        let t1 = state
            .prepare_create(CreateTeamTaskRequest {
                subject: "t".to_string(),
                description: "d".to_string(),
                blocked_by: vec![],
                write_scopes: vec![],
            })
            .unwrap();
        state.apply_payload(&SessionPayload::TeamTaskUpdate {
            task: t1.clone(),
            completion: None,
        });

        let claimed = state
            .prepare_update(
                &worker("c1", "backend"),
                UpdateTeamTaskRequest {
                    task_id: "task-1".to_string(),
                    expected_revision: 1,
                    action: TeamTaskAction::Claim,
                    subject: None,
                    description: None,
                    blocked_by: None,
                    write_scopes: None,
                    owner: None,
                },
            )
            .unwrap();
        state.apply_payload(&SessionPayload::TeamTaskUpdate {
            completion: None,
            task: claimed.clone(),
        });
        assert_eq!(state.tasks[0].revision, 2);

        // Replaying an older snapshot of the same task must not roll the state back.
        state.apply_payload(&SessionPayload::TeamTaskUpdate {
            task: t1,
            completion: None,
        });
        assert_eq!(state.tasks[0].revision, 2);
        assert_eq!(state.tasks[0].status, TeamTaskStatus::InProgress);
    }
}
