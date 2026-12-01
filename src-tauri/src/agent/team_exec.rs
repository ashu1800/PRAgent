use std::sync::Arc;

use serde_json::{json, Value};

use crate::agent::runner::{AgentStreamEvent, EventSink};
use crate::agent::state::AppRuntimeState;
use crate::config::settings::PiSettings;
use crate::error::{AppError, AppResult};
use crate::llm::ToolResultContentPart;
use crate::session::manager::SessionManager;
use crate::session::schema::SessionPayload;
use crate::session::task_evidence::TeamCompletion;
use crate::session::team::{
    CreateTeamTaskRequest, TeamState, TeamTaskAction, TeamTaskStatus, TeamTaskView, TeamView,
    UpdateTeamTaskRequest,
};
use crate::tools::ToolExecutionOutput;

fn ok_json(val: Value, details: Option<Value>) -> ToolExecutionOutput {
    ToolExecutionOutput {
        content: vec![ToolResultContentPart::Text {
            text: serde_json::to_string(&val).unwrap_or_else(|_| "{}".to_string()),
        }],
        is_error: false,
        details,
    }
}

fn err_text(msg: impl Into<String>) -> ToolExecutionOutput {
    ToolExecutionOutput {
        content: vec![ToolResultContentPart::Text { text: msg.into() }],
        is_error: true,
        details: None,
    }
}

fn task_view_to_json(task: &TeamTaskView) -> Value {
    let mut obj = json!({
        "id": task.id,
        "revision": task.revision,
        "subject": task.subject,
        "description": task.description,
        "status": task.status.as_str(),
        "blockedBy": task.blocked_by,
        "writeScopes": task.write_scopes,
        "ready": task.ready,
        "writeScopeWarnings": task.write_scope_warnings,
    });
    if let Some(ref owner) = task.owner_name {
        obj["owner"] = Value::String(owner.clone());
    } else if let Some(ref owner_id) = task.owner_id {
        obj["owner"] = Value::String(owner_id.clone());
    }
    obj
}

fn emit_team_update(
    root_id: &str,
    root_handle: Option<&crate::agent::state::ActiveRunHandle>,
    channel: &EventSink,
    view: &TeamView,
) {
    let ev = AgentStreamEvent::TeamUpdated {
        session_id: root_id.to_string(),
        team: view.clone(),
    };
    if let Some(handle) = root_handle {
        handle.emit_event(ev);
    } else {
        channel.send(ev);
    }
}

fn parse_string_array(args: &Value, key: &str) -> Result<Option<Vec<String>>, String> {
    let Some(val) = args.get(key) else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let arr = val
        .as_array()
        .ok_or_else(|| format!("TEAM_INVALID_ARGUMENT: {key} must be an array of strings"))?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item
            .as_str()
            .ok_or_else(|| format!("TEAM_INVALID_ARGUMENT: {key} entries must be strings"))?;
        out.push(s.to_string());
    }
    Ok(Some(out))
}

fn parse_action(raw: &str) -> Result<TeamTaskAction, String> {
    match raw.trim() {
        "claim" => Ok(TeamTaskAction::Claim),
        "release" => Ok(TeamTaskAction::Release),
        "edit" => Ok(TeamTaskAction::Edit),
        "set_dependencies" => Ok(TeamTaskAction::SetDependencies),
        "complete" => Ok(TeamTaskAction::Complete),
        "reopen" => Ok(TeamTaskAction::Reopen),
        "reassign" => Ok(TeamTaskAction::Reassign),
        "delete" => Ok(TeamTaskAction::Delete),
        other => Err(format!(
            "TEAM_INVALID_ARGUMENT: unsupported action {other:?}"
        )),
    }
}

pub struct TeamToolExecCtx<'a> {
    pub state: &'a Arc<AppRuntimeState>,
    pub caller_session_id: &'a str,
    pub settings: &'a PiSettings,
    pub channel: &'a EventSink,
    pub assistant_entry_id: &'a str,
    pub tool_call_id: &'a str,
}

/// Locks the root session, rebuilds the Team board from its event log, and runs `f` while
/// held. Every mutation does its rebuild → CAS → append under this one lock, so concurrent
/// tool calls from different agents serialize and the revision check is authoritative.
async fn with_team_state<T>(
    root_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    default_enabled: bool,
    f: impl FnOnce(&mut SessionManager, TeamState) -> AppResult<T>,
) -> Result<T, String> {
    let mut root_mgr = root_arc.lock().await;
    let team_state = root_mgr.rebuild_team_state(default_enabled);
    if !team_state.is_enabled() {
        return Err("Agent Team mode is disabled in this session.".to_string());
    }
    f(&mut root_mgr, team_state).map_err(|e| e.to_string())
}

pub async fn handle_team_tool(
    ctx: TeamToolExecCtx<'_>,
    tool_name: &str,
    tc_args: &Value,
) -> AppResult<ToolExecutionOutput> {
    let TeamToolExecCtx {
        state,
        caller_session_id,
        settings,
        channel,
        assistant_entry_id,
        tool_call_id,
    } = ctx;
    let sub_cfg = settings.subagent.clone().unwrap_or_default();
    let default_enabled = sub_cfg.is_enabled() && sub_cfg.is_team_enabled();

    let (root_id, actor, root_arc, root_handle) =
        match state.subagents.resolve_team_context(caller_session_id) {
            Ok(ctx) => ctx,
            Err(err) => return Ok(err_text(err)),
        };

    match tool_name {
        "team_task_create" => {
            let subject = tc_args
                .get("subject")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let description = tc_args
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let blocked_by = match parse_string_array(tc_args, "blocked_by") {
                Ok(v) => v.unwrap_or_default(),
                Err(e) => return Ok(err_text(e)),
            };
            let write_scopes = match parse_string_array(tc_args, "write_scopes") {
                Ok(v) => v.unwrap_or_default(),
                Err(e) => return Ok(err_text(e)),
            };

            let (full_view, created_view) =
                match with_team_state(&root_arc, default_enabled, |root_mgr, team_state| {
                    let created = team_state
                        .prepare_create(CreateTeamTaskRequest {
                            subject,
                            description,
                            blocked_by,
                            write_scopes,
                        })
                        .map_err(AppError::Session)?;
                    root_mgr.append_payload(SessionPayload::TeamTaskUpdate {
                        task: created.clone(),
                        completion: None,
                    })?;
                    let next_state = root_mgr.rebuild_team_state(default_enabled);
                    let created_view = next_state.get_task_view(&created.id).map_err(|e| {
                        AppError::Session(format!("Failed to project created task: {e}"))
                    })?;
                    Ok((next_state.to_view(), created_view))
                })
                .await
                {
                    Ok(v) => v,
                    Err(e) => return Ok(err_text(e)),
                };

            emit_team_update(&root_id, root_handle.as_ref(), channel, &full_view);
            Ok(ok_json(task_view_to_json(&created_view), None))
        }
        "team_task_list" => {
            let status_filter = match tc_args
                .get("status")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                None => None,
                Some("pending") => Some(TeamTaskStatus::Pending),
                Some("in_progress") => Some(TeamTaskStatus::InProgress),
                Some("completed") => Some(TeamTaskStatus::Completed),
                Some(other) => {
                    return Ok(err_text(format!(
                        "TEAM_INVALID_ARGUMENT: unsupported status filter {other:?}"
                    )))
                }
            };
            let owner_filter = tc_args
                .get("owner")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let unowned_filter = tc_args.get("unowned").and_then(|v| v.as_bool());
            if owner_filter.is_some() && unowned_filter.is_some() {
                return Ok(err_text(
                    "TEAM_INVALID_ARGUMENT: owner and unowned filters cannot be combined",
                ));
            }
            let ready_filter = tc_args.get("ready").and_then(|v| v.as_bool());
            let cursor = tc_args.get("cursor").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let limit = tc_args
                .get("limit")
                .and_then(|v| v.as_u64())
                .unwrap_or(50)
                .clamp(1, 100) as usize;

            let resolved_owner_id = match owner_filter {
                None => None,
                Some(owner_ref) => match state.subagents.resolve_name(caller_session_id, owner_ref)
                {
                    Ok(id) => Some(id),
                    Err(e) => return Ok(err_text(e)),
                },
            };

            let view = match with_team_state(&root_arc, default_enabled, |_, team_state| {
                Ok(team_state.to_view())
            })
            .await
            {
                Ok(v) => v,
                Err(e) => return Ok(err_text(e)),
            };

            let filtered: Vec<TeamTaskView> = view
                .tasks
                .into_iter()
                .filter(|task| {
                    status_filter.is_none_or(|st| task.status == st)
                        && resolved_owner_id
                            .as_ref()
                            .is_none_or(|oid| task.owner_id.as_deref() == Some(oid.as_str()))
                        && unowned_filter.is_none_or(|u| task.owner_id.is_none() == u)
                        && ready_filter.is_none_or(|r| task.ready == r)
                })
                .collect();

            let page: Vec<Value> = filtered
                .iter()
                .skip(cursor)
                .take(limit)
                .map(task_view_to_json)
                .collect();
            let next_cursor = if cursor.saturating_add(limit) < filtered.len() {
                Some(cursor + limit)
            } else {
                None
            };

            let mut out = json!({ "tasks": page });
            if let Some(nc) = next_cursor {
                out["nextCursor"] = json!(nc);
            }
            Ok(ok_json(out, None))
        }
        "team_task_get" => {
            let task_id = tc_args
                .get("task_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let Some(task_id) = task_id else {
                return Ok(err_text("TEAM_INVALID_ARGUMENT: task_id is required"));
            };

            let task = match with_team_state(&root_arc, default_enabled, |_, team_state| {
                let view = team_state
                    .get_task_view(task_id)
                    .map_err(AppError::Session)?;
                if view.status == TeamTaskStatus::Deleted {
                    return Err(AppError::Session(format!(
                        "TEAM_TASK_NOT_FOUND: task {task_id:?} was deleted"
                    )));
                }
                Ok(view)
            })
            .await
            {
                Ok(v) => v,
                Err(e) => return Ok(err_text(e)),
            };
            Ok(ok_json(task_view_to_json(&task), None))
        }
        "team_task_update" => {
            let Some(task_id) = tc_args
                .get("task_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
            else {
                return Ok(err_text("TEAM_INVALID_ARGUMENT: task_id is required"));
            };
            let Some(expected_revision) = tc_args.get("expected_revision").and_then(|v| v.as_u64())
            else {
                return Ok(err_text(
                    "TEAM_INVALID_ARGUMENT: expected_revision must be an integer",
                ));
            };
            let raw_action = tc_args.get("action").and_then(|v| v.as_str()).unwrap_or("");
            let action = match parse_action(raw_action) {
                Ok(a) => a,
                Err(e) => return Ok(err_text(e)),
            };

            // Only `edit` and `set_dependencies` consume mutable task fields; the other
            // transitions ignore them, so a stray value must not fail the call.
            let editable = matches!(
                action,
                TeamTaskAction::Edit | TeamTaskAction::SetDependencies
            );
            let subject = if editable {
                tc_args
                    .get("subject")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
            } else {
                None
            };
            let description = if editable {
                tc_args
                    .get("description")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
            } else {
                None
            };
            let (blocked_by, write_scopes) = if editable {
                let deps = match parse_string_array(tc_args, "blocked_by") {
                    Ok(v) => v,
                    Err(e) => return Ok(err_text(e)),
                };
                let scopes = match parse_string_array(tc_args, "write_scopes") {
                    Ok(v) => v,
                    Err(e) => return Ok(err_text(e)),
                };
                (deps, scopes)
            } else {
                (None, None)
            };

            let resolved_owner = if action == TeamTaskAction::Reassign {
                match tc_args
                    .get("owner")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    None => None,
                    Some(target_ref) => {
                        match state
                            .subagents
                            .resolve_team_assignee(&root_id, target_ref)
                            .await
                        {
                            Ok(pair) => Some(pair),
                            Err(e) => return Ok(err_text(e)),
                        }
                    }
                }
            } else {
                None
            };

            let (full_view, task_view) =
                match with_team_state(&root_arc, default_enabled, |root_mgr, team_state| {
                    let updated = team_state
                        .prepare_update(
                            &actor,
                            UpdateTeamTaskRequest {
                                task_id: task_id.clone(),
                                expected_revision,
                                action,
                                subject,
                                description,
                                blocked_by,
                                write_scopes,
                                owner: resolved_owner,
                            },
                        )
                        .map_err(AppError::Session)?;
                    let completion = (action == TeamTaskAction::Complete).then(|| TeamCompletion {
                        root_session_id: root_id.clone(),
                        session_id: actor.session_id.clone(),
                        agent_name: actor.name.clone(),
                        assistant_entry_id: assistant_entry_id.to_string(),
                        tool_call_id: tool_call_id.to_string(),
                    });
                    root_mgr.append_payload(SessionPayload::TeamTaskUpdate {
                        task: updated,
                        completion,
                    })?;
                    let next_state = root_mgr.rebuild_team_state(default_enabled);
                    // A just-deleted task still projects (ready=false, no warnings), so every
                    // transition echoes the same shape.
                    let view = next_state.get_task_view(&task_id).map_err(|e| {
                        AppError::Session(format!("Failed to project updated task: {e}"))
                    })?;
                    Ok((next_state.to_view(), view))
                })
                .await
                {
                    Ok(v) => v,
                    Err(e) => return Ok(err_text(e)),
                };

            emit_team_update(&root_id, root_handle.as_ref(), channel, &full_view);
            Ok(ok_json(task_view_to_json(&task_view), None))
        }
        _ => Ok(err_text(format!("Unknown team tool: {tool_name}"))),
    }
}
