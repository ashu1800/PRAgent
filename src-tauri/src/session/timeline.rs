use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};

use crate::session::schema::SessionPayload;

pub const MINUTE_MS: i64 = 60_000;
pub const HISTORY_MS: i64 = 7 * 24 * 60 * MINUTE_MS;
pub const CONTROL_WAIT_MS: i64 = 2 * MINUTE_MS;
pub const MAX_ANNOTATIONS: usize = 512;
pub const DEFAULT_MAX_TASKS: usize = 500;
pub const DEFAULT_MAX_TREES: usize = 30;
pub const DEFAULT_REMINDER_ITERATIONS: u32 = 24;
pub const DEFAULT_INTERVAL_MS: u64 = 15 * 60_000;
pub const DEFAULT_ROLLUP_FACTORS: &[f64] = &[4.0, 4.0];
pub const CHECKPOINT_BYTES: usize = 2 * 1024 * 1024;
pub const DEFAULT_TASK_PROMPT: &str = "Use short, outcome-based titles. Break deliverables into checkable child actions. State the result or blocker in note. Use details for evidence, limits, and the effect on the goal. Explain unfamiliar names and what meaningful measurements show. Include counts only when they answer the user's question.";
pub const DEFAULT_SUMMARY_PROMPT: &str = "Focus on what changed and why it matters to the user's goal. Lead with a concrete result or finding. Add useful evidence, consequences, and remaining gaps when the record supports them.";

pub const REPORT_STYLE: &str = r#"Write a report only. Use ASD-STE100 clarity principles in the required language: plain words, active voice, and self-contained sentences. Name the affected capability or problem, the result, and its impact on the goal. Distinguish verified outcomes, findings from inspection, claims, and plans. Use only supported facts.
State what the work found or changed. For example, write "Import can erase saved notes without confirmation." Give counts only when they answer the user's question, and explain what they measure. Use names a reader can understand without the conversation. Omit internal identifiers, jargon, metaphors, and irrelevant implementation details.
Return only JSON: {"progress":["<result and impact>","<evidence>","<remaining gap or decided next step>"],"uncertainties":[],"userActions":[]}. Use 1–4 progress items, normally 3–4 when supported. Make the first item a standalone preview. Use later items for evidence, limits, or a decided next step. Preserve distinct findings in rollups and merge repeated results.
Each item is plain text on one line, at most 320 characters, or 160 for Chinese or Japanese. List up to two evidenced unresolved decisions in uncertainties. Label recommendations as proposals. List up to two useful actions the user can take in parallel now in userActions. Omit routine approvals and the agent's own work. Use empty arrays for groups with no applicable items."#;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TaskStatus {
    Pending,
    Active,
    Paused,
    Blocked,
    Done,
    Retired,
}

impl TaskStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            TaskStatus::Pending => "pending",
            TaskStatus::Active => "active",
            TaskStatus::Paused => "paused",
            TaskStatus::Blocked => "blocked",
            TaskStatus::Done => "done",
            TaskStatus::Retired => "retired",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
pub enum Priority {
    P0,
    P1,
    P2,
    P3,
}

impl Priority {
    pub fn as_str(&self) -> &'static str {
        match self {
            Priority::P0 => "P0",
            Priority::P1 => "P1",
            Priority::P2 => "P2",
            Priority::P3 => "P3",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum TaskMode {
    #[default]
    Serial,
    Parallel,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskRevision {
    pub parent: Option<String>,
    pub title: String,
    pub description: String,
    pub status: TaskStatus,
    pub progress: f64,
    pub done: [f64; 2],
    pub weight: f64,
    pub note: String,
    pub details: String,
    pub priority: Option<Priority>,
    pub at: i64,
    pub previous_progress: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TimelineTask {
    pub id: String,
    pub parent: Option<String>,
    pub title: String,
    pub description: String,
    pub status: TaskStatus,
    pub done: [f64; 2],
    pub time_share: f64,
    pub remaining: Option<f64>,
    #[serde(default)]
    pub mode: TaskMode,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub details: String,
    #[serde(default)]
    pub priority: Option<Priority>,
    #[serde(default)]
    pub history: Vec<TaskRevision>,
    pub created_at: i64,
    pub updated_at: i64,
}

fn deserialize_double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TimelineTaskPatch {
    pub id: String,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub parent: Option<Option<String>>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub status: Option<TaskStatus>,
    pub done: Option<[f64; 2]>,
    #[serde(alias = "weight")]
    pub time_share: Option<f64>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub remaining: Option<Option<f64>>,
    pub mode: Option<TaskMode>,
    pub note: Option<String>,
    pub details: Option<String>,
    pub subtree: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TimelineTree {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub tasks: Vec<TimelineTask>,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_task_update: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskReceiptItem {
    pub id: String,
    pub title: String,
    pub note: String,
    pub status: TaskStatus,
    pub before: f64,
    pub after: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskReceipt {
    pub version: u8,
    pub tree: String,
    pub title: String,
    pub branch: Option<String>,
    pub at: i64,
    pub previous_at: Option<i64>,
    pub before: f64,
    pub after: f64,
    pub total: usize,
    pub tasks: Vec<TaskReceiptItem>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_task_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum AnnotationTarget {
    Tree { tree: String },
    Task { tree: String, task: String },
    Report { report: String },
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ControlAction {
    Pause,
    Resume,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ControlDelivery {
    Sending,
    Accepted,
    Unknown,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ControlOutcomeStatus {
    Applied,
    Completed,
    Unavailable,
    Answered,
    Superseded,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ControlOutcome {
    pub status: ControlOutcomeStatus,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationControl {
    pub action: ControlAction,
    pub delivery: ControlDelivery,
    pub outcome: Option<ControlOutcome>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationReply {
    pub text: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TimelineAnnotation {
    pub id: String,
    pub target: AnnotationTarget,
    pub text: String,
    pub created_at: i64,
    pub reply: Option<AnnotationReply>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub control: Option<AnnotationControl>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReportSummary {
    pub progress: Vec<String>,
    #[serde(default)]
    pub uncertainties: Vec<String>,
    #[serde(default)]
    pub user_actions: Vec<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ReportSource {
    Model,
    NoActivity,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IntervalReport {
    pub id: String,
    pub level: u8,
    pub start: i64,
    pub end: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    pub policy: String,
    #[serde(default)]
    pub children: Vec<String>,
    pub source: ReportSource,
    pub tool_count: u64,
    pub covered: u64,
    pub context_seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ranges: Option<Vec<[i64; 2]>>,
    pub summary: ReportSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct TimelineActivity {
    pub start: i64,
    pub older_work_ms: i64,
    #[serde(default)]
    pub ranges: Vec<[i64; 2]>,
    pub open: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct TimelineView {
    #[serde(default)]
    pub trees: Vec<TimelineTree>,
    #[serde(default)]
    pub annotations: Vec<TimelineAnnotation>,
    pub active_tree_id: Option<String>,
    #[serde(default)]
    pub reports: Vec<IntervalReport>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct TimelineState {
    pub session_id: String,
    pub has_turn: bool,
    pub tool_count: u64,
    pub covered: u64,
    pub last_report_end: i64,
    pub activity: TimelineActivity,
    pub view: TimelineView,
}

#[derive(Debug, Clone)]
pub struct TaskMeasure {
    pub progress: f64,
    pub remaining: Option<f64>,
    pub status: TaskStatus,
}

pub fn new_id(kind: &str, seed: Option<&str>) -> String {
    let hex = match seed {
        Some(s) => {
            let mut hasher = Sha256::new();
            hasher.update(s.as_bytes());
            format!("{:x}", hasher.finalize())
        }
        None => uuid::Uuid::new_v4().to_string().replace('-', ""),
    };
    format!("{kind}-{}", &hex[..16])
}

pub fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    s.chars().take(max_chars).collect()
}

/// First sentence of `details`: cut at the first `.`/`!`/`?`/`。`/`！`/`？` or line break.
/// Returns `None` when nothing but punctuation precedes the cut, so an accidental fallback
/// never produces a `note` that is empty or punctuation-only.
pub fn first_sentence(s: &str) -> Option<&str> {
    let trimmed = s.trim();
    let cut = trimmed
        .char_indices()
        .find(|(_, c)| matches!(c, '.' | '!' | '?' | '。' | '！' | '？' | '\n' | ';'))
        .map(|(i, _)| i)
        .unwrap_or(trimmed.len());
    let head = trimmed[..cut].trim();
    if head.is_empty() {
        None
    } else {
        Some(head)
    }
}

pub fn validate_id(raw: &str, label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 80 {
        return Err(format!("{label} must be 1–80 characters."));
    }
    Ok(trimmed.to_string())
}

pub fn measure_all(tasks: &[TimelineTask]) -> HashMap<Option<String>, TaskMeasure> {
    let mut children: HashMap<Option<String>, Vec<&TimelineTask>> = HashMap::new();
    for task in tasks {
        if task.status == TaskStatus::Retired {
            continue;
        }
        children.entry(task.parent.clone()).or_default().push(task);
    }

    fn visit(
        id: Option<String>,
        mode: TaskMode,
        children: &HashMap<Option<String>, Vec<&TimelineTask>>,
        result: &mut HashMap<Option<String>, TaskMeasure>,
    ) -> Option<TaskMeasure> {
        let rows = children.get(&id)?;
        let mut values = Vec::with_capacity(rows.len());
        for task in rows {
            let measure =
                visit(Some(task.id.clone()), task.mode, children, result).unwrap_or_else(|| {
                    let progress = if task.status == TaskStatus::Done {
                        1.0
                    } else {
                        (task.done[0] / task.done[1]).clamp(0.0, 1.0)
                    };
                    let remaining = if task.status == TaskStatus::Done {
                        Some(0.0)
                    } else {
                        task.remaining
                    };
                    TaskMeasure {
                        progress,
                        remaining,
                        status: task.status,
                    }
                });
            result.insert(Some(task.id.clone()), measure.clone());
            values.push((*task, measure));
        }

        let largest = rows
            .iter()
            .map(|t| t.time_share)
            .fold(0.0_f64, f64::max)
            .max(f64::MIN_POSITIVE);
        let total: f64 = values.iter().map(|(t, _)| t.time_share / largest).sum();
        let status = if values.iter().all(|(_, m)| m.status == TaskStatus::Done) {
            TaskStatus::Done
        } else if values.iter().any(|(_, m)| m.status == TaskStatus::Active) {
            TaskStatus::Active
        } else if values.iter().any(|(_, m)| m.status == TaskStatus::Blocked) {
            TaskStatus::Blocked
        } else if values.iter().any(|(_, m)| m.status == TaskStatus::Paused) {
            TaskStatus::Paused
        } else {
            TaskStatus::Pending
        };

        let progress = if status == TaskStatus::Done {
            1.0
        } else if total <= 0.0 {
            0.0
        } else {
            let weighted: f64 = values
                .iter()
                .map(|(t, m)| (t.time_share / largest) * m.progress)
                .sum();
            (weighted / total).min(0.9999)
        };

        let remaining = if values.iter().any(|(_, m)| m.remaining.is_none()) {
            None
        } else if mode == TaskMode::Parallel {
            Some(
                values
                    .iter()
                    .filter_map(|(_, m)| m.remaining)
                    .fold(0.0_f64, f64::max),
            )
        } else {
            Some(values.iter().filter_map(|(_, m)| m.remaining).sum())
        };

        let out = TaskMeasure {
            progress,
            remaining,
            status,
        };
        result.insert(id, out.clone());
        Some(out)
    }

    let mut result = HashMap::new();
    visit(None, TaskMode::Serial, &children, &mut result);
    result
}

pub fn priorities_of(tasks: &[TimelineTask]) -> HashMap<String, Option<Priority>> {
    let by_id: HashMap<&str, &TimelineTask> = tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    let mut result: HashMap<String, Option<Priority>> = HashMap::new();

    fn visit(
        task: &TimelineTask,
        by_id: &HashMap<&str, &TimelineTask>,
        result: &mut HashMap<String, Option<Priority>>,
        visiting: &mut HashSet<String>,
    ) -> Option<Priority> {
        if let Some(&cached) = result.get(&task.id) {
            return cached;
        }
        if !visiting.insert(task.id.clone()) {
            return task.priority;
        }
        let p = match task.priority {
            Some(explicit) => Some(explicit),
            None => task
                .parent
                .as_deref()
                .and_then(|pid| by_id.get(pid))
                .and_then(|parent| visit(parent, by_id, result, visiting)),
        };
        visiting.remove(&task.id);
        result.insert(task.id.clone(), p);
        p
    }

    let mut visiting = HashSet::new();
    for task in tasks {
        visit(task, &by_id, &mut result, &mut visiting);
    }
    result
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrioritizedTaskItem {
    pub tree: String,
    pub task: String,
    pub title: String,
    pub priority: Priority,
    pub status: TaskStatus,
}

pub fn prioritized_tasks(trees: &[TimelineTree], limit: usize) -> Vec<PrioritizedTaskItem> {
    let mut items = Vec::new();
    for tree in trees {
        let prios = priorities_of(&tree.tasks);
        let parents: HashSet<&str> = tree
            .tasks
            .iter()
            .filter(|t| t.status != TaskStatus::Retired)
            .filter_map(|t| t.parent.as_deref())
            .collect();
        for task in &tree.tasks {
            if !parents.contains(task.id.as_str())
                && matches!(task.status, TaskStatus::Active | TaskStatus::Pending)
            {
                if let Some(Some(prio)) = prios.get(&task.id).copied() {
                    items.push(PrioritizedTaskItem {
                        tree: tree.id.clone(),
                        task: task.id.clone(),
                        title: task.title.clone(),
                        priority: prio,
                        status: task.status,
                    });
                }
            }
        }
    }
    items.sort_by_key(|a| a.priority);
    items.truncate(limit);
    items
}

fn descendant_leaves_hint(
    order: &[String],
    tasks: &HashMap<String, TimelineTask>,
    group_id: &str,
) -> String {
    let mut leaves: Vec<String> = Vec::new();
    for cid in order {
        let candidate = &tasks[cid];
        if candidate.status == TaskStatus::Retired {
            continue;
        }
        let mut is_descendant = false;
        let mut cur = candidate.parent.as_deref();
        while let Some(pid) = cur {
            if pid == group_id {
                is_descendant = true;
                break;
            }
            cur = tasks.get(pid).and_then(|t| t.parent.as_deref());
        }
        if !is_descendant {
            continue;
        }
        let has_children = order.iter().any(|other_id| {
            let other = &tasks[other_id];
            other.parent.as_deref() == Some(cid.as_str()) && other.status != TaskStatus::Retired
        });
        if !has_children {
            leaves.push(format!("{} [{}]", candidate.id, candidate.status.as_str()));
        }
    }
    const MAX_LISTED: usize = 8;
    if leaves.len() > MAX_LISTED {
        let extra = leaves.len() - MAX_LISTED;
        format!("{} (+{extra} more)", leaves[..MAX_LISTED].join(", "))
    } else if leaves.is_empty() {
        "none".to_string()
    } else {
        leaves.join(", ")
    }
}

pub fn patch_tasks(
    previous: &[TimelineTask],
    patches: &[TimelineTaskPatch],
    at: i64,
    limit: usize,
    is_checkpoint: bool,
) -> Result<Vec<TimelineTask>, String> {
    if patches.is_empty() {
        return Err("Task batch cannot be empty.".to_string());
    }
    if patches.len() > limit {
        return Err(format!("Task batch exceeds limit of {limit}."));
    }

    let mut order: Vec<String> = previous.iter().map(|t| t.id.clone()).collect();
    let mut tasks: HashMap<String, TimelineTask> = previous
        .iter()
        .cloned()
        .map(|t| (t.id.clone(), t))
        .collect();
    let mut seen = HashSet::new();
    let mut pending_note_checks: Vec<(String, Option<&'static str>)> = Vec::new();

    for patch in patches {
        let id = validate_id(&patch.id, "task id")?;
        if patch.subtree == Some(true) && patch.status != Some(TaskStatus::Retired) {
            return Err(
                "subtree:true requires status:\"retired\" and a note to retire the branch."
                    .to_string(),
            );
        }
        if !seen.insert(id.clone()) {
            return Err(format!(
                "Batch rejected, no tasks were modified: task '{id}' appears more than once in this batch. Merge the changes into a single entry for '{id}' and retry."
            ));
        }

        let before = tasks.get(&id).cloned();
        let done = patch
            .done
            .or_else(|| before.as_ref().map(|b| b.done))
            .unwrap_or([0.0, 1.0]);
        if !done[0].is_finite() || !done[1].is_finite() || done[0] < 0.0 || done[1] <= 0.0 {
            return Err(format!(
                "Batch rejected, no tasks were modified: task '{id}' has invalid done units [{}, {}].",
                done[0], done[1]
            ));
        }
        if done[0] > done[1] {
            return Err(format!(
                "Batch rejected, no tasks were modified: task '{id}' completed units ({}) cannot exceed total units ({}).",
                done[0], done[1]
            ));
        }

        let status = match patch.status {
            Some(s) => s,
            None => {
                if patch.done.is_none() {
                    before
                        .as_ref()
                        .map(|b| b.status)
                        .unwrap_or(TaskStatus::Pending)
                } else if (done[0] - done[1]).abs() < f64::EPSILON || done[0] >= done[1] {
                    TaskStatus::Done
                } else if done[0] > 0.0 {
                    TaskStatus::Active
                } else {
                    TaskStatus::Pending
                }
            }
        };

        // `note` is the short summary every state change must carry. Models routinely put that
        // summary in `details` instead, so when `note` is missing fall back to the first sentence
        // of `details` (capped at the note limit) rather than rejecting the write.
        let derived_note: Option<String> = match patch.note.as_deref().map(str::trim) {
            Some(n) if !n.is_empty() => None,
            _ => patch
                .details
                .as_deref()
                .and_then(first_sentence)
                .map(|s| truncate_chars(s, 400)),
        };
        let effective_note = patch.note.as_deref().or(derived_note.as_deref());

        let note_empty = effective_note.map(str::trim).is_none_or(|s| s.is_empty());
        if let Some(prev_task) = before.as_ref() {
            let state_field_changed = (patch.status.is_some() && status != prev_task.status)
                || (patch.done.is_some() && done != prev_task.done)
                || matches!(
                    &patch.parent,
                    Some(next_parent) if next_parent.as_deref() != prev_task.parent.as_deref()
                )
                || patch
                    .time_share
                    .is_some_and(|w| (w - prev_task.time_share).abs() > f64::EPSILON)
                || patch.remaining.is_some_and(|r| r != prev_task.remaining);

            if note_empty {
                if !is_checkpoint
                    && matches!(
                        status,
                        TaskStatus::Blocked | TaskStatus::Paused | TaskStatus::Retired
                    )
                    && prev_task.status != status
                {
                    pending_note_checks.push((id.clone(), Some(status.as_str())));
                } else if state_field_changed {
                    pending_note_checks.push((id.clone(), None));
                }
            }
        }

        if before
            .as_ref()
            .is_some_and(|b| b.status == TaskStatus::Retired)
            && patch.status.is_none()
        {
            return Err(
                "Restoring a retired task requires an explicit `status` field (e.g. `pending` or `active`)."
                    .to_string(),
            );
        }

        let title = match patch.title.as_deref() {
            Some(t) => {
                let trimmed = t.trim();
                if trimmed.is_empty() || trimmed.chars().count() > 120 {
                    return Err(format!(
                        "Task '{id}' `title` must be non-empty and at most 120 characters."
                    ));
                }
                trimmed.to_string()
            }
            None => before
                .as_ref()
                .map(|b| b.title.clone())
                .ok_or_else(|| {
                    format!(
                        "New task '{id}' is missing required `title` field (1–120 chars; `description` alone does not replace `title`)."
                    )
                })?,
        };

        let description = match patch.description.as_deref() {
            Some(d) => {
                if d.chars().count() > 320 {
                    return Err(format!("Task {id} description exceeds 320 characters."));
                }
                d.to_string()
            }
            None => before
                .as_ref()
                .map(|b| b.description.clone())
                .unwrap_or_default(),
        };

        let parent = match &patch.parent {
            None => before.as_ref().and_then(|b| b.parent.clone()),
            Some(None) => None,
            Some(Some(p)) => Some(validate_id(p, "parent id")?),
        };

        let time_share = patch
            .time_share
            .or_else(|| before.as_ref().map(|b| b.time_share))
            .unwrap_or(1.0);
        if !time_share.is_finite() || time_share <= 0.0 {
            return Err(format!("Task {id} weight must be a positive number."));
        }

        let remaining = if status == TaskStatus::Done {
            if let Some(Some(r)) = patch.remaining {
                if r != 0.0 {
                    return Err("Done tasks have no remaining work.".to_string());
                }
            }
            Some(0.0)
        } else {
            match patch.remaining {
                None => before.as_ref().and_then(|b| b.remaining),
                Some(r) => {
                    if let Some(rv) = r {
                        if !rv.is_finite() || rv < 0.0 {
                            return Err(format!("Task {id} remaining must be non-negative."));
                        }
                    }
                    r
                }
            }
        };

        let final_done = if status == TaskStatus::Done {
            [done[1], done[1]]
        } else {
            done
        };
        if status == TaskStatus::Pending && final_done[0] != 0.0 {
            return Err("Pending tasks cannot have completed units.".to_string());
        }

        let note = match effective_note {
            Some(n) => {
                if n.chars().count() > 400 {
                    return Err(format!("Task {id} note exceeds 400 characters."));
                }
                n.to_string()
            }
            None => before.as_ref().map(|b| b.note.clone()).unwrap_or_default(),
        };

        let details = match patch.details.as_deref() {
            Some(d) => {
                if d.chars().count() > 4000 {
                    return Err(format!("Task {id} details exceed 4000 characters."));
                }
                d.to_string()
            }
            None => before
                .as_ref()
                .map(|b| b.details.clone())
                .unwrap_or_default(),
        };

        let mode = patch
            .mode
            .or_else(|| before.as_ref().map(|b| b.mode))
            .unwrap_or(TaskMode::Serial);

        if before.is_none() {
            order.push(id.clone());
        }

        tasks.insert(
            id.clone(),
            TimelineTask {
                id,
                parent,
                title,
                description,
                status,
                done: final_done,
                time_share,
                remaining,
                mode,
                note,
                details,
                priority: before.as_ref().and_then(|b| b.priority),
                history: before
                    .as_ref()
                    .map(|b| b.history.clone())
                    .unwrap_or_default(),
                created_at: before.as_ref().map(|b| b.created_at).unwrap_or(at),
                updated_at: at,
            },
        );
    }

    if tasks.len() > limit {
        return Err(format!("At most {limit} tasks per tree."));
    }

    // Validate parents & detect cycles
    for id in &order {
        let task = &tasks[id];
        let mut ancestors = HashSet::new();
        ancestors.insert(task.id.clone());
        let mut cur_parent = task.parent.clone();
        while let Some(pid) = cur_parent {
            if !ancestors.insert(pid.clone()) {
                return Err(format!(
                    "Batch rejected, no tasks were modified: setting parent of '{id}' to '{pid}' would create a cycle (a task cannot be nested under its own descendant)."
                ));
            }
            let parent_task = tasks.get(&pid).ok_or_else(|| {
                format!("Batch rejected, no tasks were modified: task '{id}' references unknown parent '{pid}'.")
            })?;
            cur_parent = parent_task.parent.clone();
        }
    }

    // Subtree retirement propagation
    for patch in patches {
        if patch.status != Some(TaskStatus::Retired) || patch.subtree != Some(true) {
            continue;
        }
        let target_id = patch.id.trim();
        let mut to_retire = Vec::new();
        for id in &order {
            let mut cur = tasks[id].parent.clone();
            while let Some(pid) = cur {
                if pid == target_id {
                    to_retire.push(id.clone());
                    break;
                }
                cur = tasks.get(&pid).and_then(|t| t.parent.clone());
            }
        }
        for rid in to_retire {
            if let Some(t) = tasks.get_mut(&rid) {
                t.status = TaskStatus::Retired;
                t.updated_at = at;
            }
        }
    }

    // Validate non-retired parents & group invariants before leaf `note` checks so
    // forbidden group state updates report the structural mistake instead of asking
    // the caller to add a `note` to a disallowed edit.
    let patch_by_id: HashMap<&str, &TimelineTaskPatch> =
        patches.iter().map(|p| (p.id.trim(), p)).collect();
    let mut batch_errors: Vec<String> = Vec::new();
    let mut group_ids: HashSet<String> = HashSet::new();
    for id in &order {
        let task = &tasks[id];
        if task.status == TaskStatus::Retired {
            continue;
        }
        if let Some(pid) = &task.parent {
            if tasks
                .get(pid)
                .is_some_and(|p| p.status == TaskStatus::Retired)
            {
                return Err("Retire the subtree or move its children.".to_string());
            }
        }
        let has_active_children = order.iter().any(|cid| {
            let c = &tasks[cid];
            c.parent.as_deref() == Some(id.as_str()) && c.status != TaskStatus::Retired
        });
        if has_active_children {
            group_ids.insert(id.clone());
            if let Some(p) = patch_by_id.get(id.as_str()) {
                if p.done.is_some() || p.remaining.is_some() || p.status.is_some() {
                    let leaves_hint = descendant_leaves_hint(&order, &tasks, id);
                    batch_errors.push(format!(
                        "group '{id}' derives progress and status from its children—omit status/done/remaining on '{id}' (or pass status=\"retired\" with subtree=true to drop the branch), and update its leaves instead: {leaves_hint}."
                    ));
                }
            }
            if let Some(t) = tasks.get_mut(id) {
                t.done = [0.0, 1.0];
                t.remaining = None;
            }
        }
    }

    for (nid, reason_status) in pending_note_checks {
        let rejected_as_group = group_ids.contains(&nid)
            && patch_by_id
                .get(nid.as_str())
                .is_some_and(|p| p.done.is_some() || p.remaining.is_some() || p.status.is_some());
        if rejected_as_group {
            continue;
        }
        if let Some(status_label) = reason_status {
            batch_errors.push(format!(
                "setting task '{nid}' to `{status_label}` requires a non-empty `note` explaining the reason (or pass `details` as fallback)."
            ));
        } else {
            batch_errors.push(format!(
                "updating leaf task '{nid}' (status/done/parent/weight) requires a non-empty `note` field explaining what changed (or pass `details`, whose first sentence becomes the note)."
            ));
        }
    }

    if !batch_errors.is_empty() {
        return Err(if batch_errors.len() == 1 {
            format!(
                "Batch rejected, no tasks were modified: {}",
                batch_errors[0]
            )
        } else {
            format!(
                "Batch rejected, no tasks were modified:\n- {}",
                batch_errors.join("\n- ")
            )
        });
    }

    let result: Vec<TimelineTask> = order
        .into_iter()
        .filter_map(|id| tasks.remove(&id))
        .collect();
    let measures = measure_all(&result);
    Ok(result
        .into_iter()
        .map(|mut task| {
            if let Some(m) = measures.get(&Some(task.id.clone())) {
                task.status = m.status;
            }
            task
        })
        .collect())
}

#[derive(PartialEq)]
struct TaskSnapshot<'a> {
    parent: Option<&'a str>,
    title: &'a str,
    description: &'a str,
    status: TaskStatus,
    progress: f64,
    done: [f64; 2],
    weight: f64,
    note: &'a str,
    priority: Option<Priority>,
}

pub fn record_task_history(
    previous: &[TimelineTask],
    tasks: &[TimelineTask],
    at: i64,
) -> Vec<TimelineTask> {
    let before: HashMap<&str, &TimelineTask> =
        previous.iter().map(|t| (t.id.as_str(), t)).collect();
    let old_measures = measure_all(previous);
    let measures = measure_all(tasks);

    fn snapshot_task<'a>(task: &'a TimelineTask, m: Option<&TaskMeasure>) -> TaskSnapshot<'a> {
        let status = if task.status == TaskStatus::Retired {
            TaskStatus::Retired
        } else {
            m.map(|x| x.status).unwrap_or(task.status)
        };
        let progress = m
            .map(|x| x.progress)
            .unwrap_or_else(|| (task.done[0] / task.done[1]).clamp(0.0, 1.0));
        TaskSnapshot {
            parent: task.parent.as_deref(),
            title: &task.title,
            description: &task.description,
            status,
            progress,
            done: task.done,
            weight: task.time_share,
            note: &task.note,
            priority: task.priority,
        }
    }

    tasks
        .iter()
        .map(|task| {
            let old = before.get(task.id.as_str()).copied();
            let cur = snapshot_task(task, measures.get(&Some(task.id.clone())));
            let prior = old.map(|o| snapshot_task(o, old_measures.get(&Some(o.id.clone()))));
            let mut history = old
                .map(|o| o.history.clone())
                .unwrap_or_else(|| task.history.clone());
            let details_changed = task.details != old.map(|o| o.details.as_str()).unwrap_or("");
            if details_changed || prior.as_ref() != Some(&cur) {
                history.push(TaskRevision {
                    parent: task.parent.clone(),
                    title: task.title.clone(),
                    description: task.description.clone(),
                    status: cur.status,
                    progress: cur.progress,
                    done: task.done,
                    weight: task.time_share,
                    note: task.note.clone(),
                    details: if details_changed {
                        truncate_chars(&task.details, 400)
                    } else {
                        String::new()
                    },
                    priority: task.priority,
                    at,
                    previous_progress: prior.map(|p| p.progress),
                });
            }
            let mut out = task.clone();
            out.history = history;
            out
        })
        .collect()
}

pub fn build_task_receipt(
    tree: &TimelineTree,
    tasks: &[TimelineTask],
    patches: &[TimelineTaskPatch],
    at: i64,
) -> Option<TaskReceipt> {
    let before_map: HashMap<&str, &TimelineTask> =
        tree.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    let edited: HashSet<String> = patches.iter().map(|p| p.id.trim().to_string()).collect();

    let changes: Vec<&TimelineTask> = tasks
        .iter()
        .filter(|task| {
            let prev = before_map.get(task.id.as_str()).copied();
            let newly_retired = task.status == TaskStatus::Retired
                && prev.map(|p| p.status) != Some(TaskStatus::Retired);
            if !edited.contains(&task.id) && !newly_retired {
                return false;
            }
            match prev {
                None => true,
                Some(p) => {
                    p.parent != task.parent
                        || p.title != task.title
                        || p.description != task.description
                        || p.status != task.status
                        || p.done != task.done
                        || (p.time_share - task.time_share).abs() > f64::EPSILON
                        || p.remaining != task.remaining
                        || p.mode != task.mode
                        || p.note != task.note
                        || p.details != task.details
                }
            }
        })
        .collect();

    if changes.is_empty() {
        return None;
    }

    let old_measures = measure_all(&tree.tasks);
    let measures = measure_all(tasks);

    let first_parent = changes[0].parent.as_deref();
    let branch = match first_parent {
        Some(pid) if changes.iter().all(|t| t.parent.as_deref() == Some(pid)) => {
            tasks.iter().find(|t| t.id == pid).map(|t| t.title.clone())
        }
        _ => None,
    };

    let items = changes
        .iter()
        .take(6)
        .map(|task| {
            let m = measures.get(&Some(task.id.clone()));
            let om = old_measures.get(&Some(task.id.clone()));
            TaskReceiptItem {
                id: task.id.clone(),
                title: task.title.clone(),
                note: if task.note.is_empty() {
                    task.description.clone()
                } else {
                    task.note.clone()
                },
                status: if task.status == TaskStatus::Retired {
                    TaskStatus::Retired
                } else {
                    m.map(|x| x.status).unwrap_or(task.status)
                },
                before: om.map(|x| x.progress).unwrap_or(0.0),
                after: m
                    .map(|x| x.progress)
                    .unwrap_or_else(|| (task.done[0] / task.done[1]).clamp(0.0, 1.0)),
            }
        })
        .collect();

    Some(TaskReceipt {
        version: 1,
        tree: tree.id.clone(),
        title: tree.title.clone(),
        branch,
        at,
        previous_at: tree.last_task_update,
        before: old_measures.get(&None).map(|m| m.progress).unwrap_or(0.0),
        after: measures.get(&None).map(|m| m.progress).unwrap_or(0.0),
        total: changes.len(),
        tasks: items,
        extra_task_ids: changes.iter().skip(6).map(|task| task.id.clone()).collect(),
    })
}

pub fn control_targets_overlap(
    left: &AnnotationTarget,
    right: &AnnotationTarget,
    trees: &[TimelineTree],
) -> bool {
    let (l_tree, l_task) = match left {
        AnnotationTarget::Report { .. } => return false,
        AnnotationTarget::Tree { tree } => (tree, None),
        AnnotationTarget::Task { tree, task } => (tree, Some(task)),
    };
    let (r_tree, r_task) = match right {
        AnnotationTarget::Report { .. } => return false,
        AnnotationTarget::Tree { tree } => (tree, None),
        AnnotationTarget::Task { tree, task } => (tree, Some(task)),
    };
    if l_tree != r_tree {
        return false;
    }
    let (Some(lt), Some(rt)) = (l_task, r_task) else {
        return true;
    };
    let Some(tree) = trees.iter().find(|t| t.id == *l_tree) else {
        return false;
    };
    let contains = |parent: &str, child: &str| -> bool {
        let mut seen = HashSet::new();
        let mut cur = Some(child);
        while let Some(id) = cur {
            if !seen.insert(id) {
                return false;
            }
            if id == parent {
                return true;
            }
            cur = tree
                .tasks
                .iter()
                .find(|t| t.id == id)
                .and_then(|t| t.parent.as_deref());
        }
        false
    };
    contains(lt, rt) || contains(rt, lt)
}

pub fn pending_control_exists(
    annotations: &[TimelineAnnotation],
    target: &AnnotationTarget,
    trees: &[TimelineTree],
    now: i64,
) -> bool {
    annotations.iter().any(|item| {
        item.control.as_ref().is_some_and(|c| c.outcome.is_none())
            && now - item.created_at < CONTROL_WAIT_MS
            && control_targets_overlap(&item.target, target, trees)
    })
}

fn scoped_leaves<'a>(
    tree: &'a TimelineTree,
    target: &AnnotationTarget,
) -> Option<Vec<&'a TimelineTask>> {
    let mut ids = HashSet::new();
    match target {
        AnnotationTarget::Report { .. } => return None,
        AnnotationTarget::Tree { .. } => {}
        AnnotationTarget::Task { task, .. } => {
            if !tree
                .tasks
                .iter()
                .any(|t| t.id == *task && t.status != TaskStatus::Retired)
            {
                return None;
            }
            ids.insert(task.as_str());
        }
    }
    if matches!(target, AnnotationTarget::Task { .. }) {
        loop {
            let prev_len = ids.len();
            for task in &tree.tasks {
                if let Some(pid) = task.parent.as_deref() {
                    if ids.contains(pid) {
                        ids.insert(task.id.as_str());
                    }
                }
            }
            if ids.len() == prev_len {
                break;
            }
        }
    }
    let parents: HashSet<&str> = tree
        .tasks
        .iter()
        .filter(|t| t.status != TaskStatus::Retired)
        .filter_map(|t| t.parent.as_deref())
        .collect();
    Some(
        tree.tasks
            .iter()
            .filter(|t| {
                t.status != TaskStatus::Retired
                    && !parents.contains(t.id.as_str())
                    && (matches!(target, AnnotationTarget::Tree { .. })
                        || ids.contains(t.id.as_str()))
            })
            .collect(),
    )
}

pub fn reconcile_control(
    annotation: &TimelineAnnotation,
    trees: &[TimelineTree],
    at: i64,
) -> TimelineAnnotation {
    let Some(control) = &annotation.control else {
        return annotation.clone();
    };
    if matches!(annotation.target, AnnotationTarget::Report { .. }) {
        return annotation.clone();
    }
    if let Some(outcome) = &control.outcome {
        if outcome.status != ControlOutcomeStatus::Answered {
            return annotation.clone();
        }
    }
    let tree_id = match &annotation.target {
        AnnotationTarget::Tree { tree } | AnnotationTarget::Task { tree, .. } => tree,
        AnnotationTarget::Report { .. } => return annotation.clone(),
    };
    let leaves = trees
        .iter()
        .find(|t| t.id == *tree_id)
        .and_then(|tree| scoped_leaves(tree, &annotation.target));

    let next_status = match leaves {
        None => Some(ControlOutcomeStatus::Unavailable),
        Some(ref ls) if ls.is_empty() => Some(ControlOutcomeStatus::Unavailable),
        Some(ls) => {
            let unfinished: Vec<&TimelineTask> = ls
                .into_iter()
                .filter(|t| t.status != TaskStatus::Done)
                .collect();
            if unfinished.is_empty() {
                Some(ControlOutcomeStatus::Completed)
            } else {
                match control.action {
                    ControlAction::Pause => {
                        if unfinished
                            .iter()
                            .all(|t| matches!(t.status, TaskStatus::Paused | TaskStatus::Blocked))
                        {
                            Some(ControlOutcomeStatus::Applied)
                        } else {
                            None
                        }
                    }
                    ControlAction::Resume => {
                        if unfinished.iter().any(|t| t.status == TaskStatus::Active) {
                            Some(ControlOutcomeStatus::Applied)
                        } else {
                            None
                        }
                    }
                }
            }
        }
    };

    match next_status {
        None => annotation.clone(),
        Some(status) => {
            let mut out = annotation.clone();
            if let Some(ref mut ctrl) = out.control {
                ctrl.outcome = Some(ControlOutcome {
                    status,
                    at: annotation.created_at.max(at),
                });
            }
            out
        }
    }
}

pub fn readable_tree_json(tree: &TimelineTree) -> serde_json::Value {
    let measures = measure_all(&tree.tasks);
    let prios = priorities_of(&tree.tasks);
    let overall = measures.get(&None);
    let tasks: Vec<serde_json::Value> = tree
        .tasks
        .iter()
        .map(|task| {
            let is_group = tree.tasks.iter().any(|c| {
                c.parent.as_deref() == Some(task.id.as_str()) && c.status != TaskStatus::Retired
            });
            let m = measures.get(&Some(task.id.clone()));
            let status = m.map(|x| x.status).unwrap_or(task.status);
            let progress = m.map(|x| x.progress).unwrap_or_else(|| {
                if task.status == TaskStatus::Done {
                    1.0
                } else {
                    task.done[0] / task.done[1]
                }
            });
            let eff_prio = prios.get(&task.id).copied().flatten();
            let mut obj = serde_json::json!({
                "id": task.id,
                "parent": task.parent,
                "title": task.title,
                "description": task.description,
                "note": task.note,
                "details": task.details,
                "weight": task.time_share,
                "priority": task.priority,
                "effectivePriority": eff_prio,
                "kind": if is_group { "group" } else { "leaf" },
                "status": status,
                "progress": progress,
            });
            if !is_group {
                obj.as_object_mut()
                    .unwrap()
                    .insert("done".to_string(), serde_json::json!(task.done));
            }
            obj
        })
        .collect();

    serde_json::json!({
        "id": tree.id,
        "title": tree.title,
        "description": tree.description,
        "progress": overall.map(|m| serde_json::json!({ "progress": m.progress, "status": m.status })),
        "tasks": tasks,
    })
}

pub fn merge_ranges(ranges: &[[i64; 2]]) -> Vec<[i64; 2]> {
    let mut sorted = ranges.to_vec();
    sorted.sort_by_key(|r| r[0]);
    let mut out: Vec<[i64; 2]> = Vec::new();
    for [start, end] in sorted {
        if end <= start {
            continue;
        }
        if let Some(last) = out.last_mut() {
            if start <= last[1] {
                last[1] = last[1].max(end);
                continue;
            }
        }
        out.push([start, end]);
    }
    out
}

pub fn active_ranges(activity: &TimelineActivity, start: i64, end: i64) -> Vec<[i64; 2]> {
    let mut all = activity.ranges.clone();
    if let Some(open) = activity.open {
        all.push([open, end]);
    }
    let clipped: Vec<[i64; 2]> = all
        .into_iter()
        .map(|[a, b]| [a.max(start), b.min(end)])
        .filter(|[a, b]| b > a)
        .collect();
    merge_ranges(&clipped)
}

pub fn retain_activity(
    activity: &TimelineActivity,
    time: i64,
    covered_until: i64,
    base_saved: bool,
) -> TimelineActivity {
    let start = activity.start.max(time - HISTORY_MS);
    let mut older_work_ms = if base_saved {
        0
    } else {
        activity.older_work_ms
    };
    let mut ranges = Vec::new();
    for &[from, to] in &activity.ranges {
        let clipped_older = to.min(start) - from.max(covered_until);
        if clipped_older > 0 {
            older_work_ms += clipped_older;
        }
        if to > start {
            ranges.push([from.max(start), to]);
        }
    }
    TimelineActivity {
        start,
        older_work_ms,
        ranges,
        open: activity.open,
    }
}

pub fn report_periods(interval_ms: u64, rollup_factors: &[f64]) -> Vec<i64> {
    let mut periods = vec![interval_ms as i64];
    let mut current = interval_ms as f64;
    for &factor in rollup_factors {
        current = (current * factor).round();
        periods.push(current as i64);
    }
    periods
}

pub fn valid_report_periods(periods: &[i64]) -> bool {
    let Some(&base) = periods.first() else {
        return false;
    };
    if base > 86_400_000 || periods.len() > 5 {
        return false;
    }
    for (idx, &p) in periods.iter().enumerate() {
        let prev = if idx == 0 { 0 } else { periods[idx - 1] };
        if !(MINUTE_MS..=HISTORY_MS).contains(&p) || p <= prev {
            return false;
        }
    }
    true
}

pub fn is_compact_cjk_char(ch: char) -> bool {
    let c = ch as u32;
    (0x4E00..=0x9FFF).contains(&c) // Han
        || (0x3400..=0x4DBF).contains(&c)
        || (0x3040..=0x309F).contains(&c) // Hiragana
        || (0x30A0..=0x30FF).contains(&c) // Katakana
}

pub fn parse_summary(text: &str, language: Option<&str>) -> Result<ReportSummary, String> {
    let trimmed = text.trim();
    let stripped = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .map(str::trim_start)
        .and_then(|s| s.strip_suffix("```"))
        .map(str::trim)
        .unwrap_or(trimmed);

    let parsed: ReportSummary =
        serde_json::from_str(stripped).map_err(|e| format!("Invalid report JSON: {e}"))?;

    if parsed.progress.is_empty() || parsed.progress.len() > 4 {
        return Err("Report progress must have 1–4 items.".to_string());
    }
    if parsed.uncertainties.len() > 2 {
        return Err("Report uncertainties must have at most 2 items.".to_string());
    }
    if parsed.user_actions.len() > 2 {
        return Err("Report userActions must have at most 2 items.".to_string());
    }

    let compact = matches!(language, Some("zh-CN") | Some("ja"));
    let validate_lines = |lines: &[String], name: &str| -> Result<(), String> {
        for item in lines {
            let t = item.trim();
            if t.is_empty() {
                return Err(format!("{name} items cannot be empty."));
            }
            if t.contains('\n') || t.contains('`') {
                return Err(format!(
                    "{name} items must be plain text without newlines or code."
                ));
            }
            let len = t.chars().count();
            let max_len = if compact { 160 } else { 320 };
            if len > max_len {
                return Err(format!("{name} item exceeds {max_len} characters."));
            }
            if language.is_none() && len > 160 {
                let cjk_count = t.chars().filter(|&c| is_compact_cjk_char(c)).count();
                if cjk_count * 2 > len {
                    return Err("Use at most 160 characters for Chinese or Japanese.".to_string());
                }
            }
        }
        Ok(())
    };

    validate_lines(&parsed.progress, "progress")?;
    validate_lines(&parsed.uncertainties, "uncertainties")?;
    validate_lines(&parsed.user_actions, "userActions")?;

    Ok(ReportSummary {
        progress: parsed
            .progress
            .into_iter()
            .map(|s| s.trim().to_string())
            .collect(),
        uncertainties: parsed
            .uncertainties
            .into_iter()
            .map(|s| s.trim().to_string())
            .collect(),
        user_actions: parsed
            .user_actions
            .into_iter()
            .map(|s| s.trim().to_string())
            .collect(),
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckpointTaskInput {
    id: String,
    parent: Option<String>,
    title: String,
    description: Option<String>,
    status: Option<TaskStatus>,
    done: Option<[f64; 2]>,
    weight: Option<f64>,
    note: Option<String>,
    details: Option<String>,
    priority: Option<Priority>,
    history: Option<Vec<TaskRevision>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckpointDiscussionInput {
    task: Option<String>,
    text: String,
    created_at: Option<i64>,
    reply: Option<CheckpointReplyInput>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckpointReplyInput {
    text: String,
    created_at: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckpointFileInput {
    format: String,
    version: u8,
    title: String,
    description: Option<String>,
    elapsed_ms: Option<i64>,
    tasks: Vec<CheckpointTaskInput>,
    discussions: Option<Vec<CheckpointDiscussionInput>>,
}

pub fn restore_checkpoint_from_str(
    text: &str,
    tree_id: &str,
    now: i64,
) -> Result<(TimelineTree, Vec<TimelineAnnotation>, Vec<String>), String> {
    if text.len() > CHECKPOINT_BYTES {
        return Err("Timeline checkpoint exceeds 2 MiB.".to_string());
    }
    let input: CheckpointFileInput =
        serde_json::from_str(text).map_err(|e| format!("Invalid Timeline checkpoint: {e}"))?;
    if input.format != "dsh-timeline-tree" || input.version != 1 {
        return Err("Unsupported Timeline checkpoint format or version.".to_string());
    }
    let title = input.title.trim();
    if title.is_empty() || title.chars().count() > 120 {
        return Err("Invalid Timeline checkpoint title.".to_string());
    }
    if input.tasks.len() > 1000 {
        return Err("Timeline checkpoint exceeds 1000 tasks.".to_string());
    }

    let mut meta: HashMap<String, (Option<Priority>, Vec<TaskRevision>)> = HashMap::new();
    let mut patches = Vec::with_capacity(input.tasks.len());
    for t in &input.tasks {
        let tid = validate_id(&t.id, "task id")?;
        meta.insert(tid, (t.priority, t.history.clone().unwrap_or_default()));
        patches.push(TimelineTaskPatch {
            id: t.id.clone(),
            parent: t.parent.as_ref().map(|p| Some(p.clone())),
            title: Some(t.title.clone()),
            description: t.description.clone(),
            status: t.status,
            done: t.done,
            time_share: t.weight,
            remaining: None,
            mode: None,
            note: t.note.clone(),
            details: t.details.clone(),
            subtree: None,
        });
    }

    let base_tasks = if patches.is_empty() {
        Vec::new()
    } else {
        patch_tasks(&[], &patches, 0, 1000, true)?
            .into_iter()
            .map(|mut task| {
                if let Some((prio, hist)) = meta.remove(&task.id) {
                    task.priority = prio;
                    task.history = hist;
                }
                task
            })
            .collect()
    };

    let task_ids: HashSet<&str> = base_tasks.iter().map(|t| t.id.as_str()).collect();
    let parents: HashSet<&str> = base_tasks
        .iter()
        .filter(|t| t.status != TaskStatus::Retired)
        .filter_map(|t| t.parent.as_deref())
        .collect();

    let active_leaves: Vec<&TimelineTask> = base_tasks
        .iter()
        .filter(|t| !parents.contains(t.id.as_str()) && t.status == TaskStatus::Active)
        .collect();
    let resume_ids: Vec<String> = active_leaves.iter().map(|t| t.id.clone()).collect();

    let paused = if active_leaves.is_empty() {
        base_tasks.clone()
    } else {
        let pause_patches: Vec<TimelineTaskPatch> = active_leaves
            .iter()
            .map(|t| TimelineTaskPatch {
                id: t.id.clone(),
                status: Some(TaskStatus::Paused),
                note: Some(if t.note.is_empty() {
                    "Imported checkpoint; awaiting continuation.".to_string()
                } else {
                    t.note.clone()
                }),
                ..Default::default()
            })
            .collect();
        patch_tasks(&base_tasks, &pause_patches, now, 1000, false)?
    };

    let restored_tasks: Vec<TimelineTask> = record_task_history(&base_tasks, &paused, now)
        .into_iter()
        .map(|mut t| {
            t.created_at = now;
            t.updated_at = now;
            t
        })
        .collect();

    let mut annotations = Vec::new();
    if let Some(discussions) = input.discussions {
        for disc in discussions.into_iter().take(10_000) {
            let d_text = disc.text.trim();
            if d_text.is_empty() || d_text.chars().count() > 4000 {
                return Err("Invalid Timeline checkpoint discussion text.".to_string());
            }
            let target = match disc.task {
                Some(ref tid) => {
                    if !task_ids.contains(tid.trim()) {
                        return Err(
                            "Timeline checkpoint discussion refers to an unknown task.".to_string()
                        );
                    }
                    AnnotationTarget::Task {
                        tree: tree_id.to_string(),
                        task: tid.trim().to_string(),
                    }
                }
                None => AnnotationTarget::Tree {
                    tree: tree_id.to_string(),
                },
            };
            let reply = match disc.reply {
                Some(r) => {
                    let rt = r.text.trim();
                    if rt.is_empty() || rt.chars().count() > 4000 {
                        return Err("Invalid Timeline checkpoint reply text.".to_string());
                    }
                    Some(AnnotationReply {
                        text: rt.to_string(),
                        created_at: r.created_at.unwrap_or(now),
                    })
                }
                None => None,
            };
            annotations.push(TimelineAnnotation {
                id: new_id("note", None),
                target,
                text: d_text.to_string(),
                created_at: disc.created_at.unwrap_or(now),
                reply,
                control: None,
            });
        }
    }

    let elapsed = input.elapsed_ms.unwrap_or(0).max(0);
    let tree = TimelineTree {
        id: tree_id.to_string(),
        title: title.to_string(),
        description: input
            .description
            .as_deref()
            .unwrap_or("")
            .trim()
            .chars()
            .take(320)
            .collect(),
        tasks: restored_tasks,
        created_at: (now - elapsed).max(0),
        last_task_update: None,
    };

    Ok((tree, annotations, resume_ids))
}

impl TimelineState {
    pub fn new(session_id: String, created_at: i64) -> Self {
        Self {
            session_id,
            has_turn: false,
            tool_count: 0,
            covered: 0,
            last_report_end: created_at,
            activity: TimelineActivity {
                start: created_at,
                older_work_ms: 0,
                ranges: Vec::new(),
                open: None,
            },
            view: TimelineView::default(),
        }
    }

    pub fn apply_payload(&mut self, payload: &SessionPayload, at: i64) {
        match payload {
            SessionPayload::Message { message }
            | SessionPayload::SubagentMessage { message, .. } => match message {
                crate::llm::AgentMessage::User { .. } => {
                    self.has_turn = true;
                    if self.activity.open.is_none() {
                        self.activity.open = Some(at);
                    }
                }
                crate::llm::AgentMessage::Assistant { content, .. } => {
                    let tool_calls = content
                        .iter()
                        .filter(|p| matches!(p, crate::llm::AssistantContentPart::ToolCall { .. }))
                        .count() as u64;
                    self.tool_count += tool_calls;
                    if tool_calls == 0 {
                        if let Some(open) = self.activity.open.take() {
                            let merged = merge_ranges(
                                &[self.activity.ranges.as_slice(), &[[open, at.max(open + 1)]]]
                                    .concat(),
                            );
                            self.activity.ranges = merged;
                            self.activity =
                                retain_activity(&self.activity, at, self.last_report_end, false);
                        }
                    }
                }
                crate::llm::AgentMessage::ToolResult { .. } => {}
            },
            SessionPayload::TimelineTreeUpdate { tree, .. } => {
                self.apply_tree(tree.clone());
            }
            SessionPayload::TimelineSelect { tree_id, .. } => {
                if self.view.trees.iter().any(|t| t.id == *tree_id) {
                    self.view.active_tree_id = Some(tree_id.clone());
                }
            }
            SessionPayload::TimelineRemove { tree_id } => {
                if let Some(idx) = self.view.trees.iter().position(|t| t.id == *tree_id) {
                    self.view.trees.retain(|t| t.id != *tree_id);
                    if self.view.active_tree_id.as_deref() == Some(tree_id.as_str()) {
                        let next_active = self
                            .view
                            .trees
                            .get(idx)
                            .or_else(|| self.view.trees.last())
                            .map(|t| t.id.clone());
                        self.view.active_tree_id = next_active;
                    }
                    self.view.annotations.retain(|note| match &note.target {
                        AnnotationTarget::Report { .. } => true,
                        AnnotationTarget::Tree { tree } | AnnotationTarget::Task { tree, .. } => {
                            tree != tree_id
                        }
                    });
                }
            }
            SessionPayload::TimelineImport {
                tree, annotations, ..
            } => {
                if self.view.annotations.len() + annotations.len() <= MAX_ANNOTATIONS {
                    let existing_ids: HashSet<&str> = self
                        .view
                        .annotations
                        .iter()
                        .map(|a| a.id.as_str())
                        .collect();
                    let valid = annotations.iter().all(|a| {
                        !existing_ids.contains(a.id.as_str())
                            && a.control.is_none()
                            && match &a.target {
                                AnnotationTarget::Tree { tree: tid } => tid == &tree.id,
                                AnnotationTarget::Task { tree: tid, task } => {
                                    tid == &tree.id && tree.tasks.iter().any(|t| t.id == *task)
                                }
                                AnnotationTarget::Report { .. } => false,
                            }
                    });
                    if valid {
                        if !self.view.trees.iter().any(|t| t.id == tree.id) {
                            self.apply_tree(tree.clone());
                        } else {
                            self.view.active_tree_id = Some(tree.id.clone());
                        }
                        self.view.annotations.extend(annotations.iter().cloned());
                    }
                }
            }
            SessionPayload::TimelineAnnotationAdd { annotation } => {
                let target_exists = match &annotation.target {
                    AnnotationTarget::Report { report } => {
                        self.view.reports.iter().any(|r| r.id == *report)
                    }
                    AnnotationTarget::Tree { tree } => {
                        self.view.trees.iter().any(|t| t.id == *tree)
                    }
                    AnnotationTarget::Task { tree, task } => self.view.trees.iter().any(|t| {
                        t.id == *tree
                            && t.tasks
                                .iter()
                                .any(|tk| tk.id == *task && tk.status != TaskStatus::Retired)
                    }),
                };
                if target_exists
                    && self.view.annotations.len() < MAX_ANNOTATIONS
                    && !self.view.annotations.iter().any(|a| a.id == annotation.id)
                {
                    let reconciled =
                        reconcile_control(annotation, &self.view.trees, annotation.created_at);
                    for item in &mut self.view.annotations {
                        if reconciled.control.is_some()
                            && item.control.is_some()
                            && item.control.as_ref().is_some_and(|c| {
                                c.outcome.is_none()
                                    || c.outcome
                                        .as_ref()
                                        .is_some_and(|o| o.status == ControlOutcomeStatus::Answered)
                            })
                            && control_targets_overlap(
                                &item.target,
                                &reconciled.target,
                                &self.view.trees,
                            )
                        {
                            if let Some(ref mut ctrl) = item.control {
                                ctrl.outcome = Some(ControlOutcome {
                                    status: ControlOutcomeStatus::Superseded,
                                    at: reconciled.created_at,
                                });
                            }
                        }
                    }
                    self.view.annotations.push(reconciled);
                }
            }
            SessionPayload::TimelineAnnotationDelivery {
                annotation_id,
                delivery,
            } => {
                if let Some(note) = self
                    .view
                    .annotations
                    .iter_mut()
                    .find(|a| a.id == *annotation_id)
                {
                    if let Some(ref mut ctrl) = note.control {
                        if ctrl.delivery == ControlDelivery::Sending {
                            ctrl.delivery = *delivery;
                        }
                    }
                }
            }
            SessionPayload::TimelineAnnotationReply {
                annotation_id,
                text,
                created_at,
            } => {
                if let Some(idx) = self
                    .view
                    .annotations
                    .iter()
                    .position(|a| a.id == *annotation_id)
                {
                    if self.view.annotations[idx].reply.is_none() {
                        let mut updated = self.view.annotations[idx].clone();
                        updated.reply = Some(AnnotationReply {
                            text: text.clone(),
                            created_at: *created_at,
                        });
                        if let Some(ref mut ctrl) = updated.control {
                            if ctrl.outcome.is_none() {
                                ctrl.outcome = Some(ControlOutcome {
                                    status: ControlOutcomeStatus::Answered,
                                    at: *created_at,
                                });
                            }
                        }
                        self.view.annotations[idx] =
                            reconcile_control(&updated, &self.view.trees, *created_at);
                    }
                }
            }
            SessionPayload::TimelinePriority {
                tree_id,
                task_id,
                priority,
                created_at,
            } => {
                if let Some(tree) = self.view.trees.iter_mut().find(|t| t.id == *tree_id) {
                    if tree
                        .tasks
                        .iter()
                        .any(|t| t.id == *task_id && t.status != TaskStatus::Retired)
                    {
                        let prev = tree.tasks.clone();
                        let next: Vec<TimelineTask> = prev
                            .iter()
                            .map(|t| {
                                if t.id == *task_id {
                                    let mut nt = t.clone();
                                    nt.priority = *priority;
                                    nt.updated_at = *created_at;
                                    nt
                                } else {
                                    t.clone()
                                }
                            })
                            .collect();
                        tree.tasks = record_task_history(&prev, &next, *created_at);
                    }
                }
            }
            SessionPayload::TimelineReport { report } => {
                if report.end >= report.start {
                    let newest_end = self.last_report_end.max(report.end);
                    let cutoff = newest_end - HISTORY_MS;
                    if report.level == 0 {
                        self.last_report_end = newest_end;
                        self.covered = self.covered.max(self.tool_count.min(report.covered));
                    }
                    self.view
                        .reports
                        .retain(|r| r.id != report.id && r.end >= cutoff);
                    self.view.reports.push(report.clone());
                    let limit = (5 * (HISTORY_MS / MINUTE_MS)) as usize;
                    if self.view.reports.len() > limit {
                        let drain_n = self.view.reports.len() - limit;
                        self.view.reports.drain(0..drain_n);
                    }
                    self.activity = retain_activity(
                        &self.activity,
                        newest_end,
                        self.last_report_end,
                        report.level == 0 && report.end >= self.activity.start,
                    );
                    self.view.error = None;
                    let valid_report_ids: HashSet<String> =
                        self.view.reports.iter().map(|r| r.id.clone()).collect();
                    self.view.annotations.retain(|a| match &a.target {
                        AnnotationTarget::Report { report } => valid_report_ids.contains(report),
                        _ => true,
                    });
                }
            }
            SessionPayload::TimelineFailure { message, .. } => {
                self.view.error = Some(message.clone());
            }
            _ => {}
        }
    }

    fn apply_tree(&mut self, incoming: TimelineTree) {
        let tree_id = incoming.id.clone();
        let at = incoming
            .tasks
            .iter()
            .map(|t| t.updated_at)
            .fold(incoming.created_at, i64::max);
        if let Some(pos) = self.view.trees.iter().position(|t| t.id == incoming.id) {
            let prev_tasks = &self.view.trees[pos].tasks;
            let tasks_with_hist = record_task_history(prev_tasks, &incoming.tasks, at);
            let mut next_tree = incoming;
            next_tree.tasks = tasks_with_hist;
            self.view.trees[pos] = next_tree;
        } else {
            let tasks_with_hist = record_task_history(&[], &incoming.tasks, at);
            let mut next_tree = incoming;
            next_tree.tasks = tasks_with_hist;
            self.view.trees.push(next_tree);
        }
        self.view.active_tree_id = Some(tree_id.clone());
        let trees_ref = &self.view.trees;
        for item in &mut self.view.annotations {
            let matches_tree = match &item.target {
                AnnotationTarget::Tree { tree } | AnnotationTarget::Task { tree, .. } => {
                    tree == &tree_id
                }
                AnnotationTarget::Report { .. } => false,
            };
            if matches_tree {
                *item = reconcile_control(item, trees_ref, at);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_patch(id: &str, title: &str) -> TimelineTaskPatch {
        TimelineTaskPatch {
            id: id.to_string(),
            title: Some(title.to_string()),
            ..Default::default()
        }
    }

    #[test]
    fn test_patch_tasks_measure_history_and_subtree_retire() {
        let p_root = sample_patch("root", "Root Group");
        let mut p_a = sample_patch("a", "Task A");
        p_a.parent = Some(Some("root".to_string()));
        p_a.time_share = Some(3.0);
        p_a.status = Some(TaskStatus::Done);
        p_a.done = Some([1.0, 1.0]);
        p_a.remaining = Some(Some(0.0));

        let mut p_b = sample_patch("b", "Task B");
        p_b.parent = Some(Some("root".to_string()));
        p_b.time_share = Some(1.0);
        p_b.status = Some(TaskStatus::Active);
        p_b.done = Some([1.0, 2.0]);
        p_b.remaining = Some(Some(10.0));

        let tasks = patch_tasks(&[], &[p_root, p_a, p_b], 1000, 100, false).unwrap();
        let with_hist = record_task_history(&[], &tasks, 1000);
        assert_eq!(with_hist.len(), 3);
        assert!(with_hist.iter().all(|t| t.history.len() == 1));

        let measures = measure_all(&with_hist);
        let root_m = measures.get(&Some("root".to_string())).unwrap();
        assert_eq!(root_m.status, TaskStatus::Active);
        assert_eq!(root_m.remaining, Some(10.0));
        assert!((root_m.progress - 0.875).abs() < 1e-6);

        let tree = TimelineTree {
            id: "tree-1".to_string(),
            title: "Demo".to_string(),
            description: String::new(),
            tasks: with_hist.clone(),
            created_at: 1000,
            last_task_update: Some(1000),
        };
        let retire_patch = TimelineTaskPatch {
            id: "root".to_string(),
            status: Some(TaskStatus::Retired),
            subtree: Some(true),
            note: Some("No longer needed".to_string()),
            ..Default::default()
        };

        let retired = patch_tasks(
            &with_hist,
            std::slice::from_ref(&retire_patch),
            2000,
            100,
            false,
        )
        .unwrap();
        assert!(retired.iter().all(|t| t.status == TaskStatus::Retired));
        let receipt = build_task_receipt(&tree, &retired, &[retire_patch], 2000).unwrap();
        assert_eq!(receipt.tasks.len(), 3);
    }

    #[test]
    fn test_patch_tasks_rejects_cycles() {
        let p1 = sample_patch("a", "A");
        let mut p2 = sample_patch("b", "B");
        p2.parent = Some(Some("a".to_string()));
        let base = patch_tasks(&[], &[p1, p2], 1000, 100, false).unwrap();

        let cyc = TimelineTaskPatch {
            id: "a".to_string(),
            parent: Some(Some("b".to_string())),
            note: Some("Move under child".to_string()),
            ..Default::default()
        };
        let err = patch_tasks(&base, &[cyc], 2000, 100, false).unwrap_err();
        assert!(
            err.to_lowercase().contains("cycle"),
            "unexpected err: {err}"
        );
    }

    #[test]
    fn test_patch_tasks_validation_hints_name_required_fields() {
        let missing_title = TimelineTaskPatch {
            id: "review-core".to_string(),
            description: Some("inspect core agent loop".to_string()),
            ..Default::default()
        };
        let err_title = patch_tasks(&[], &[missing_title], 1000, 100, false).unwrap_err();
        assert!(
            err_title.contains("review-core")
                && err_title.contains("`title`")
                && err_title.contains("`description`"),
            "unexpected title err: {err_title}"
        );

        let base = patch_tasks(
            &[],
            &[sample_patch("verify-high", "Verify P1")],
            1000,
            100,
            false,
        )
        .unwrap();
        // No `note` and no `details`: still rejected with a hint that names both fields.
        let missing_note = TimelineTaskPatch {
            id: "verify-high".to_string(),
            status: Some(TaskStatus::Done),
            ..Default::default()
        };
        let err_note = patch_tasks(&base, &[missing_note], 2000, 100, false).unwrap_err();
        assert!(
            err_note.contains("verify-high")
                && err_note.contains("`note`")
                && err_note.contains("`details`"),
            "unexpected note err: {err_note}"
        );

        // `details` without `note`: the first sentence becomes the note instead of an error.
        let details_only = TimelineTaskPatch {
            id: "verify-high".to_string(),
            status: Some(TaskStatus::Done),
            details: Some("All checks passed locally. Remaining work is unrelated.".to_string()),
            ..Default::default()
        };
        let patched = patch_tasks(&base, &[details_only], 2000, 100, false).unwrap();
        let task = patched.iter().find(|t| t.id == "verify-high").unwrap();
        assert_eq!(task.status, TaskStatus::Done);
        assert_eq!(task.note, "All checks passed locally");
        assert_eq!(
            task.details,
            "All checks passed locally. Remaining work is unrelated."
        );

        // `first_sentence` never yields an empty or punctuation-only note.
        assert_eq!(first_sentence("  。只有标点"), None);
        assert_eq!(first_sentence("多句。第二句"), Some("多句"));
        assert_eq!(first_sentence("no terminator"), Some("no terminator"));
    }

    #[test]
    fn test_control_reconcile_and_state_replay() {
        let mut state = TimelineState::new("sess-1".to_string(), 100);
        let tasks = patch_tasks(
            &[],
            &[TimelineTaskPatch {
                id: "t1".to_string(),
                title: Some("Run".to_string()),
                status: Some(TaskStatus::Active),
                ..Default::default()
            }],
            200,
            100,
            false,
        )
        .unwrap();
        let tree = TimelineTree {
            id: "tree-1".to_string(),
            title: "Plan".to_string(),
            description: String::new(),
            tasks,
            created_at: 200,
            last_task_update: Some(200),
        };
        state.apply_payload(
            &SessionPayload::TimelineTreeUpdate {
                tree,
                call_id: "c1".to_string(),
                receipt: None,
            },
            200,
        );
        state.apply_payload(
            &SessionPayload::TimelineAnnotationAdd {
                annotation: TimelineAnnotation {
                    id: "note-ctrl".to_string(),
                    target: AnnotationTarget::Tree {
                        tree: "tree-1".to_string(),
                    },
                    text: "Pause work".to_string(),
                    created_at: 300,
                    reply: None,
                    control: Some(AnnotationControl {
                        action: ControlAction::Pause,
                        delivery: ControlDelivery::Accepted,
                        outcome: None,
                    }),
                },
            },
            300,
        );
        assert!(pending_control_exists(
            &state.view.annotations,
            &AnnotationTarget::Task {
                tree: "tree-1".to_string(),
                task: "t1".to_string(),
            },
            &state.view.trees,
            301
        ));

        let paused_tasks = patch_tasks(
            &state.view.trees[0].tasks,
            &[TimelineTaskPatch {
                id: "t1".to_string(),
                status: Some(TaskStatus::Paused),
                note: Some("Paused by user".to_string()),
                ..Default::default()
            }],
            400,
            100,
            false,
        )
        .unwrap();
        let updated_tree = TimelineTree {
            id: "tree-1".to_string(),
            title: "Plan".to_string(),
            description: String::new(),
            tasks: paused_tasks,
            created_at: 200,
            last_task_update: Some(400),
        };
        state.apply_payload(
            &SessionPayload::TimelineTreeUpdate {
                tree: updated_tree,
                call_id: "c2".to_string(),
                receipt: None,
            },
            400,
        );
        let outcome = state.view.annotations[0]
            .control
            .as_ref()
            .unwrap()
            .outcome
            .as_ref()
            .unwrap();
        assert_eq!(outcome.status, ControlOutcomeStatus::Applied);
    }

    #[test]
    fn test_checkpoint_restore_and_summary_parse() {
        let json = r#"{
            "format": "dsh-timeline-tree",
            "version": 1,
            "title": "Restored Plan",
            "tasks": [
                { "id": "a", "title": "First" },
                { "id": "b", "title": "Second", "parent": "a", "status": "done", "done": [1, 1] }
            ],
            "discussions": [
                { "task": "a", "text": "Looks good", "createdAt": 123 }
            ]
        }"#;
        let (tree, notes, _) = restore_checkpoint_from_str(json, "tree-new", 5000).unwrap();
        assert_eq!(tree.id, "tree-new");
        assert_eq!(tree.tasks.len(), 2);
        assert_eq!(notes.len(), 1);
        assert_eq!(
            notes[0].target,
            AnnotationTarget::Task {
                tree: "tree-new".to_string(),
                task: "a".to_string(),
            }
        );

        let periods = report_periods(15 * 60_000, &[4.0, 4.0]);
        assert!(valid_report_periods(&periods));
        let summary = parse_summary(
            "{\"progress\":[\"Compiled backend\"],\"uncertainties\":[],\"userActions\":[]}",
            Some("en"),
        )
        .unwrap();
        assert_eq!(summary.progress, vec!["Compiled backend".to_string()]);
    }
}

#[cfg(test)]
mod audit_regression_tests {
    use super::{patch_tasks, TaskStatus, TimelineTaskPatch};

    fn sample_patch(id: &str, title: &str) -> TimelineTaskPatch {
        TimelineTaskPatch {
            id: id.to_string(),
            title: Some(title.to_string()),
            ..Default::default()
        }
    }

    #[test]
    fn done_full_units_without_status_should_mark_task_done() {
        let base = patch_tasks(&[], &[sample_patch("a", "A")], 1000, 100, false).unwrap();
        let p = TimelineTaskPatch {
            id: "a".to_string(),
            done: Some([1.0, 1.0]),
            note: Some("finished".to_string()),
            ..Default::default()
        };
        let out = patch_tasks(&base, &[p], 2000, 100, false).unwrap();
        assert_eq!(
            out[0].status,
            TaskStatus::Done,
            "done:[1,1] alone must derive status=done"
        );
        assert_eq!(out[0].done, [1.0, 1.0]);
    }

    #[test]
    fn done_partial_without_status_should_mark_task_active() {
        let base = patch_tasks(&[], &[sample_patch("a", "A")], 1000, 100, false).unwrap();
        let p = TimelineTaskPatch {
            id: "a".to_string(),
            done: Some([1.0, 3.0]),
            note: Some("in progress".to_string()),
            ..Default::default()
        };
        let out = patch_tasks(&base, &[p], 2000, 100, false).unwrap();
        assert_eq!(out[0].status, TaskStatus::Active);
    }

    #[test]
    fn duplicate_id_in_batch_rejects_whole_batch() {
        let base = patch_tasks(
            &[],
            &[sample_patch("a", "A"), sample_patch("b", "B")],
            1000,
            100,
            false,
        )
        .unwrap();
        let pa = TimelineTaskPatch {
            id: "a".to_string(),
            done: Some([1.0, 1.0]),
            note: Some("x".to_string()),
            ..Default::default()
        };
        let pb = TimelineTaskPatch {
            id: "a".to_string(),
            note: Some("y".to_string()),
            status: Some(TaskStatus::Active),
            ..Default::default()
        };
        let err = patch_tasks(&base, &[pa, pb], 2000, 100, false).unwrap_err();
        assert!(
            err.contains("appears more than once") && err.contains("no tasks were modified"),
            "unexpected: {err}"
        );
    }

    #[test]
    fn parent_cannot_be_own_descendant() {
        // a -> b -> c (c is child of b, b child of a)
        let mut pb = sample_patch("b", "B");
        pb.parent = Some(Some("a".to_string()));
        let mut pc = sample_patch("c", "C");
        pc.parent = Some(Some("b".to_string()));
        let base = patch_tasks(&[], &[sample_patch("a", "A"), pb, pc], 1000, 100, false).unwrap();
        // Move a under its own grandchild c -> must be rejected as a cycle
        let p = TimelineTaskPatch {
            id: "a".to_string(),
            parent: Some(Some("c".to_string())),
            note: Some("move".to_string()),
            ..Default::default()
        };
        let err = patch_tasks(&base, &[p], 2000, 100, false).unwrap_err();
        assert!(err.to_lowercase().contains("cycle"), "unexpected: {err}");
    }

    #[test]
    fn group_state_rejection_precedes_note_and_lists_active_leaves() {
        let mut c1 = sample_patch("ddg-config", "Config");
        c1.parent = Some(Some("ddg-fix".to_string()));
        let mut c2 = sample_patch("ddg-patch", "Patch");
        c2.parent = Some(Some("ddg-fix".to_string()));
        let base = patch_tasks(
            &[],
            &[sample_patch("ddg-fix", "Fix DDG"), c1, c2],
            1000,
            100,
            false,
        )
        .unwrap();

        // Group update without `note` must immediately explain the group rule and list leaves.
        let group_no_note = TimelineTaskPatch {
            id: "ddg-fix".to_string(),
            done: Some([1.0, 1.0]),
            ..Default::default()
        };
        let err = patch_tasks(&base, &[group_no_note], 2000, 100, false).unwrap_err();
        assert!(
            err.contains("group 'ddg-fix'")
                && err.contains("ddg-config [pending]")
                && err.contains("ddg-patch [pending]")
                && !err.contains("requires a non-empty `note`"),
            "unexpected err: {err}"
        );

        // Mixed batch with leaf missing `note` + group state update reports both once.
        let leaf_no_note = TimelineTaskPatch {
            id: "ddg-config".to_string(),
            done: Some([1.0, 1.0]),
            ..Default::default()
        };
        let group_with_note = TimelineTaskPatch {
            id: "ddg-fix".to_string(),
            done: Some([1.0, 1.0]),
            note: Some("done".to_string()),
            ..Default::default()
        };
        let mixed_err =
            patch_tasks(&base, &[leaf_no_note, group_with_note], 2000, 100, false).unwrap_err();
        assert!(
            mixed_err.contains("group 'ddg-fix'") && mixed_err.contains("leaf task 'ddg-config'"),
            "unexpected mixed_err: {mixed_err}"
        );
    }

    #[test]
    fn unchanged_state_fields_do_not_require_note_on_title_edit() {
        let base = patch_tasks(&[], &[sample_patch("a", "A")], 1000, 100, false).unwrap();
        let rename_only = TimelineTaskPatch {
            id: "a".to_string(),
            title: Some("A renamed".to_string()),
            status: Some(TaskStatus::Pending),
            done: Some([0.0, 1.0]),
            ..Default::default()
        };
        let out = patch_tasks(&base, &[rename_only], 2000, 100, false).unwrap();
        assert_eq!(out[0].title, "A renamed");
    }
}
