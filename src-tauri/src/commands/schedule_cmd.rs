use std::sync::Arc;
use tauri::State;

use crate::agent::state::AppRuntimeState;
use crate::config::paths::PiPaths;
use crate::error::AppResult;
use crate::schedule::{
    self, CreateScheduleRequest, MandateScope, RuleMode, ScheduleActivityView, ScheduleSnapshot,
    ScheduleTaskView,
};

#[tauri::command]
pub async fn schedule_list() -> AppResult<ScheduleSnapshot> {
    let paths = PiPaths::resolve();
    schedule::list_snapshot(&paths)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn schedule_create(
    name: String,
    cwd: String,
    interval_minutes: u32,
    provider: String,
    model: String,
    prompt: String,
    scope: Option<MandateScope>,
    mode: Option<RuleMode>,
) -> AppResult<ScheduleTaskView> {
    let paths = PiPaths::resolve();
    schedule::create_task(
        &paths,
        CreateScheduleRequest {
            name,
            cwd: cwd.into(),
            interval_minutes,
            provider,
            model,
            prompt,
            scope: scope.unwrap_or(MandateScope::ReadOnly),
            mode: mode.unwrap_or(RuleMode::Observe),
        },
    )
}

#[tauri::command]
pub async fn schedule_set_mode(id: String, mode: RuleMode) -> AppResult<ScheduleTaskView> {
    let paths = PiPaths::resolve();
    schedule::set_task_mode(&paths, &id, mode)
}

#[tauri::command]
pub async fn schedule_set_enabled(id: String, enabled: bool) -> AppResult<ScheduleTaskView> {
    let paths = PiPaths::resolve();
    schedule::set_task_enabled(&paths, &id, enabled)
}

#[tauri::command]
pub async fn schedule_delete(id: String) -> AppResult<()> {
    let paths = PiPaths::resolve();
    schedule::delete_task(&paths, &id)
}

#[tauri::command]
pub async fn schedule_run_now(
    state: State<'_, Arc<AppRuntimeState>>,
    id: String,
) -> AppResult<ScheduleActivityView> {
    let paths = PiPaths::resolve();
    schedule::run_task_now(&paths, Arc::clone(&state), &id).await
}
