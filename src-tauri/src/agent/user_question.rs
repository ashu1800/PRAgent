use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::oneshot;

use crate::agent::runner::{AgentStreamEvent, EventSink};
use crate::agent::state::ActiveRunHandle;
use crate::error::{AppError, AppResult};
use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::tools::ToolExecutionOutput;

pub(crate) const TOOL_NAME: &str = "ask_user";
const MAX_QUESTION: usize = 1200;
const MAX_OPTIONS: usize = 6;
const MAX_OPTION_ID: usize = 40;
const MAX_OPTION_LABEL: usize = 100;
const MAX_OPTION_DESCRIPTION: usize = 300;
const MAX_ANSWER: usize = 2000;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UserQuestion {
    pub question: String,
    #[serde(default)]
    pub options: Vec<QuestionOption>,
    #[serde(default)]
    pub multi_select: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuestionOption {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum UserQuestionReply {
    Answer {
        #[serde(rename = "optionId")]
        option_id: Option<String>,
        #[serde(rename = "optionIds")]
        option_ids: Option<Vec<String>>,
        text: Option<String>,
    },
    Cancel,
}

#[derive(Debug)]
enum Decision {
    Answer {
        options: Vec<QuestionOption>,
        text: Option<String>,
    },
    Cancel,
}

pub struct PendingUserQuestion {
    request_id: String,
    question: UserQuestion,
    responder: oneshot::Sender<Decision>,
}

pub(crate) fn definition() -> ToolDefinition {
    ToolDefinition {
        name: TOOL_NAME.to_string(),
        description: "Pause to ask the user one necessary clarification or decision. Use the user's language. Offer useful choices when known; free-text answers and cancellation are always available. Do not ask for secrets or use this as permission to execute tools. Call it alone and wait for the answer before taking dependent actions. If the user cancels, do not guess the answer or immediately ask the same question again.".to_string(),
        parameters: json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "question": {"type": "string", "minLength": 1, "maxLength": MAX_QUESTION},
                "multiSelect": {"type": "boolean", "description": "Defaults to false. Set to true when several options may apply together; leave it off for mutually exclusive choices."},
                "options": {
                    "type": "array", "maxItems": MAX_OPTIONS,
                    "items": {
                        "type": "object", "additionalProperties": false,
                        "properties": {
                            "id": {"type": "string", "minLength": 1, "maxLength": MAX_OPTION_ID, "pattern": "^[A-Za-z0-9_-]+$"},
                            "label": {"type": "string", "minLength": 1, "maxLength": MAX_OPTION_LABEL},
                            "description": {"type": "string", "minLength": 1, "maxLength": MAX_OPTION_DESCRIPTION}
                        },
                        "required": ["id", "label"]
                    }
                }
            },
            "required": ["question"]
        }),
    }
}

fn bounded_text(value: String, max: usize, field: &str) -> AppResult<String> {
    let value = value.trim();
    let len = value.chars().count();
    if !(1..=max).contains(&len) {
        return Err(AppError::InvalidArg(format!(
            "{field} must contain 1–{max} characters."
        )));
    }
    Ok(value.to_string())
}

impl UserQuestion {
    fn parse(args: &Value) -> AppResult<Self> {
        let mut question: Self = serde_json::from_value(args.clone())
            .map_err(|err| AppError::InvalidArg(format!("Invalid ask_user arguments: {err}")))?;
        question.question = bounded_text(question.question, MAX_QUESTION, "question")?;
        if question.options.len() > MAX_OPTIONS {
            return Err(AppError::InvalidArg(format!(
                "Provide no more than {MAX_OPTIONS} options."
            )));
        }
        let mut option_ids = std::collections::HashSet::new();
        for option in &mut question.options {
            if !(1..=MAX_OPTION_ID).contains(&option.id.len())
                || !option
                    .id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
                || !option_ids.insert(option.id.clone())
            {
                return Err(AppError::InvalidArg(
                    "Each option needs a unique ID using letters, digits, underscores, or hyphens."
                        .to_string(),
                ));
            }
            option.label =
                bounded_text(std::mem::take(&mut option.label), MAX_OPTION_LABEL, "label")?;
            option.description = option
                .description
                .take()
                .map(|text| bounded_text(text, MAX_OPTION_DESCRIPTION, "description"))
                .transpose()?;
        }
        Ok(question)
    }

    fn validate_reply(&self, reply: UserQuestionReply) -> AppResult<Decision> {
        match reply {
            UserQuestionReply::Cancel => Ok(Decision::Cancel),
            UserQuestionReply::Answer {
                option_id,
                option_ids,
                text,
            } => {
                if option_id.is_some() && option_ids.is_some() {
                    return Err(AppError::InvalidArg(
                        "Provide either optionId or optionIds, not both.".to_string(),
                    ));
                }
                if option_ids.is_some() && !self.multi_select {
                    return Err(AppError::InvalidArg(
                        "This question does not allow selecting multiple options.".to_string(),
                    ));
                }
                let selected_ids = option_ids.unwrap_or_else(|| option_id.into_iter().collect());
                let mut seen = std::collections::HashSet::new();
                let options = selected_ids
                    .into_iter()
                    .map(|id| {
                        if !seen.insert(id.clone()) {
                            return Err(AppError::InvalidArg(
                                "An option cannot be selected more than once.".to_string(),
                            ));
                        }
                        self.options
                            .iter()
                            .find(|option| option.id == id)
                            .cloned()
                            .ok_or_else(|| {
                                AppError::InvalidArg(
                                    "The selected option does not belong to this question."
                                        .to_string(),
                                )
                            })
                    })
                    .collect::<AppResult<Vec<_>>>()?;
                let text = text
                    .filter(|value| !value.trim().is_empty())
                    .map(|value| bounded_text(value, MAX_ANSWER, "answer"))
                    .transpose()?;
                if options.is_empty() && text.is_none() {
                    return Err(AppError::InvalidArg(
                        "Select an option or enter an answer.".to_string(),
                    ));
                }
                Ok(Decision::Answer { options, text })
            }
        }
    }
}

pub fn resolve(
    handle: &ActiveRunHandle,
    run_id: &str,
    request_id: &str,
    reply: UserQuestionReply,
) -> AppResult<()> {
    if handle.run_id != run_id || handle.cancel.is_cancelled() {
        return Err(AppError::Session(
            "This run is no longer awaiting an answer.".to_string(),
        ));
    }
    let mut slot = handle
        .pending_user_question
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    let pending = slot
        .as_ref()
        .filter(|pending| pending.request_id == request_id)
        .ok_or_else(|| {
            AppError::Session("This question is no longer awaiting an answer.".to_string())
        })?;
    let decision = pending.question.validate_reply(reply)?;
    slot.take()
        .expect("pending question exists under lock")
        .responder
        .send(decision)
        .map_err(|_| {
            AppError::Session("This question is no longer awaiting an answer.".to_string())
        })
}

struct ClearPending<'a>(&'a ActiveRunHandle);

impl Drop for ClearPending<'_> {
    fn drop(&mut self) {
        self.0
            .pending_user_question
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .take();
    }
}

pub(crate) async fn ask(
    args: &Value,
    handle: &ActiveRunHandle,
    channel: &EventSink,
) -> AppResult<ToolExecutionOutput> {
    if handle.cancel.is_cancelled() {
        return Err(AppError::Aborted);
    }
    let question = UserQuestion::parse(args)?;
    let request_id = uuid::Uuid::new_v4().to_string();
    let (responder, receiver) = oneshot::channel();
    {
        let mut slot = handle
            .pending_user_question
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if slot.is_some() {
            return Err(AppError::Tool(
                "Another question is already pending.".to_string(),
            ));
        }
        *slot = Some(PendingUserQuestion {
            request_id: request_id.clone(),
            question: question.clone(),
            responder,
        });
    }
    let clear_pending = ClearPending(handle);
    if !channel.try_send(AgentStreamEvent::UserQuestionRequested {
        run_id: handle.run_id.clone(),
        request_id: request_id.clone(),
        question,
    }) {
        return Err(AppError::Tool(
            "No answer channel is available.".to_string(),
        ));
    }
    let decision = tokio::select! {
        biased;
        _ = handle.cancel.cancelled() => Err(AppError::Aborted),
        result = receiver => result.map_err(|_| AppError::Tool("The answer channel closed.".to_string())),
    };
    drop(clear_pending);
    channel.send(AgentStreamEvent::UserQuestionResolved {
        run_id: handle.run_id.clone(),
        request_id,
    });

    let (text, details) = match decision? {
        Decision::Answer { options, text } => {
            let option_ids: Vec<_> = options.iter().map(|choice| &choice.id).collect();
            let option_labels: Vec<_> = options.iter().map(|choice| &choice.label).collect();
            let details = json!({
                "status": "answered",
                "optionId": options.first().map(|choice| &choice.id),
                "optionLabel": options.first().map(|choice| &choice.label),
                "optionIds": option_ids,
                "optionLabels": option_labels,
                "text": text,
            });
            (format!("User's answer: {details}"), details)
        }
        Decision::Cancel => (
            "The user cancelled this question without answering. Do not treat this as a choice or approval.".to_string(),
            json!({ "status": "cancelled" }),
        ),
    };
    Ok(ToolExecutionOutput {
        content: vec![ToolResultContentPart::Text { text }],
        is_error: false,
        details: Some(json!({ "userQuestion": details })),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    fn question_args() -> Value {
        json!({ "question": "Choose a release", "options": [{ "id": "stable", "label": "Stable" }] })
    }

    #[test]
    fn rejects_invalid_question_and_answer_values() {
        assert!(UserQuestion::parse(&json!({ "question": "  " })).is_err());
        assert!(UserQuestion::parse(&json!({ "question": "x".repeat(MAX_QUESTION + 1) })).is_err());
        let mut duplicate = question_args();
        duplicate["options"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "id": "stable", "label": "Duplicate" }));
        assert!(UserQuestion::parse(&duplicate).is_err());
        let question = UserQuestion::parse(&question_args()).unwrap();
        assert!(question
            .validate_reply(UserQuestionReply::Answer {
                option_id: None,
                option_ids: None,
                text: Some(" ".to_string())
            })
            .is_err());
        assert!(question
            .validate_reply(UserQuestionReply::Answer {
                option_id: None,
                option_ids: None,
                text: Some("🧪".repeat(MAX_ANSWER + 1))
            })
            .is_err());
        assert!(question
            .validate_reply(UserQuestionReply::Answer {
                option_id: None,
                option_ids: None,
                text: Some("🧪".repeat(MAX_ANSWER))
            })
            .is_ok());
        let multi_question = UserQuestion::parse(&json!({
            "question": "Choose features",
            "multiSelect": true,
            "options": [
                { "id": "stable", "label": "Stable" },
                { "id": "preview", "label": "Preview" }
            ]
        }))
        .unwrap();
        assert!(multi_question
            .validate_reply(UserQuestionReply::Answer {
                option_id: None,
                option_ids: Some(vec!["stable".to_string(), "preview".to_string()]),
                text: None,
            })
            .is_ok());
        assert!(multi_question
            .validate_reply(UserQuestionReply::Answer {
                option_id: None,
                option_ids: Some(vec!["stable".to_string(), "stable".to_string()]),
                text: None,
            })
            .is_err());
        assert!(question
            .validate_reply(UserQuestionReply::Answer {
                option_id: None,
                option_ids: Some(vec!["stable".to_string()]),
                text: None,
            })
            .is_err());
    }

    async fn request_id(receiver: &mut mpsc::UnboundedReceiver<AgentStreamEvent>) -> String {
        match tokio::time::timeout(std::time::Duration::from_secs(5), receiver.recv())
            .await
            .unwrap()
        {
            Some(AgentStreamEvent::UserQuestionRequested { request_id, .. }) => request_id,
            _ => panic!("expected pending question"),
        }
    }

    #[tokio::test]
    async fn stale_and_invalid_replies_do_not_consume_the_question() {
        let handle = ActiveRunHandle::new("run".to_string());
        let task_handle = handle.clone();
        let (sender, mut receiver) = mpsc::unbounded_channel();
        let task = tokio::spawn(async move {
            ask(&question_args(), &task_handle, &EventSink::Channel(sender)).await
        });
        let id = request_id(&mut receiver).await;
        assert!(resolve(&handle, "other-run", &id, UserQuestionReply::Cancel).is_err());
        assert!(resolve(&handle, "run", "old-request", UserQuestionReply::Cancel).is_err());
        assert!(resolve(
            &handle,
            "run",
            &id,
            UserQuestionReply::Answer {
                option_id: Some("not-in-options".to_string()),
                option_ids: None,
                text: None
            }
        )
        .is_err());
        assert!(resolve(&handle, "run", &id, UserQuestionReply::Cancel).is_ok());
        assert!(resolve(&handle, "run", &id, UserQuestionReply::Cancel).is_err());
        let output = task.await.unwrap().unwrap();
        assert_eq!(
            output.details.unwrap()["userQuestion"],
            json!({"status": "cancelled"})
        );
        assert!(
            matches!(receiver.recv().await, Some(AgentStreamEvent::UserQuestionResolved { request_id, .. }) if request_id == id)
        );
    }

    #[tokio::test]
    async fn abort_and_send_failure_clear_pending_state() {
        let handle = ActiveRunHandle::new("run".to_string());
        let task_handle = handle.clone();
        let (sender, mut receiver) = mpsc::unbounded_channel();
        let task = tokio::spawn(async move {
            ask(&question_args(), &task_handle, &EventSink::Channel(sender)).await
        });
        let id = request_id(&mut receiver).await;
        handle.cancel.cancel();
        assert!(matches!(task.await.unwrap(), Err(AppError::Aborted)));
        assert!(
            matches!(receiver.recv().await, Some(AgentStreamEvent::UserQuestionResolved { request_id, .. }) if request_id == id)
        );
        assert!(handle.pending_user_question.lock().unwrap().is_none());

        let handle = ActiveRunHandle::new("disconnected".to_string());
        let (sender, receiver) = mpsc::unbounded_channel();
        drop(receiver);
        assert!(matches!(
            ask(&question_args(), &handle, &EventSink::Channel(sender)).await,
            Err(AppError::Tool(_))
        ));
        assert!(handle.pending_user_question.lock().unwrap().is_none());
    }
}
