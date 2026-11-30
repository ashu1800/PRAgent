use std::path::PathBuf;
use std::time::Duration;

use chrono::Utc;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::{Status, Task};
use crate::config::{
    auth::AuthStore, oauth::refresh_oauth_if_expired, paths::PiPaths, settings::ThinkingLevel,
};
use crate::llm::{
    registry::ProviderRegistry, AgentMessage, AssistantContentPart, LlmRequest, LlmStreamEvent,
    StopReason, TokenUsage, UserContentPart,
};
use crate::session::{manager::SessionManager, schema::SessionPayload};

const RUN_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_RESPONSE: usize = 256 * 1024;

pub(super) async fn execute(
    paths: &PiPaths,
    task: &Task,
    cancel: CancellationToken,
) -> (Status, Option<PathBuf>) {
    let mut session_path = None;
    let status = tokio::select! {
        biased;
        _ = cancel.cancelled() => Status::Cancelled,
        result = tokio::time::timeout(RUN_TIMEOUT, execute_inner(paths, task, &mut session_path)) => result.unwrap_or(Status::TimedOut),
    };
    (status, session_path)
}

async fn execute_inner(paths: &PiPaths, task: &Task, session_path: &mut Option<PathBuf>) -> Status {
    let Ok((model, config)) = task.resolve(paths) else {
        return Status::Rejected;
    };
    let Ok(auth) = AuthStore::load(&paths.auth_path()) else {
        return Status::Rejected;
    };
    let api_key = refresh_oauth_if_expired(&paths.auth_path(), &model.provider)
        .await
        .or_else(|| {
            auth.resolve_api_key(&model.provider, &config)
                .map(|(key, _)| key)
        });
    let Ok((actual, _)) = task.resolve(paths) else {
        return Status::Rejected;
    };
    let cwd = PathBuf::from(crate::workspace::format_display_path(&task.cwd));
    let dir = paths
        .sessions_dir()
        .join(crate::session::path::encode_cwd(&cwd));
    let Ok(mut session) = SessionManager::create_with_options(
        &cwd,
        Some(&dir),
        true,
        &model.provider,
        &model.id,
        ThinkingLevel::Off,
        None,
    ) else {
        return Status::Failed;
    };
    *session_path = Some(session.file_path.clone());
    let user = AgentMessage::User {
        content: vec![UserContentPart::Text {
            text: task.prompt.clone(),
        }],
        timestamp: Utc::now().timestamp_millis(),
    };
    if session
        .append_payload(SessionPayload::SessionInfo {
            name: Some(task.name.clone()),
        })
        .and_then(|_| {
            session.append_payload(SessionPayload::Message {
                message: user.clone(),
            })
        })
        .and_then(|_| session.sync_session_log())
        .is_err()
    {
        return Status::Failed;
    }
    let provider = ProviderRegistry::new().get(model.api);
    let request = LlmRequest {
        model: actual, api_key, system_prompt: "Respond to the scheduled request using only the supplied text. No tools or workspace content are available.".into(),
        messages: vec![user], tools: vec![], thinking_level: ThinkingLevel::Off, thinking_budgets: Default::default(),
        max_tokens_override: Some(model.max_tokens.min(4096)), extra_headers: Default::default(), session_id: Some(session.header.id.clone()),
    };
    let (tx, rx) = mpsc::unbounded_channel();
    let response = tokio::try_join!(
        async {
            provider
                .stream(request, tx, CancellationToken::new())
                .await
                .map_err(|_| ())
        },
        collect(rx),
    );
    if task.resolve(paths).is_err() {
        return Status::Rejected;
    }
    let Ok(((), (text, usage, reason))) = response else {
        return Status::Failed;
    };
    if session
        .append_payload(SessionPayload::Message {
            message: AgentMessage::Assistant {
                content: vec![AssistantContentPart::Text { text }],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage,
                stop_reason: Some(reason),
                error_message: None,
                timestamp: Utc::now().timestamp_millis(),
            },
        })
        .and_then(|_| session.sync_session_log())
        .is_ok()
    {
        Status::Completed
    } else {
        Status::Failed
    }
}

async fn collect(
    mut rx: mpsc::UnboundedReceiver<LlmStreamEvent>,
) -> Result<(String, Option<TokenUsage>, StopReason), ()> {
    let mut text = String::new();
    let mut usage = None;
    while let Some(event) = rx.recv().await {
        match event {
            LlmStreamEvent::TextDelta { delta, .. } => {
                if text.len().saturating_add(delta.len()) > MAX_RESPONSE {
                    return Err(());
                }
                text.push_str(&delta);
            }
            LlmStreamEvent::Usage(counts) => usage = Some(counts),
            LlmStreamEvent::Done { stop_reason }
                if matches!(stop_reason, StopReason::Stop | StopReason::Length)
                    && !text.trim().is_empty() =>
            {
                return Ok((text, usage, stop_reason));
            }
            LlmStreamEvent::Done { .. }
            | LlmStreamEvent::ToolCallStart { .. }
            | LlmStreamEvent::ToolCallArgsDelta { .. }
            | LlmStreamEvent::ToolCallEnd { .. }
            | LlmStreamEvent::Error { .. } => return Err(()),
            LlmStreamEvent::Start
            | LlmStreamEvent::ThinkingStart { .. }
            | LlmStreamEvent::ThinkingDelta { .. }
            | LlmStreamEvent::ThinkingSignature { .. } => {}
        }
    }
    Err(())
}
