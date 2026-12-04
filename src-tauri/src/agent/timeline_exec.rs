use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use chrono::Utc;
use serde_json::{json, Value};

use crate::agent::runner::{AgentStreamEvent, EventSink};
use crate::config::settings::PiSettings;
use crate::error::AppResult;
use crate::llm::ToolResultContentPart;
use crate::session::manager::SessionManager;
use crate::session::schema::SessionPayload;
use crate::session::timeline::{
    build_task_receipt, measure_all, new_id, patch_tasks, priorities_of, prioritized_tasks,
    readable_tree_json, validate_id, AnnotationTarget, TaskStatus, TimelineTaskPatch, TimelineTree,
    DEFAULT_MAX_TASKS, DEFAULT_MAX_TREES,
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

pub async fn handle_timeline_tool(
    tool_name: &str,
    tc_id: &str,
    tc_args: &Value,
    session_arc: &Arc<tokio::sync::Mutex<SessionManager>>,
    settings: &PiSettings,
    channel: &EventSink,
) -> AppResult<ToolExecutionOutput> {
    let mut mgr = session_arc.lock().await;
    let session_id = mgr.header.id.clone();
    let built = mgr.build_context(settings);
    let view = built.timeline_state.view;
    let max_tasks = DEFAULT_MAX_TASKS;
    let max_trees = DEFAULT_MAX_TREES;

    match tool_name {
        "timeline_tree" => {
            let action = tc_args
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            match action {
                "start" => {
                    if tc_args
                        .get("id")
                        .and_then(|v| v.as_str())
                        .is_some_and(|s| !s.trim().is_empty())
                    {
                        return Ok(err_text("The host assigns new tree IDs."));
                    }
                    let title = match tc_args.get("title").and_then(|v| v.as_str()).map(str::trim) {
                        Some(t) if !t.is_empty() && t.chars().count() <= 120 => t.to_string(),
                        _ => return Ok(err_text("title must be 1–120 characters.")),
                    };
                    let description = match tc_args.get("description") {
                        None | Some(Value::Null) => String::new(),
                        Some(Value::String(s)) if s.trim().chars().count() <= 320 => {
                            s.trim().to_string()
                        }
                        _ => return Ok(err_text("description must be at most 320 characters.")),
                    };
                    let id = new_id("tree", Some(tc_id));
                    if !view.trees.iter().any(|t| t.id == id) {
                        if view.trees.len() >= max_trees {
                            return Ok(err_text(format!("At most {max_trees} task trees.")));
                        }
                        let tree = TimelineTree {
                            id: id.clone(),
                            title,
                            description,
                            tasks: Vec::new(),
                            created_at: Utc::now().timestamp_millis(),
                            last_task_update: None,
                        };
                        mgr.append_payload(SessionPayload::TimelineTreeUpdate {
                            call_id: tc_id.to_string(),
                            tree,
                            receipt: None,
                        })?;
                    }
                }
                "select" => {
                    if tc_args.get("title").is_some_and(|v| !v.is_null())
                        || tc_args.get("description").is_some_and(|v| !v.is_null())
                    {
                        return Ok(err_text("Select accepts only an ID."));
                    }
                    let raw_id = tc_args.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let id = match validate_id(raw_id, "id") {
                        Ok(v) => v,
                        Err(e) => return Ok(err_text(e)),
                    };
                    if !view.trees.iter().any(|t| t.id == id) {
                        return Ok(err_text("Unknown task tree."));
                    }
                    mgr.append_payload(SessionPayload::TimelineSelect {
                        call_id: tc_id.to_string(),
                        tree_id: id,
                    })?;
                }
                _ => return Ok(err_text("action must be \"start\" or \"select\".")),
            }

            let updated_view = mgr.build_context(settings).timeline_state.view;
            channel.send(AgentStreamEvent::TimelineUpdated {
                session_id,
                timeline: updated_view.clone(),
            });
            let trees_summary: Vec<Value> = updated_view
                .trees
                .iter()
                .map(|t| json!({ "id": t.id, "title": t.title }))
                .collect();
            Ok(ok_json(
                json!({
                    "activeTree": updated_view.active_tree_id,
                    "trees": trees_summary,
                }),
                None,
            ))
        }
        "timeline_task_create" | "timeline_task_update" => {
            let is_create = tool_name == "timeline_task_create";
            let requested = match tc_args.get("tree") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => match validate_id(s, "tree") {
                    Ok(v) => Some(v),
                    Err(e) => return Ok(err_text(e)),
                },
                _ => return Ok(err_text("tree must be a string.")),
            };
            let target_tree_id = requested.clone().or_else(|| view.active_tree_id.clone());
            let Some(tree) = target_tree_id
                .as_deref()
                .and_then(|tid| view.trees.iter().find(|t| t.id == tid))
            else {
                return Ok(err_text(if requested.is_none() {
                    "Start a tree with timeline_tree first."
                } else {
                    "Unknown task tree."
                }));
            };

            let raw_tasks = match tc_args.get("tasks") {
                Some(v) => v.clone(),
                None => return Ok(err_text("tasks array is required.")),
            };
            let patches: Vec<TimelineTaskPatch> = match serde_json::from_value(raw_tasks) {
                Ok(p) => p,
                Err(e) => return Ok(err_text(format!("Invalid tasks argument: {e}"))),
            };

            // The two tools are mutually exclusive on purpose: a create batch that reuses an
            // existing id would silently turn into an update (and vice-versa a typo in an update
            // would spawn a title-less task), so reject the mismatch up front.
            let existing: HashSet<&str> = tree.tasks.iter().map(|t| t.id.as_str()).collect();
            if let Some(bad) = patches
                .iter()
                .find(|p| existing.contains(p.id.as_str()) == is_create)
            {
                return Ok(err_text(if is_create {
                    format!(
                        "Task id '{}' already exists; update it with timeline_task_update instead.",
                        bad.id
                    )
                } else {
                    let existing_hint = if tree.tasks.is_empty() {
                        "This tree currently has no tasks.".to_string()
                    } else {
                        let listed: Vec<&str> =
                            tree.tasks.iter().take(12).map(|t| t.id.as_str()).collect();
                        if tree.tasks.len() > 12 {
                            format!(
                                "Existing ids: {} (+{} more).",
                                listed.join(", "),
                                tree.tasks.len() - 12
                            )
                        } else {
                            format!("Existing ids: {}.", listed.join(", "))
                        }
                    };
                    format!(
                        "Task id '{}' does not exist in this tree; create it with timeline_task_create (with a `title`), or check the existing ids. {}",
                        bad.id, existing_hint
                    )
                }));
            }
            if is_create {
                if let Some(bad) = patches
                    .iter()
                    .find(|p| p.title.as_deref().is_none_or(|t| t.trim().is_empty()))
                {
                    return Ok(err_text(format!(
                        "New task '{}' is missing required `title` (1–120 chars).",
                        bad.id
                    )));
                }
            }

            let at = Utc::now().timestamp_millis();
            let patched_tasks = match patch_tasks(&tree.tasks, &patches, at, max_tasks, false) {
                Ok(t) => t,
                Err(e) => return Ok(err_text(e)),
            };
            let receipt = build_task_receipt(tree, &patched_tasks, &patches, at);
            let mut next_tree = tree.clone();
            next_tree.tasks = patched_tasks
                .into_iter()
                .map(|mut t| {
                    t.history.clear();
                    t
                })
                .collect();
            if receipt.is_some() {
                next_tree.last_task_update = Some(at);
            }
            let edited_id = next_tree.id.clone();

            mgr.append_payload(SessionPayload::TimelineTreeUpdate {
                call_id: tc_id.to_string(),
                tree: next_tree,
                receipt: receipt.clone(),
            })?;

            let updated_view = mgr.build_context(settings).timeline_state.view;
            channel.send(AgentStreamEvent::TimelineUpdated {
                session_id,
                timeline: updated_view.clone(),
            });

            let current_tree = updated_view.trees.iter().find(|t| t.id == edited_id);
            let progress = current_tree.and_then(|t| {
                measure_all(&t.tasks)
                    .get(&None)
                    .map(|m| json!({ "progress": m.progress, "status": m.status }))
            });
            let (groups, open_leaves) = current_tree.map_or((Vec::new(), Vec::new()), |t| {
                let active_parents: HashSet<&str> = t
                    .tasks
                    .iter()
                    .filter(|task| task.status != TaskStatus::Retired)
                    .filter_map(|task| task.parent.as_deref())
                    .collect();
                let groups: Vec<&str> = t
                    .tasks
                    .iter()
                    .filter(|task| {
                        task.status != TaskStatus::Retired
                            && active_parents.contains(task.id.as_str())
                    })
                    .map(|task| task.id.as_str())
                    .collect();
                let open_leaves: Vec<Value> = t
                    .tasks
                    .iter()
                    .filter(|task| {
                        task.status != TaskStatus::Retired
                            && task.status != TaskStatus::Done
                            && !active_parents.contains(task.id.as_str())
                    })
                    .take(12)
                    .map(|task| json!({ "id": task.id, "status": task.status }))
                    .collect();
                (groups, open_leaves)
            });
            let priorities = prioritized_tasks(&updated_view.trees, 12);

            Ok(ok_json(
                json!({
                    "tree": edited_id,
                    "progress": progress,
                    "groups": groups,
                    "openLeaves": open_leaves,
                    "priorities": priorities,
                }),
                Some(json!({ "timeline": receipt })),
            ))
        }
        "timeline_pull" => {
            let requested = match tc_args.get("tree") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => match validate_id(s, "tree") {
                    Ok(v) => Some(v),
                    Err(e) => return Ok(err_text(e)),
                },
                _ => return Ok(err_text("tree must be a string.")),
            };
            let target_id = requested.clone().or_else(|| view.active_tree_id.clone());
            let tree = target_id
                .as_deref()
                .and_then(|tid| view.trees.iter().find(|t| t.id == tid));
            if requested.is_some() && tree.is_none() {
                return Ok(err_text("Unknown task tree."));
            }
            let default_limit = max_tasks.min(12) as i64;
            let limit = match tc_args.get("limit") {
                None | Some(Value::Null) => default_limit as usize,
                Some(Value::Number(n)) => match n.as_i64() {
                    Some(v) if v >= 1 && v <= max_tasks as i64 => v as usize,
                    _ => return Ok(err_text(format!("limit must be 1–{max_tasks}."))),
                },
                _ => return Ok(err_text(format!("limit must be 1–{max_tasks}."))),
            };

            let readable = tree.map(readable_tree_json);
            let mut counts =
                json!({ "active": 0, "pending": 0, "blocked": 0, "paused": 0, "done": 0 });
            let mut work_rows: Vec<(String, i32, Value)> = Vec::new();
            let mut blocked_rows: Vec<(String, i32, Value)> = Vec::new();
            let mut leaf_count = 0usize;

            if let Some(t) = tree {
                let prios = priorities_of(&t.tasks);
                let parents: HashSet<&str> = t
                    .tasks
                    .iter()
                    .filter(|item| item.status != TaskStatus::Retired)
                    .filter_map(|item| item.parent.as_deref())
                    .collect();

                for task in &t.tasks {
                    if parents.contains(task.id.as_str()) || task.status == TaskStatus::Retired {
                        continue;
                    }
                    leaf_count += 1;
                    let key = task.status.as_str();
                    if let Some(c) = counts.get_mut(key).and_then(|v| v.as_u64()) {
                        counts[key] = json!(c + 1);
                    }
                    let eff_prio = prios.get(&task.id).copied().flatten();
                    let prio_key = eff_prio.map(|p| p.as_str()).unwrap_or("P4").to_string();
                    let row = json!({
                        "id": task.id,
                        "parent": task.parent,
                        "title": task.title,
                        "status": task.status,
                        "done": task.done,
                        "note": task.note,
                        "priority": eff_prio,
                    });
                    match task.status {
                        TaskStatus::Active => work_rows.push((prio_key, 0, row)),
                        TaskStatus::Pending => work_rows.push((prio_key, 1, row)),
                        TaskStatus::Blocked => blocked_rows.push((prio_key, 2, row)),
                        _ => {}
                    }
                }
            }

            let paused_count = counts.get("paused").and_then(|v| v.as_u64()).unwrap_or(0);
            let next_category = if !work_rows.is_empty() {
                "work"
            } else if !blocked_rows.is_empty() {
                "recheck-blocked"
            } else if paused_count > 0 {
                "paused"
            } else if leaf_count > 0 {
                "done"
            } else {
                "plan"
            };

            let mut candidates = if work_rows.is_empty() {
                blocked_rows
            } else {
                work_rows
            };
            candidates.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
            let total = candidates.len();
            let has_more = total > limit;
            let tasks: Vec<Value> = candidates
                .into_iter()
                .take(limit)
                .map(|(_, _, r)| r)
                .collect();

            let mut payload = json!({
                "tree": readable.as_ref().map(|r| json!({
                    "id": r["id"],
                    "title": r["title"],
                    "progress": r["progress"],
                })),
                "next": next_category,
                "counts": counts,
                "tasks": tasks,
                "total": total,
                "hasMore": has_more,
            });
            if let Some(err) = &view.error {
                payload["error"] = json!(err);
            }
            Ok(ok_json(payload, None))
        }
        "timeline_read" => {
            let tree_arg = tc_args.get("tree").and_then(|v| v.as_str()).map(str::trim);
            let task_arg = tc_args.get("task").and_then(|v| v.as_str()).map(str::trim);
            let report_arg = tc_args
                .get("report")
                .and_then(|v| v.as_str())
                .map(str::trim);
            let annotation_arg = tc_args
                .get("annotation")
                .and_then(|v| v.as_str())
                .map(str::trim);
            let status_arg = tc_args
                .get("status")
                .and_then(|v| v.as_str())
                .map(str::trim);
            let limit_val = tc_args.get("limit").and_then(|v| v.as_i64());

            if annotation_arg.is_some() || report_arg.is_some() {
                if tree_arg.is_some()
                    || task_arg.is_some()
                    || status_arg.is_some()
                    || limit_val.is_some()
                    || (annotation_arg.is_some() && report_arg.is_some())
                {
                    return Ok(err_text(
                        "Read one report or annotation without other filters.",
                    ));
                }
                if let Some(aid) = annotation_arg {
                    let Some(ann) = view.annotations.iter().find(|a| a.id == aid) else {
                        return Ok(err_text("Unknown user annotation."));
                    };
                    let ctx_val = match &ann.target {
                        AnnotationTarget::Report { report } => view
                            .reports
                            .iter()
                            .find(|r| r.id == *report)
                            .and_then(|r| serde_json::to_value(r).ok()),
                        AnnotationTarget::Tree { tree } => view
                            .trees
                            .iter()
                            .find(|t| t.id == *tree)
                            .map(readable_tree_json),
                        AnnotationTarget::Task { tree, task } => {
                            view.trees.iter().find(|t| t.id == *tree).and_then(|t| {
                                let rt = readable_tree_json(t);
                                rt["tasks"]
                                    .as_array()
                                    .and_then(|arr| arr.iter().find(|item| item["id"] == *task))
                                    .cloned()
                            })
                        }
                    };
                    return Ok(ok_json(
                        json!({ "annotation": ann, "context": ctx_val }),
                        None,
                    ));
                }
                if let Some(rid) = report_arg {
                    let Some(report) = view.reports.iter().find(|r| r.id == rid) else {
                        return Ok(err_text("Unknown Timeline report."));
                    };
                    let anns: Vec<_> = view
                        .annotations
                        .iter()
                        .filter(|a| matches!(&a.target, AnnotationTarget::Report { report: r } if r == &report.id))
                        .collect();
                    return Ok(ok_json(
                        json!({ "report": report, "annotations": anns }),
                        None,
                    ));
                }
            }

            let target_tree_id = tree_arg
                .map(|s| s.to_string())
                .or_else(|| view.active_tree_id.clone());
            let tree = target_tree_id
                .as_deref()
                .and_then(|tid| view.trees.iter().find(|t| t.id == tid));
            if tree_arg.is_some() && tree.is_none() {
                return Ok(err_text("Unknown task tree."));
            }
            let readable = tree.map(readable_tree_json);

            if status_arg.is_some() || limit_val.is_some() {
                if task_arg.is_some() {
                    return Ok(err_text("Use either task or a status query."));
                }
                let status_filter = status_arg.unwrap_or("unfinished");
                let limit = match limit_val {
                    None => 12usize,
                    Some(v) if (1..=50).contains(&v) => v as usize,
                    _ => return Ok(err_text("limit must be 1–50.")),
                };
                let mut matched: Vec<(String, Value)> = Vec::new();
                if let (Some(t), Some(rt)) = (tree, &readable) {
                    if let Some(arr) = rt["tasks"].as_array() {
                        for item in arr {
                            if item["kind"] != "leaf" {
                                continue;
                            }
                            let st = item["status"].as_str().unwrap_or("");
                            let ok = if status_filter == "unfinished" {
                                st != "done" && st != "retired"
                            } else {
                                st == status_filter
                            };
                            if !ok {
                                continue;
                            }
                            let id_str = item["id"].as_str().unwrap_or("");
                            let open_anns = view
                                .annotations
                                .iter()
                                .filter(|a| {
                                    a.reply.is_none()
                                        && matches!(&a.target, AnnotationTarget::Task { tree: tr, task: tk } if tr == &t.id && tk == id_str)
                                })
                                .count();
                            let eff = item["effectivePriority"]
                                .as_str()
                                .unwrap_or("P4")
                                .to_string();
                            matched.push((
                                eff,
                                json!({
                                    "id": item["id"],
                                    "parent": item["parent"],
                                    "title": item["title"],
                                    "status": item["status"],
                                    "done": item["done"],
                                    "note": item["note"],
                                    "priority": item["priority"],
                                    "effectivePriority": item["effectivePriority"],
                                    "openAnnotations": open_anns,
                                }),
                            ));
                        }
                    }
                }
                matched.sort_by(|a, b| a.0.cmp(&b.0));
                let total = matched.len();
                let tasks: Vec<Value> = matched.into_iter().take(limit).map(|(_, v)| v).collect();
                return Ok(ok_json(
                    json!({
                        "tree": readable.as_ref().map(|r| json!({
                            "id": r["id"],
                            "title": r["title"],
                            "progress": r["progress"],
                        })),
                        "tasks": tasks,
                        "total": total,
                        "hasMore": total > limit,
                    }),
                    None,
                ));
            }

            let found_task = match (task_arg, &readable) {
                (Some(tid), Some(rt)) => {
                    let found = rt["tasks"]
                        .as_array()
                        .and_then(|arr| arr.iter().find(|item| item["id"] == tid))
                        .cloned();
                    if found.is_none() {
                        return Ok(err_text("Unknown task."));
                    }
                    found
                }
                (Some(_), None) => return Ok(err_text("Unknown task.")),
                (None, _) => None,
            };

            let trees_summary: Vec<Value> = view
                .trees
                .iter()
                .map(|t| json!({ "id": t.id, "title": t.title }))
                .collect();
            let recent_reports: Vec<_> = view
                .reports
                .iter()
                .rev()
                .take(3)
                .cloned()
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect();
            let filtered_anns: Vec<_> = view
                .annotations
                .iter()
                .filter(|a| match &a.target {
                    AnnotationTarget::Report { .. } => false,
                    AnnotationTarget::Tree { tree: tid } => {
                        tree.is_some_and(|t| t.id == *tid) && task_arg.is_none()
                    }
                    AnnotationTarget::Task { tree: tid, task } => {
                        tree.is_some_and(|t| t.id == *tid)
                            && task_arg.is_none_or(|wanted| wanted == task)
                    }
                })
                .collect();

            let mut out = json!({
                "tree": if found_task.is_some() {
                    readable.as_ref().map(|r| json!({
                        "id": r["id"],
                        "title": r["title"],
                        "progress": r["progress"],
                    }))
                } else {
                    readable
                },
                "trees": trees_summary,
                "reports": {
                    "total": view.reports.len(),
                    "recent": recent_reports,
                },
                "annotations": filtered_anns,
                "error": view.error,
            });
            if let Some(tk) = found_task {
                out["task"] = tk;
            }
            Ok(ok_json(out, None))
        }
        "timeline_reply" => {
            let id = match tc_args.get("id").and_then(|v| v.as_str()).map(str::trim) {
                Some(s) if !s.is_empty() => s.to_string(),
                _ => return Ok(err_text("id is required.")),
            };
            let text = match tc_args.get("text").and_then(|v| v.as_str()).map(str::trim) {
                Some(s) if !s.is_empty() && s.chars().count() <= 4000 => s.to_string(),
                _ => return Ok(err_text("text must be 1–4000 characters.")),
            };
            let Some(existing) = view.annotations.iter().find(|a| a.id == id) else {
                return Ok(err_text("Unknown user annotation."));
            };
            if let Some(prev_reply) = &existing.reply {
                if prev_reply.text != text {
                    return Ok(err_text("A saved annotation reply cannot be replaced."));
                }
            } else {
                mgr.append_payload(SessionPayload::TimelineAnnotationReply {
                    annotation_id: id.clone(),
                    text,
                    created_at: Utc::now().timestamp_millis(),
                })?;
            }
            let updated_view = mgr.build_context(settings).timeline_state.view;
            channel.send(AgentStreamEvent::TimelineUpdated {
                session_id,
                timeline: updated_view.clone(),
            });
            let ann = updated_view.annotations.iter().find(|a| a.id == id);
            let out = if let Some(ctrl) = ann.and_then(|a| a.control.as_ref()) {
                let state_str = ctrl
                    .outcome
                    .as_ref()
                    .and_then(|o| serde_json::to_value(o.status).ok())
                    .and_then(|v| v.as_str().map(|s| s.to_string()))
                    .unwrap_or_else(|| "unconfirmed".to_string());
                json!({
                    "annotation": id,
                    "replied": true,
                    "planState": state_str,
                })
            } else {
                json!({
                    "annotation": id,
                    "resolved": true,
                })
            };
            Ok(ok_json(out, None))
        }
        _ => Ok(err_text(format!("Unknown timeline tool: {tool_name}"))),
    }
}

/// Formats turn-start Timeline plan context for `<system-reminder>` without changing
/// the base system prompt prefix. When `include_plan_snapshot` is false (e.g. mid-turn
/// immediately after tool execution), the snapshot is omitted unless open discussions or
/// periodic checkpoint reminders actually require attention.
pub fn build_timeline_turn_reminder(
    view: &crate::session::timeline::TimelineView,
    stale_steps: u32,
    reminder_iterations: u32,
    include_plan_snapshot: bool,
) -> Option<String> {
    const CONTEXT_ITEM_LIMIT: usize = 12;
    const CONTEXT_NOTE_LIMIT: usize = 160;

    let mut sections = Vec::new();
    let mut tree_summaries = Vec::new();

    for tree in &view.trees {
        let prios = priorities_of(&tree.tasks);
        let parents: HashSet<&str> = tree
            .tasks
            .iter()
            .filter(|t| t.status != TaskStatus::Retired)
            .filter_map(|t| t.parent.as_deref())
            .collect();
        let mut unfinished: Vec<_> = tree
            .tasks
            .iter()
            .filter(|t| {
                !parents.contains(t.id.as_str())
                    && !matches!(t.status, TaskStatus::Done | TaskStatus::Retired)
            })
            .collect();
        unfinished.sort_by(|a, b| {
            let pa = prios
                .get(&a.id)
                .copied()
                .flatten()
                .map(|p| p.as_str())
                .unwrap_or("P4");
            let pb = prios
                .get(&b.id)
                .copied()
                .flatten()
                .map(|p| p.as_str())
                .unwrap_or("P4");
            pa.cmp(pb)
        });
        let unfinished_count = unfinished.len();
        let tasks_slice: Vec<_> = unfinished.into_iter().take(CONTEXT_ITEM_LIMIT).collect();
        let by_id: HashMap<&str, &crate::session::timeline::TimelineTask> =
            tree.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
        let mut groups = HashSet::new();
        for task in &tasks_slice {
            let mut parent = task.parent.as_deref();
            while let Some(pid) = parent {
                if groups.len() >= CONTEXT_ITEM_LIMIT || !groups.insert(pid.to_string()) {
                    break;
                }
                parent = by_id.get(pid).and_then(|p| p.parent.as_deref());
            }
        }
        let status = measure_all(&tree.tasks)
            .get(&None)
            .map(|m| m.status)
            .unwrap_or(TaskStatus::Pending);

        let mut obj = serde_json::Map::new();
        obj.insert("id".to_string(), json!(tree.id));
        obj.insert("title".to_string(), json!(tree.title));
        obj.insert("status".to_string(), json!(status));
        if unfinished_count > 0 {
            obj.insert("unfinished".to_string(), json!(unfinished_count));
        }
        if view.active_tree_id.as_deref() == Some(tree.id.as_str()) {
            if !groups.is_empty() {
                let grp_list: Vec<Value> = tree
                    .tasks
                    .iter()
                    .filter(|t| groups.contains(&t.id))
                    .map(|t| {
                        let mut g = json!({ "id": t.id, "title": t.title });
                        if let Some(p) = &t.parent {
                            g["parent"] = json!(p);
                        }
                        g
                    })
                    .collect();
                obj.insert("groups".to_string(), json!(grp_list));
            }
            let task_list: Vec<Value> = tasks_slice
                .iter()
                .map(|t| {
                    let mut item = json!({
                        "id": t.id,
                        "title": t.title,
                        "status": t.status,
                    });
                    if let Some(p) = &t.parent {
                        item["parent"] = json!(p);
                    }
                    if !(t.done[0] == 0.0 && t.done[1] == 1.0) {
                        item["done"] = json!(t.done);
                    }
                    if !t.note.is_empty() {
                        let note_preview: String =
                            t.note.chars().take(CONTEXT_NOTE_LIMIT).collect();
                        item["note"] = json!(note_preview);
                    }
                    if let Some(Some(p)) = prios.get(&t.id) {
                        item["priority"] = json!(p);
                    }
                    item
                })
                .collect();
            obj.insert("tasks".to_string(), json!(task_list));
        }
        tree_summaries.push(Value::Object(obj));
    }

    let open_anns: Vec<_> = view
        .annotations
        .iter()
        .filter(|a| a.reply.is_none() && a.control.as_ref().is_none_or(|c| c.outcome.is_none()))
        .collect();

    if (!tree_summaries.is_empty() && include_plan_snapshot) || !open_anns.is_empty() {
        let prios = prioritized_tasks(&view.trees, 12);
        let mut plan_obj = serde_json::Map::new();
        plan_obj.insert("selectedTree".to_string(), json!(view.active_tree_id));
        plan_obj.insert("trees".to_string(), json!(tree_summaries));
        if !prios.is_empty() {
            plan_obj.insert("priorities".to_string(), json!(prios));
        }
        if !open_anns.is_empty() {
            let ann_items: Vec<Value> = open_anns
                .iter()
                .take(CONTEXT_ITEM_LIMIT)
                .map(|a| {
                    let mut item = json!({ "id": a.id, "target": a.target });
                    if let Some(ctrl) = &a.control {
                        item["requestedAction"] = json!(ctrl.action);
                    }
                    item
                })
                .collect();
            plan_obj.insert("openAnnotations".to_string(), json!(ann_items));
        }
        let mut text = format!(
            "<timeline_state>{}</timeline_state>",
            Value::Object(plan_obj)
        );
        if !open_anns.is_empty() {
            text.push_str("\nAddress open discussions at a safe checkpoint. Use timeline_read with annotation set to the ID if you need the full message or context. Save replies with timeline_reply. Apply pause or continue to the requested scope before confirming it.");
        }
        sections.push(text);
    }

    if stale_steps >= reminder_iterations {
        sections.push("Checkpoint: update the current goal's task tree silently before or alongside your next step if progress has changed, and use timeline_pull before final completion.".to_string());
    }

    if sections.is_empty() {
        None
    } else {
        Some(sections.join("\n\n"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn tree_with_one_task() -> (Arc<tokio::sync::Mutex<SessionManager>>, EventSink) {
        let dir = std::env::temp_dir().join(format!("pragent_tl_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mgr = SessionManager::create_with_options(
            &dir,
            Some(&dir),
            false,
            "mock",
            "m1",
            crate::config::settings::ThinkingLevel::Off,
            None,
        )
        .unwrap();
        let arc = Arc::new(tokio::sync::Mutex::new(mgr));
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let sink = EventSink::Channel(tx);
        let settings = PiSettings::default();

        handle_timeline_tool(
            "timeline_tree",
            "c1",
            &json!({ "action": "start", "title": "T" }),
            &arc,
            &settings,
            &sink,
        )
        .await
        .unwrap();
        handle_timeline_tool(
            "timeline_task_create",
            "c2",
            &json!({ "tasks": [{ "id": "a", "title": "First" }] }),
            &arc,
            &settings,
            &sink,
        )
        .await
        .unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        (arc, sink)
    }

    fn text_of(out: &ToolExecutionOutput) -> String {
        match &out.content[0] {
            ToolResultContentPart::Text { text } => text.clone(),
            other => panic!("expected text part, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn create_and_update_are_mutually_exclusive() {
        let (arc, sink) = tree_with_one_task().await;
        let settings = PiSettings::default();

        // Reusing an existing id through create must not silently become an update.
        let dup = handle_timeline_tool(
            "timeline_task_create",
            "c3",
            &json!({ "tasks": [{ "id": "a", "title": "Renamed" }] }),
            &arc,
            &settings,
            &sink,
        )
        .await
        .unwrap();
        assert!(dup.is_error);
        assert!(text_of(&dup).contains("already exists"));

        // A typo in update must not spawn a title-less task (the original bug).
        let ghost = handle_timeline_tool(
            "timeline_task_update",
            "c4",
            &json!({ "tasks": [{ "id": "baseline", "description": "go build" }] }),
            &arc,
            &settings,
            &sink,
        )
        .await
        .unwrap();
        assert!(ghost.is_error);
        assert!(text_of(&ghost).contains("does not exist"));

        // Create without title is rejected even though the patch type makes title optional.
        let no_title = handle_timeline_tool(
            "timeline_task_create",
            "c5",
            &json!({ "tasks": [{ "id": "b", "description": "only description" }] }),
            &arc,
            &settings,
            &sink,
        )
        .await
        .unwrap();
        assert!(no_title.is_error);
        assert!(text_of(&no_title).contains("missing required `title`"));

        // A legitimate update may omit title and must succeed.
        let ok = handle_timeline_tool(
            "timeline_task_update",
            "c6",
            &json!({ "tasks": [{ "id": "a", "status": "done", "done": [1, 1], "note": "finished" }] }),
            &arc,
            &settings,
            &sink,
        )
        .await
        .unwrap();
        assert!(!ok.is_error);

        // Unknown id hint lists existing ids, and creating a parent+child reports groups & openLeaves.
        let typo = handle_timeline_tool(
            "timeline_task_update",
            "c7",
            &json!({ "tasks": [{ "id": "a_typo", "done": [1, 1], "note": "x" }] }),
            &arc,
            &settings,
            &sink,
        )
        .await
        .unwrap();
        assert!(typo.is_error);
        assert!(text_of(&typo).contains("Existing ids: a"));

        let branch = handle_timeline_tool(
            "timeline_task_create",
            "c8",
            &json!({
                "tasks": [
                    { "id": "grp", "title": "Group" },
                    { "id": "leaf1", "parent": "grp", "title": "Leaf 1" }
                ]
            }),
            &arc,
            &settings,
            &sink,
        )
        .await
        .unwrap();
        assert!(!branch.is_error);
        let parsed: serde_json::Value = serde_json::from_str(&text_of(&branch)).unwrap();
        assert_eq!(parsed["groups"], json!(["grp"]));
        assert_eq!(
            parsed["openLeaves"],
            json!([{ "id": "leaf1", "status": "pending" }])
        );
    }
}
