use std::sync::Arc;

use serde_json::{json, Value};

use crate::agent::runner::AgentRunOptions;
use crate::agent::state::{ActiveRunHandle, AppRuntimeState};
use crate::subagent::{
    SubagentMode, SubagentStartSpec, WaitAgentOutcome, WAIT_AGENT_DEFAULT_TIMEOUT_MS,
};
use crate::tools::ToolExecutionOutput;

fn ok_text(text: impl Into<String>, details: Option<Value>) -> ToolExecutionOutput {
    match details {
        Some(details) => ToolExecutionOutput::text_with_details(text, details),
        None => ToolExecutionOutput::text(text),
    }
}

fn err_text(text: impl Into<String>) -> ToolExecutionOutput {
    ToolExecutionOutput::error(text)
}

fn req_nonempty_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("ToolArgsError: `{key}` must be a non-empty string"))
}

fn opt_str(args: &Value, key: &str) -> Result<Option<String>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(trimmed.to_string()))
            }
        }
        Some(_) => Err(format!("ToolArgsError: `{key}` must be a string")),
    }
}

/// Dispatches DeepSeek-Harness-compatible subagent delegation and control tools.
pub async fn execute_subagent_tool(
    state: &Arc<AppRuntimeState>,
    session_id: &str,
    options: &AgentRunOptions,
    handle: &ActiveRunHandle,
    tool_name: &str,
    args: &Value,
) -> ToolExecutionOutput {
    match tool_name {
        "subagent" | "subagent_fork" => {
            let mode = if tool_name == "subagent_fork" {
                SubagentMode::Fork
            } else {
                SubagentMode::Spawn
            };
            let description = match req_nonempty_str(args, "description") {
                Ok(v) => v.to_string(),
                Err(e) => return err_text(e),
            };
            let prompt = match req_nonempty_str(args, "prompt") {
                Ok(v) => v.to_string(),
                Err(e) => return err_text(e),
            };
            let name = match opt_str(args, "name") {
                Ok(v) => v,
                Err(e) => return err_text(e),
            };
            let provider = match opt_str(args, "provider") {
                Ok(v) => v,
                Err(e) => return err_text(e),
            };
            let model = match opt_str(args, "model") {
                Ok(v) => v,
                Err(e) => return err_text(e),
            };
            let reasoning_effort = match opt_str(args, "reasoning_effort") {
                Ok(v) => v,
                Err(e) => return err_text(e),
            };

            let spec = SubagentStartSpec {
                parent_session_id: session_id.to_string(),
                mode,
                description: description.clone(),
                name,
                prompt,
                provider,
                model,
                reasoning_effort,
                state: Arc::clone(state),
                parent_run_options: options.clone(),
            };
            match state.subagents.start_activation(spec).await {
                Ok((child_id, full_name)) => ok_text(
                    format!("started subagent {full_name}"),
                    Some(json!({
                        "childId": child_id,
                        "name": full_name,
                        "description": description,
                        "mode": mode.as_str(),
                    })),
                ),
                Err(e) => err_text(e),
            }
        }
        "list_subagent_models" => {
            let provider = match opt_str(args, "provider") {
                Ok(v) => v,
                Err(e) => return err_text(e),
            };
            let model = match opt_str(args, "model") {
                Ok(v) => v,
                Err(e) => return err_text(e),
            };
            match state
                .subagents
                .list_subagent_models(session_id, provider.as_deref(), model.as_deref())
                .await
            {
                Ok(text) => ok_text(text, Some(json!({ "provider": provider, "model": model }))),
                Err(e) => err_text(e),
            }
        }
        "list_agents" => match state.subagents.list_agents(session_id).await {
            Ok(res) => {
                let mut lines = vec![format!(
                    "Active child capacity: {}/{}",
                    res.running, res.limit
                )];
                for entry in &res.agents {
                    match &entry.description {
                        Some(desc) if !desc.is_empty() => {
                            lines.push(format!("- {} [{}]: {}", entry.name, entry.status, desc))
                        }
                        _ => lines.push(format!("- {} [{}]", entry.name, entry.status)),
                    }
                }
                let details = serde_json::to_value(&res).ok();
                ok_text(lines.join("\n"), details)
            }
            Err(e) => err_text(e),
        },
        "send_message" => {
            let target = match req_nonempty_str(args, "agent") {
                Ok(v) => v,
                Err(e) => return err_text(e),
            };
            let message = match req_nonempty_str(args, "message") {
                Ok(v) => v,
                Err(e) => return err_text(e),
            };
            match state
                .subagents
                .send_message(state, session_id, target, message)
                .await
            {
                Ok(msg_id) => ok_text(
                    format!("sent message {msg_id} to {target}"),
                    Some(json!({ "messageId": msg_id, "target": target })),
                ),
                Err(e) => err_text(e),
            }
        }
        "wait_agent" => {
            let timeout_ms = match args.get("timeout_ms") {
                None | Some(Value::Null) => WAIT_AGENT_DEFAULT_TIMEOUT_MS,
                Some(Value::Number(n)) => match n.as_u64() {
                    Some(v) if (10_000..=3_600_000).contains(&v) => v,
                    _ => {
                        return err_text(
                            "WAIT_INVALID_TIMEOUT: timeout_ms must be an integer from 10000 through 3600000",
                        );
                    }
                },
                Some(_) => {
                    return err_text(
                        "WAIT_INVALID_TIMEOUT: timeout_ms must be an integer from 10000 through 3600000",
                    );
                }
            };
            // Nothing running can ever notify this caller (no live subagents, no background
            // jobs that report back), so waiting would only stall the run until the timeout.
            let may_be_woken = state.subagents.has_active_children(session_id)
                || state.jobs.has_active_wake_jobs(session_id, &handle.run_id);
            match state
                .subagents
                .wait_agent(session_id, timeout_ms, handle.cancel.clone(), may_be_woken)
                .await
            {
                Ok(WaitAgentOutcome::InputReady) => ok_text(
                    "subagent update ready",
                    Some(json!({ "timedOut": false, "timeoutMs": timeout_ms })),
                ),
                Ok(WaitAgentOutcome::TimedOut) => ok_text(
                    format!("timed out after {timeout_ms}ms"),
                    Some(json!({ "timedOut": true, "timeoutMs": timeout_ms })),
                ),
                Ok(WaitAgentOutcome::NothingToWaitFor) => ok_text(
                    "nothing to wait for: no running subagents or background jobs",
                    Some(json!({ "nothingToWaitFor": true, "timeoutMs": timeout_ms })),
                ),
                Err(e) => err_text(e),
            }
        }
        "interrupt_agent" => {
            let target = match req_nonempty_str(args, "agent") {
                Ok(v) => v,
                Err(e) => return err_text(e),
            };
            match state.subagents.interrupt_agent(session_id, target) {
                Ok(()) => ok_text(
                    format!("interrupted subagent {target}"),
                    Some(json!({ "target": target })),
                ),
                Err(e) => err_text(e),
            }
        }
        _ => err_text(format!("Unknown subagent tool: {tool_name}")),
    }
}
