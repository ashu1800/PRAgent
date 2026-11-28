use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub const DEFAULT_MAX_GOAL_ROUNDS: u32 = 256;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum GoalPhase {
    Active,
    Paused,
    Blocked,
    Complete,
}

impl GoalPhase {
    pub fn as_str(&self) -> &'static str {
        match self {
            GoalPhase::Active => "active",
            GoalPhase::Paused => "paused",
            GoalPhase::Blocked => "blocked",
            GoalPhase::Complete => "complete",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GoalState {
    pub goal_id: String,
    pub revision: u32,
    pub objective: String,
    pub phase: GoalPhase,
    pub rounds_used: u32,
    pub max_goal_rounds: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl GoalState {
    pub fn new(objective: String, max_goal_rounds: u32) -> Self {
        let now = Utc::now().timestamp_millis();
        Self {
            goal_id: Uuid::new_v4().to_string()[..8].to_string(),
            revision: 1,
            objective,
            phase: GoalPhase::Active,
            rounds_used: 0,
            max_goal_rounds: max_goal_rounds.clamp(1, 2000),
            blocked_code: None,
            blocked_reason: None,
            summary: None,
            created_at: now,
            updated_at: now,
        }
    }
}

pub struct AgentUpdateGoalArgs {
    pub goal_id: String,
    pub revision: u32,
    pub action: String,
    pub objective: Option<String>,
    pub max_goal_rounds: Option<u32>,
    pub blocked_reason: Option<String>,
    pub summary: Option<String>,
}

/// Validates and applies a model-initiated `create_goal` mutation.
pub fn agent_create_goal(
    current: Option<&GoalState>,
    objective: &str,
    max_goal_rounds: Option<u32>,
    default_max: u32,
) -> Result<GoalState, String> {
    let trimmed = objective.trim();
    if trimmed.is_empty() {
        return Err("Objective cannot be empty.".to_string());
    }
    if let Some(existing) = current {
        if existing.phase != GoalPhase::Complete {
            return Err(format!(
                "An unfinished goal already exists (id: {}, phase: {}, revision: {}). Update, complete, or clear it first.",
                existing.goal_id,
                existing.phase.as_str(),
                existing.revision
            ));
        }
    }
    Ok(GoalState::new(
        trimmed.to_string(),
        max_goal_rounds.unwrap_or(default_max),
    ))
}

/// Validates compare-and-set revision and applies a model-initiated `update_goal` transition.
pub fn agent_update_goal(
    current: Option<&GoalState>,
    args: AgentUpdateGoalArgs,
) -> Result<GoalState, String> {
    let Some(prev) = current else {
        return Err("No active goal exists in this session.".to_string());
    };
    if prev.goal_id != args.goal_id.trim() {
        return Err(format!(
            "Goal ID mismatch: expected '{}', got '{}'.",
            prev.goal_id, args.goal_id
        ));
    }
    if prev.revision != args.revision {
        return Err(format!(
            "Stale revision {} (current revision is {}). Call get_goal first to inspect the latest state.",
            args.revision, prev.revision
        ));
    }

    let mut next = prev.clone();
    let now = Utc::now().timestamp_millis();

    match args.action.trim() {
        "edit" => {
            if let Some(obj) = args
                .objective
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                next.objective = obj.to_string();
            }
            if let Some(max_r) = args.max_goal_rounds {
                next.max_goal_rounds = max_r.clamp(1, 2000);
                // Clear stale round-limit block when cap is raised above rounds_used
                if next.phase == GoalPhase::Blocked
                    && next.blocked_code.as_deref() == Some("round-limit")
                    && next.max_goal_rounds > next.rounds_used
                {
                    next.phase = GoalPhase::Active;
                    next.blocked_code = None;
                    next.blocked_reason = None;
                }
            }
        }
        "pause" => {
            next.phase = GoalPhase::Paused;
        }
        "resume" => {
            if let Some(max_r) = args.max_goal_rounds {
                next.max_goal_rounds = max_r.clamp(1, 2000);
            }
            if next.rounds_used >= next.max_goal_rounds {
                return Err(format!(
                    "Cannot resume: rounds_used ({}) reached max_goal_rounds ({}). Raise max_goal_rounds first.",
                    next.rounds_used, next.max_goal_rounds
                ));
            }
            next.phase = GoalPhase::Active;
            next.blocked_code = None;
            next.blocked_reason = None;
        }
        "complete" => {
            // Tolerate echoed unchanged objective/max_goal_rounds fields gracefully
            next.phase = GoalPhase::Complete;
            next.blocked_code = None;
            next.blocked_reason = None;
            if let Some(s) = args
                .summary
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                next.summary = Some(s.to_string());
            }
        }
        "blocked" => {
            let reason = args
                .blocked_reason
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    "Missing required `blocked_reason` for action `blocked`.".to_string()
                })?;
            next.phase = GoalPhase::Blocked;
            next.blocked_code = Some("model-blocked".to_string());
            next.blocked_reason = Some(reason.to_string());
        }
        other => {
            return Err(format!(
                "Unsupported action '{other}'. Expected one of: edit, pause, resume, complete, blocked."
            ));
        }
    }

    next.revision += 1;
    next.updated_at = now;
    Ok(next)
}

/// Applies a direct human command (`/goal ...` or UI Goal Bar button) without revision errors.
pub fn human_goal_action(
    current: Option<&GoalState>,
    action: &str,
    objective: Option<&str>,
    max_goal_rounds: Option<u32>,
    default_max: u32,
) -> Result<Option<GoalState>, String> {
    let now = Utc::now().timestamp_millis();
    match action.trim() {
        "set" => {
            let obj = objective
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Goal objective cannot be empty.".to_string())?;
            Ok(Some(GoalState::new(
                obj.to_string(),
                max_goal_rounds.unwrap_or(default_max),
            )))
        }
        "edit" => {
            let prev = current.ok_or_else(|| "No active goal to edit.".to_string())?;
            let mut next = prev.clone();
            if let Some(obj) = objective.map(str::trim).filter(|s| !s.is_empty()) {
                next.objective = obj.to_string();
            }
            if let Some(max_r) = max_goal_rounds {
                next.max_goal_rounds = max_r.clamp(1, 2000);
                if next.phase == GoalPhase::Blocked
                    && next.blocked_code.as_deref() == Some("round-limit")
                    && next.max_goal_rounds > next.rounds_used
                {
                    next.phase = GoalPhase::Active;
                    next.blocked_code = None;
                    next.blocked_reason = None;
                }
            }
            next.revision += 1;
            next.updated_at = now;
            Ok(Some(next))
        }
        "pause" => {
            let prev = current.ok_or_else(|| "No goal to pause.".to_string())?;
            let mut next = prev.clone();
            next.phase = GoalPhase::Paused;
            next.revision += 1;
            next.updated_at = now;
            Ok(Some(next))
        }
        "resume" => {
            let prev = current.ok_or_else(|| "No goal to resume.".to_string())?;
            let mut next = prev.clone();
            if let Some(max_r) = max_goal_rounds {
                next.max_goal_rounds = max_r.clamp(1, 2000);
            } else if next.rounds_used >= next.max_goal_rounds {
                // Allow user `/goal resume` after round-limit by extending cap automatically by +32 rounds
                next.max_goal_rounds = next.rounds_used.saturating_add(32).min(2000);
                if next.max_goal_rounds <= next.rounds_used {
                    return Err("Goal already reached the hard round limit (2000).".to_string());
                }
            }
            next.phase = GoalPhase::Active;
            next.blocked_code = None;
            next.blocked_reason = None;
            next.revision += 1;
            next.updated_at = now;
            Ok(Some(next))
        }
        "complete" => {
            let prev = current.ok_or_else(|| "No goal to complete.".to_string())?;
            let mut next = prev.clone();
            next.phase = GoalPhase::Complete;
            next.blocked_code = None;
            next.blocked_reason = None;
            next.revision += 1;
            next.updated_at = now;
            Ok(Some(next))
        }
        "clear" => Ok(None),
        other => Err(format!("Unsupported human goal action: {other}")),
    }
}

/// Advances one automatic continuation round, or blocks cleanly if `max_goal_rounds` is hit.
pub fn advance_continuation_round(goal: &GoalState) -> (GoalState, bool) {
    let now = Utc::now().timestamp_millis();
    let mut next = goal.clone();
    next.revision += 1;
    next.updated_at = now;
    if next.rounds_used >= next.max_goal_rounds {
        next.phase = GoalPhase::Blocked;
        next.blocked_code = Some("round-limit".to_string());
        next.blocked_reason = Some(format!(
            "Goal reached its configured limit of {} rounds.",
            next.max_goal_rounds
        ));
        (next, false)
    } else {
        next.rounds_used += 1;
        (next, true)
    }
}
