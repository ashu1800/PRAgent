//! 只读协调当前分支的团队任务。建议不持锁，真正认领仍由任务板核对修订号。
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::agent::state::AppRuntimeState;
use crate::commands::task_evidence_cmd::resolve_task_evidence;
use crate::config::paths::PiPaths;
use crate::error::AppResult;
use crate::llm::ToolDefinition;
use crate::session::manager::SessionManager;
use crate::session::task_evidence::{TaskEvidence, TaskEvidenceTarget};
use crate::session::team::{scopes_overlap, TeamTaskStatus as Status, TeamTaskView, TeamView};
use crate::tools::ToolExecutionOutput as Output;

pub(super) fn definition() -> ToolDefinition {
    ToolDefinition {
        name: "team_coordination".into(),
        description: "只读查看当前任务板：空对象返回建议并行认领的一批任务、未满足依赖与写入冲突；指定 task_id 核对已完成任务所在轮的收据。建议不是锁，认领仍需最新修订号，历史测试不代表当前验收通过。".into(),
        parameters: json!({"type":"object", "additionalProperties":false,
            "properties":{"task_id":{"type":"string", "description":"已完成的任务编号，如 task-1"}}}),
    }
}

fn conflicts(a: &TeamTaskView, b: &TeamTaskView) -> bool {
    // 未声明写入范围时无法断言可并行。大小写差异也按潜在冲突处理。
    a.write_scopes.is_empty()
        || b.write_scopes.is_empty()
        || a.write_scopes.iter().any(|left| {
            b.write_scopes
                .iter()
                .any(|right| scopes_overlap(&left.to_lowercase(), &right.to_lowercase()))
        })
}

fn schedule(board: &TeamView) -> Value {
    let mut reserved: Vec<_> = board
        .tasks
        .iter()
        .filter(|t| t.status == Status::InProgress)
        .collect();
    let mut parallel = Vec::new();
    let mut deferred = Vec::new();
    let mut active = Vec::new();
    let mut completed = Vec::new();
    for task in &board.tasks {
        match task.status {
            Status::Completed => completed.push(&task.id),
            Status::InProgress => {
                let overlap: Vec<_> = reserved
                    .iter()
                    .filter(|other| {
                        other.status == Status::InProgress
                            && other.id != task.id
                            && conflicts(task, other)
                    })
                    .map(|t| &t.id)
                    .collect();
                active.push(json!({"id":task.id, "owner":task.owner_name, "conflictsWith":overlap, "scopeMissing":task.write_scopes.is_empty()}));
            }
            Status::Pending if !task.ready => {
                let waiting: Vec<_> = task
                    .blocked_by
                    .iter()
                    .filter(|id| {
                        !board
                            .tasks
                            .iter()
                            .any(|t| t.id == **id && t.status == Status::Completed)
                    })
                    .collect();
                deferred.push(json!({"id":task.id, "blockedBy":waiting}));
            }
            Status::Pending if task.write_scopes.is_empty() => {
                deferred.push(json!({"id":task.id, "scopeMissing":true}))
            }
            Status::Pending => {
                let overlap: Vec<_> = reserved
                    .iter()
                    .filter(|other| conflicts(task, other))
                    .map(|t| &t.id)
                    .collect();
                if overlap.is_empty() {
                    parallel.push(
                        json!({"id":task.id, "revision":task.revision, "subject":task.subject}),
                    );
                    reserved.push(task);
                } else {
                    deferred.push(json!({"id":task.id, "conflictsWith":overlap}));
                }
            }
            Status::Deleted => {}
        }
    }
    json!({"advisoryOnly":true, "parallel":parallel, "deferred":deferred, "active":active, "completed":completed})
}

fn receipt(evidence: TaskEvidence) -> Value {
    let tests: Vec<_> = evidence
        .commands
        .iter()
        .filter(|c| c.is_test)
        .map(|c| json!({"outcome":c.outcome, "exitCode":c.exit_code}))
        .collect();
    let records: Vec<_> = evidence.verifications.iter().map(|v| {
        json!({"status":v.status, "source":v.source.unwrap_or("reported"), "exitCode":v.exit_code})
    }).collect();
    json!({
        "sourceAgent":evidence.source_agent, "editCount":evidence.edits.len(),
        "tests":tests, "verifications":records, "truncated":evidence.truncated,
        "changedSince":evidence.observed_changes.len(),
        "observationLimited":evidence.unverified_edits || evidence.limited_observations,
        "notice":"仅为完成时所在轮的历史记录，可能包含其他任务。reported 是自述；须另行核对范围、后续修改与当前测试。"
    })
}

pub(super) async fn query(
    args: &Value,
    state: &AppRuntimeState,
    session: &Mutex<SessionManager>,
    session_id: &str,
    default_enabled: bool,
    paths: &PiPaths,
) -> AppResult<Output> {
    let Some(obj) = args
        .as_object()
        .filter(|obj| obj.keys().all(|k| k == "task_id"))
    else {
        return Ok(Output::error("仅接受空对象或 task_id。"));
    };
    let (board, persistent) = {
        let mgr = session.lock().await;
        (mgr.rebuild_team_state(default_enabled), mgr.persist)
    };
    if !board.is_enabled() {
        return Ok(Output::error("当前会话未开启 Agent Team。"));
    }
    if obj.is_empty() {
        let view = board.to_view();
        if view.tasks.len() > 50 {
            return Ok(Output::error(
                "任务超过 50 项，请用 team_task_list 分页查看，不基于局部范围建议并行。",
            ));
        }
        return Ok(Output::json(&schedule(&view), None));
    }
    let Some(id) = args["task_id"]
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    else {
        return Ok(Output::error("task_id 必须是非空字符串。"));
    };
    let Ok(task) = board.get_task_view(id) else {
        return Ok(Output::error("当前任务板没有此任务。"));
    };
    if task.status != Status::Completed {
        return Ok(Output::error("只能核对已完成任务的收据。"));
    }
    let rewind = persistent.then(|| paths.file_rewind_dir());
    let evidence = resolve_task_evidence(
        state,
        session_id,
        TaskEvidenceTarget::Team {
            task_id: id.to_owned(),
        },
        &paths.sessions_dir(),
        rewind.as_deref(),
    )
    .await?;
    let current = session.lock().await.rebuild_team_state(default_enabled);
    if !current.is_enabled() || current.get_task_view(id).as_ref() != Ok(&task) {
        return Ok(Output::error("任务已变化，请重新读取任务板。"));
    }
    Ok(Output::json(
        &json!({"taskId":id, "revision":task.revision, "advisoryOnly":true, "receipt":evidence.map(receipt)}),
        None,
    ))
}
