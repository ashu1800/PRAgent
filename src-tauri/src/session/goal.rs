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
    /// Milliseconds accumulated while the goal was in the `active` phase.
    #[serde(default)]
    pub active_ms: i64,
    /// Start of the current active span; absent while paused, blocked, or complete.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_since: Option<i64>,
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
            active_ms: 0,
            active_since: Some(now),
        }
    }

    fn enter_phase(&mut self, phase: GoalPhase, now: i64) {
        if self.phase == GoalPhase::Active && phase != GoalPhase::Active {
            if let Some(started) = self.active_since.take() {
                self.active_ms = self
                    .active_ms
                    .saturating_add(now.saturating_sub(started).max(0));
            }
        } else if self.phase != GoalPhase::Active && phase == GoalPhase::Active {
            self.active_since = Some(now);
        }
        self.phase = phase;
        if phase == GoalPhase::Active {
            if self.active_since.is_none() {
                self.active_since = Some(now);
            }
        } else {
            self.active_since = None;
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
/// Shared `edit` transition for the model and human entry points.
fn apply_goal_edit(
    next: &mut GoalState,
    objective: Option<&str>,
    max_goal_rounds: Option<u32>,
    now: i64,
) {
    if let Some(obj) = objective.map(str::trim).filter(|s| !s.is_empty()) {
        next.objective = obj.to_string();
    }
    if let Some(max_r) = max_goal_rounds {
        next.max_goal_rounds = max_r.clamp(1, 2000);
        // Clear stale round-limit block when cap is raised above rounds_used
        if next.phase == GoalPhase::Blocked
            && next.blocked_code.as_deref() == Some("round-limit")
            && next.max_goal_rounds > next.rounds_used
        {
            next.enter_phase(GoalPhase::Active, now);
            next.blocked_code = None;
            next.blocked_reason = None;
        }
    }
}

/// Shared `pause` transition: clone, flip phase, and bump revision/time.
fn paused_goal(prev: &GoalState, now: i64) -> GoalState {
    let mut next = prev.clone();
    next.enter_phase(GoalPhase::Paused, now);
    next.revision += 1;
    next.updated_at = now;
    next
}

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
        "edit" => apply_goal_edit(
            &mut next,
            args.objective.as_deref(),
            args.max_goal_rounds,
            now,
        ),
        "pause" => {
            next.enter_phase(GoalPhase::Paused, now);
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
            next.enter_phase(GoalPhase::Active, now);
            next.blocked_code = None;
            next.blocked_reason = None;
        }
        "complete" => {
            // Tolerate echoed unchanged objective/max_goal_rounds fields gracefully
            next.enter_phase(GoalPhase::Complete, now);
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
            next.enter_phase(GoalPhase::Blocked, now);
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
/// Pauses an `Active` goal when the user stops the run.
///
/// Stopping the conversation must also stop the autonomous goal loop: otherwise
/// the next turn ends with a `<goal_continue>` nudge and rounds keep spawning on
/// their own. Non-active phases (paused / blocked / complete) are left untouched.
pub fn pause_goal_on_abort(current: Option<&GoalState>) -> Option<GoalState> {
    let prev = current.filter(|goal| goal.phase == GoalPhase::Active)?;
    Some(paused_goal(prev, Utc::now().timestamp_millis()))
}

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
            apply_goal_edit(&mut next, objective, max_goal_rounds, now);
            next.revision += 1;
            next.updated_at = now;
            Ok(Some(next))
        }
        "pause" => {
            let prev = current.ok_or_else(|| "No goal to pause.".to_string())?;
            Ok(Some(paused_goal(prev, now)))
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
            next.enter_phase(GoalPhase::Active, now);
            next.blocked_code = None;
            next.blocked_reason = None;
            next.revision += 1;
            next.updated_at = now;
            Ok(Some(next))
        }
        "complete" => {
            let prev = current.ok_or_else(|| "No goal to complete.".to_string())?;
            let mut next = prev.clone();
            next.enter_phase(GoalPhase::Complete, now);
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
        next.enter_phase(GoalPhase::Blocked, now);
        next.blocked_code = Some("round-limit".to_string());
        next.blocked_reason = Some(format!(
            "Goal reached its configured limit of {} rounds.",
            next.max_goal_rounds
        ));
        (next, false)
    } else {
        next.rounds_used += 1;
        if next.active_since.is_none() {
            next.active_since = Some(now);
        }
        (next, true)
    }
}

#[cfg(test)]
mod tests {
    use super::{pause_goal_on_abort, paused_goal, GoalPhase, GoalState};

    #[test]
    fn pauses_an_active_goal_and_bumps_revision() {
        let goal = GoalState::new("finish the task".to_string(), 32);
        let paused = pause_goal_on_abort(Some(&goal)).expect("active goal pauses");
        assert_eq!(paused.phase, GoalPhase::Paused);
        assert_eq!(paused.revision, goal.revision + 1);
        assert_eq!(paused.goal_id, goal.goal_id);
        assert!(paused.updated_at >= goal.updated_at);
    }

    #[test]
    fn leaves_non_active_phases_untouched() {
        for phase in [GoalPhase::Paused, GoalPhase::Blocked, GoalPhase::Complete] {
            let mut goal = GoalState::new("obj".to_string(), 8);
            goal.phase = phase;
            assert_eq!(pause_goal_on_abort(Some(&goal)), None);
        }
        assert_eq!(pause_goal_on_abort(None), None);
    }

    #[test]
    fn accumulates_active_time_only_and_freezes_outside_active() {
        let mut goal = GoalState::new("obj".to_string(), 8);
        let start = 1_000_000;
        goal.created_at = start;
        goal.updated_at = start;
        goal.active_ms = 0;
        goal.active_since = Some(start);

        let paused = paused_goal(&goal, start + 2_500);
        assert_eq!(paused.phase, GoalPhase::Paused);
        assert_eq!(paused.active_ms, 2_500);
        assert_eq!(paused.active_since, None);

        let mut resumed = paused.clone();
        resumed.enter_phase(GoalPhase::Active, start + 10_000);
        assert_eq!(resumed.active_ms, 2_500);
        assert_eq!(resumed.active_since, Some(start + 10_000));

        let mut blocked = resumed.clone();
        blocked.enter_phase(GoalPhase::Blocked, start + 13_000);
        assert_eq!(blocked.active_ms, 5_500);
        assert_eq!(blocked.active_since, None);
    }

    #[test]
    fn deserializes_legacy_goal_without_active_timing_fields() {
        let legacy = r#"{
            "goalId": "g1",
            "revision": 1,
            "objective": "legacy",
            "phase": "paused",
            "roundsUsed": 0,
            "maxGoalRounds": 8,
            "createdAt": 1,
            "updatedAt": 2
        }"#;
        let goal: GoalState = serde_json::from_str(legacy).expect("legacy goal");
        assert_eq!(goal.active_ms, 0);
        assert_eq!(goal.active_since, None);
    }
}
