use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::file_rewind::{edit_details, ReceiptObservation, ReceiptReader};
use super::schema::{SessionHeader, SessionLine, SessionPayload};
use super::team::TeamTaskStatus;
use crate::llm::{AgentMessage, AssistantContentPart, ToolResultContentPart};
use crate::tools::{DiffHunk, DiffLine};

const MAX_EDITS: usize = 12;
const MAX_COMMANDS: usize = 16;
const MAX_DIFF_LINES: usize = 120;
const MAX_DIFF_LINE_BYTES: usize = 320;
const MAX_OUTPUT_BYTES: usize = 8 * 1024;
const MAX_NET_INPUT_LINES: usize = 4_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamCompletion {
    pub root_session_id: String,
    pub session_id: String,
    pub agent_name: String,
    pub assistant_entry_id: String,
    pub tool_call_id: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TaskEvidenceTarget {
    Timeline { tree_id: String, task_id: String },
    Team { task_id: String },
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskEvidence {
    pub source_agent: Option<String>,
    pub edits: Vec<TaskEdit>,
    pub commands: Vec<TaskCommand>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub net_changes: Vec<TaskEdit>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub observed_changes: Vec<TaskEdit>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub unverified_edits: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub limited_observations: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub verifications: Vec<TaskVerification>,
    #[serde(skip)]
    records: Vec<Option<EditRecord>>,
}

#[derive(Debug)]
struct EditRecord {
    entry_id: String,
    call_id: String,
    path: String,
    key: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskEdit {
    pub id: String,
    pub path: String,
    pub tool: String,
    pub added_lines: u64,
    pub removed_lines: u64,
    pub hunks: Vec<DiffHunk>,
    pub truncated: bool,
}

impl TaskEvidence {
    pub(crate) fn add_net_changes(&mut self, header: &SessionHeader, base: &std::path::Path) {
        let records = std::mem::take(&mut self.records);
        if records.is_empty() && !self.unverified_edits {
            return;
        }
        if self.unverified_edits || records.iter().any(Option::is_none) {
            self.unverified_edits = true;
            return;
        }
        let Ok(reader) = ReceiptReader::new(header, base) else {
            self.unverified_edits = true;
            return;
        };
        let mut by_file = std::collections::BTreeMap::<_, Vec<_>>::new();
        for record in records.into_iter().flatten() {
            let Some(loaded) = reader.load(&record.key, &record.call_id, &record.path) else {
                self.unverified_edits = true;
                return;
            };
            by_file
                .entry(record.path)
                .or_default()
                .push((record.entry_id, loaded));
        }
        for (path, series) in by_file {
            let Some((_, first)) = series.first() else {
                continue;
            };
            let Some((last_id, last)) = series.last() else {
                continue;
            };
            if !series.windows(2).all(|pair| pair[1].1.follows(&pair[0].1)) {
                self.unverified_edits = true;
                continue;
            }
            let before = first.before.as_deref().unwrap_or_default();
            if let Some(net) = receipt_diff(last_id, &path, "net", before, &last.after) {
                self.net_changes.push(net);
            } else {
                self.unverified_edits = true;
            }
            let observed = match last.observe(&reader.root) {
                Ok(ReceiptObservation::Unchanged) => continue,
                Ok(ReceiptObservation::Changed(current)) => {
                    receipt_diff(last_id, &path, "observed", &last.after, &current)
                }
                Ok(ReceiptObservation::Removed) => {
                    receipt_diff(last_id, &path, "removed", &last.after, "")
                }
                Err(_) => None,
            };
            if let Some(observed) = observed {
                self.observed_changes.push(observed);
            } else {
                self.limited_observations = true;
            }
        }
    }
}

fn receipt_diff(id: &str, path: &str, tool: &str, before: &str, after: &str) -> Option<TaskEdit> {
    if before
        .split_inclusive(['\n', '\r'])
        .chain(after.split_inclusive(['\n', '\r']))
        .take(MAX_NET_INPUT_LINES + 1)
        .count()
        > MAX_NET_INPUT_LINES
    {
        return None;
    }
    let normalize = |text: &str| {
        text.strip_prefix('\u{feff}')
            .unwrap_or(text)
            .replace("\r\n", "\n")
    };
    let (_, mut hunks, added, removed, _) =
        crate::tools::build_structured_diff(&normalize(before), &normalize(after));
    let mut remaining = MAX_DIFF_LINES;
    let mut truncated = false;
    hunks.retain_mut(|hunk| {
        truncated |= hunk.lines.len() > remaining;
        hunk.lines.truncate(remaining);
        remaining -= hunk.lines.len();
        for line in &mut hunk.lines {
            if line.content.len() > MAX_DIFF_LINE_BYTES {
                line.content.truncate(
                    crate::tools::truncate_utf8_prefix(&line.content, MAX_DIFF_LINE_BYTES).len(),
                );
                truncated = true;
            }
        }
        !hunk.lines.is_empty()
    });
    Some(TaskEdit {
        id: id.into(),
        path: bounded(path, 1024, &mut truncated),
        tool: tool.into(),
        added_lines: added as u64,
        removed_lines: removed as u64,
        hunks,
        truncated,
    })
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CommandOutcome {
    Succeeded,
    Failed,
    NotRecorded,
}

impl CommandOutcome {
    pub(crate) fn from_exit(exit_code: Option<i32>, incomplete: bool, is_error: bool) -> Self {
        match (incomplete, exit_code, is_error) {
            (false, Some(0), false) => Self::Succeeded,
            (false, Some(code), _) if code != 0 => Self::Failed,
            _ => Self::NotRecorded,
        }
    }
}

pub(crate) fn shell_result(data: &Value) -> (Option<i32>, bool) {
    let code = data["exitCode"]
        .as_i64()
        .and_then(|n| i32::try_from(n).ok());
    let incomplete = ["timedOut", "aborted", "cancelled", "killed"]
        .iter()
        .any(|key| data[*key] == true)
        || !data["signal"].is_null()
        || (data["jobId"].is_string() && data["status"] != "finished");
    (code, incomplete)
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum VerificationStatus {
    Passed,
    Failed,
    Unverified,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum VerificationAction {
    Repair,
    Stop,
    Verified,
    Unverified,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct VerificationRun {
    pub status: VerificationStatus,
    pub attempt: u32,
    pub action: VerificationAction,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskVerification {
    pub id: String,
    pub summary: String,
    pub reproduce: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    pub status: VerificationStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskCommand {
    pub id: String,
    pub command: String,
    pub output: String,
    pub exit_code: Option<i32>,
    pub outcome: CommandOutcome,
    pub is_test: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_run: Option<VerificationRun>,
    #[serde(skip)]
    call_id: Option<String>,
    pub truncated: bool,
}

pub(crate) fn timeline_evidence(
    path: &[&SessionLine],
    tree_id: &str,
    task_id: &str,
) -> Option<TaskEvidence> {
    for (index, entry) in path.iter().enumerate().rev() {
        match &entry.payload {
            SessionPayload::TimelineTreeUpdate { tree, receipt, .. } if tree.id == tree_id => {
                if !tree.tasks.iter().any(|task| task.id == task_id) {
                    return None;
                }
                if receipt.as_ref().is_some_and(|receipt| {
                    receipt.tree == tree_id
                        && (receipt.tasks.iter().any(|task| task.id == task_id)
                            || receipt.extra_task_ids.iter().any(|id| id == task_id))
                }) {
                    return Some(collect_turn(path, index));
                }
                if receipt.as_ref().is_some_and(|receipt| {
                    receipt.total > receipt.tasks.len() + receipt.extra_task_ids.len()
                }) {
                    return None;
                }
            }
            SessionPayload::TimelineRemove { tree_id: removed } if removed == tree_id => {
                return None;
            }
            SessionPayload::TimelineImport { tree, .. } if tree.id == tree_id => return None,
            _ => {}
        }
    }
    None
}

pub(crate) fn team_completion<'a>(
    path: &[&'a SessionLine],
    root_session_id: &str,
    task_id: &str,
) -> Option<(usize, &'a TeamCompletion)> {
    let mut latest = None;
    let mut anchor = None;
    for (index, entry) in path.iter().enumerate() {
        if let SessionPayload::TeamTaskUpdate { task, completion } = &entry.payload {
            if task.id != task_id || latest.is_some_and(|revision| revision > task.revision) {
                continue;
            }
            latest = Some(task.revision);
            if task.status != TeamTaskStatus::Completed {
                anchor = None;
            } else if let Some(completion) = completion {
                anchor =
                    (completion.root_session_id == root_session_id).then_some((index, completion));
            }
        }
    }
    anchor
}

fn matches_completion(entry: &SessionLine, completion: &TeamCompletion, task_id: &str) -> bool {
    entry.id == completion.assistant_entry_id
        && matches!(
            &entry.payload,
            SessionPayload::Message { message: AgentMessage::Assistant { content, .. } }
                if content.iter().any(|part| matches!(part,
                    AssistantContentPart::ToolCall { id, name, arguments }
                        if id == &completion.tool_call_id && name == "team_task_update"
                            && arguments.get("action").and_then(Value::as_str).map(str::trim) == Some("complete")
                            && arguments.get("task_id").and_then(Value::as_str).map(str::trim) == Some(task_id)))
        )
}

pub(crate) fn team_evidence(
    path: &[&SessionLine],
    completion: &TeamCompletion,
    task_id: &str,
    root_update_index: Option<usize>,
) -> Option<TaskEvidence> {
    let anchor = path
        .iter()
        .position(|entry| matches_completion(entry, completion, task_id))?;
    let end = match root_update_index {
        Some(index) if anchor < index => index,
        Some(_) => return None,
        None => path
            .iter()
            .enumerate()
            .skip(anchor + 1)
            .take_while(|(_, entry)| {
                !entry.payload.is_turn_boundary()
                    && !matches!(
                        entry.payload,
                        SessionPayload::Message {
                            message: AgentMessage::Assistant { .. },
                        }
                    )
            })
            .find_map(|(index, entry)| match &entry.payload {
                SessionPayload::Message {
                    message:
                        AgentMessage::ToolResult {
                            tool_call_id,
                            tool_name,
                            ..
                        },
                } if tool_call_id == &completion.tool_call_id
                    && tool_name == "team_task_update" =>
                {
                    Some(index)
                }
                _ => None,
            })
            .unwrap_or(anchor),
    };
    let mut evidence = collect_turn(path, end);
    evidence.source_agent = Some(bounded(
        &completion.agent_name,
        256,
        &mut evidence.truncated,
    ));
    Some(evidence)
}

fn collect_turn(path: &[&SessionLine], end: usize) -> TaskEvidence {
    let start = path[..end]
        .iter()
        .rposition(|entry| {
            entry.payload.is_turn_boundary()
                || matches!(entry.payload, SessionPayload::SubagentDescriptor { .. })
        })
        .map_or(0, |index| index + 1);
    let mut evidence = TaskEvidence::default();
    let mut shell_calls = HashMap::new();
    let mut jobs = HashMap::new();
    let mut pending_edits = std::collections::HashSet::new();

    for entry in &path[start..end] {
        match &entry.payload {
            SessionPayload::Message {
                message: AgentMessage::Assistant { content, .. },
            } => {
                for part in content {
                    if let AssistantContentPart::ToolCall {
                        id,
                        name,
                        arguments,
                    } = part
                    {
                        if name == "bash" {
                            shell_calls.insert(id.as_str(), arguments);
                        } else if matches!(name.as_str(), "write" | "edit" | "code_refactor") {
                            pending_edits.insert((id.as_str(), name.as_str()));
                        }
                    }
                }
            }
            SessionPayload::Message {
                message:
                    AgentMessage::ToolResult {
                        tool_name,
                        tool_call_id,
                        details,
                        is_error,
                        ..
                    },
            } if matches!(tool_name.as_str(), "write" | "edit" | "code_refactor") => {
                let paired = pending_edits.remove(&(tool_call_id.as_str(), tool_name.as_str()));
                if *is_error {
                    continue;
                }
                let Some(files) = details.as_ref().and_then(|d| edit_details(tool_name, d)) else {
                    evidence.unverified_edits = true;
                    continue;
                };
                for (i, file) in files.iter().enumerate() {
                    let id = if tool_name == "code_refactor" {
                        format!("{}:{i}", entry.id)
                    } else {
                        entry.id.clone()
                    };
                    if evidence.records.len() < MAX_EDITS {
                        evidence.records.push(paired.then_some(file).and_then(|d| {
                            Some(EditRecord {
                                entry_id: id.clone(),
                                call_id: tool_call_id.clone(),
                                path: d.get("recordedPath")?.as_str()?.to_owned(),
                                key: d.get("fileRewindId")?.as_str()?.to_owned(),
                            })
                        }));
                    } else {
                        evidence.unverified_edits = true;
                    }
                    if let Some(mut edit) = recorded_edit(entry, tool_name, file) {
                        edit.id = id;
                        evidence.edits.push(edit);
                        if evidence.edits.len() > MAX_EDITS {
                            evidence.edits.remove(0);
                            evidence.truncated = true;
                        }
                    }
                }
            }
            SessionPayload::Message {
                message:
                    AgentMessage::ToolResult {
                        tool_call_id,
                        tool_name,
                        content,
                        details,
                        is_error,
                        ..
                    },
            } if tool_name == "bash" => {
                let Some(arguments) = shell_calls.remove(tool_call_id.as_str()) else {
                    continue;
                };
                let data = details.as_ref().unwrap_or(&Value::Null);
                let job_id = data.get("jobId").and_then(Value::as_str);
                let requested_job = arguments
                    .get("job_id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|id| !id.is_empty());
                let command = arguments.get("command").and_then(Value::as_str);
                let (command, job_id) = match (command, requested_job, job_id) {
                    (Some(command), None, job_id) => (command, job_id),
                    // Polling can include an ignored command. Only the original
                    // launch is evidence of what actually ran.
                    (_, Some(requested), Some(recorded)) if requested == recorded => {
                        let Some(&command) = jobs.get(recorded) else {
                            continue;
                        };
                        (command, Some(recorded))
                    }
                    _ => continue,
                };
                if let Some(job_id) = job_id {
                    jobs.insert(job_id, command);
                }
                let (exit_code, incomplete) = shell_result(data);
                let mut truncated = data.get("truncated").and_then(Value::as_bool) == Some(true);
                let output = recorded_output(content, &mut truncated);
                let mut result = task_command(
                    entry, command, &output, exit_code, incomplete, *is_error, truncated,
                );
                if result.is_test {
                    result.verification_run = data
                        .get("verificationRun")
                        .and_then(|run| VerificationRun::deserialize(run).ok());
                    if result.verification_run.is_some() {
                        result.call_id = Some(tool_call_id.clone());
                    }
                }
                if let Some(job_id) = job_id {
                    if let Some(index) = evidence
                        .commands
                        .iter()
                        .position(|prior| prior.id == job_id)
                    {
                        let prior = evidence.commands.remove(index);
                        // 再次轮询同一终态时，保留首次返回退出码的调用 ID 和纠错记录。
                        if prior.outcome != CommandOutcome::NotRecorded
                            && (result.outcome == CommandOutcome::NotRecorded
                                || prior.verification_run.is_some())
                        {
                            result = prior;
                        }
                    }
                    result.id = bounded(job_id, 256, &mut result.truncated);
                }
                evidence.commands.push(result);
            }
            SessionPayload::Message {
                message:
                    AgentMessage::ToolResult {
                        tool_name,
                        details,
                        is_error,
                        ..
                    },
            } if tool_name == "record_verification" && !*is_error => {
                let Some(record) = details.as_ref().and_then(|d| d.get("verification")) else {
                    continue;
                };
                let Some(summary) = record.get("summary").and_then(Value::as_str) else {
                    continue;
                };
                let reproduce = record
                    .get("reproduce")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let mut truncated = record
                    .get("truncated")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let before = record
                    .get("before")
                    .and_then(Value::as_str)
                    .map(|text| bounded(text, MAX_OUTPUT_BYTES, &mut truncated));
                let after = record
                    .get("after")
                    .and_then(Value::as_str)
                    .map(|text| bounded(text, MAX_OUTPUT_BYTES, &mut truncated));
                let status = match record.get("status").and_then(Value::as_str) {
                    Some("passed") => VerificationStatus::Passed,
                    Some("failed") => VerificationStatus::Failed,
                    _ => VerificationStatus::Unverified,
                };
                // 来源必须能回指同一轮的已配对命令，不能仅凭模型提供的描述标成实测。
                let exit_code = record
                    .get("commandCallId")
                    .and_then(Value::as_str)
                    .and_then(|id| {
                        evidence
                            .commands
                            .iter()
                            .rev()
                            .find(|cmd| {
                                cmd.call_id.as_deref() == Some(id)
                                    && cmd.command.trim() == reproduce
                                    && matches!(
                                        (status, cmd.outcome),
                                        (VerificationStatus::Passed, CommandOutcome::Succeeded)
                                            | (VerificationStatus::Failed, CommandOutcome::Failed)
                                    )
                            })?
                            .exit_code
                    });
                evidence.verifications.push(TaskVerification {
                    id: entry.id.clone(),
                    source: exit_code.map(|_| "command"),
                    exit_code,
                    summary: bounded(summary, 512, &mut truncated),
                    reproduce: bounded(reproduce, MAX_OUTPUT_BYTES, &mut truncated),
                    before,
                    after,
                    status,
                    truncated,
                });
                if evidence.verifications.len() > 8 {
                    evidence.verifications.remove(0);
                    evidence.truncated = true;
                }
            }
            SessionPayload::BashExecution {
                command,
                output,
                exit_code,
                cancelled,
                truncated,
                ..
            } => {
                evidence.commands.push(task_command(
                    entry, command, output, *exit_code, *cancelled, false, *truncated,
                ));
            }
            _ => {}
        }
        if evidence.commands.len() > MAX_COMMANDS {
            evidence.commands.remove(0);
            evidence.truncated = true;
        }
    }
    evidence.unverified_edits |= !pending_edits.is_empty();
    evidence
}

fn bounded(text: &str, max: usize, truncated: &mut bool) -> String {
    if text.len() > max {
        *truncated = true;
        crate::tools::truncate_utf8_prefix(text, max).to_string()
    } else {
        text.to_string()
    }
}

fn recorded_output(content: &[ToolResultContentPart], truncated: &mut bool) -> String {
    let mut output = String::new();
    for part in content {
        if let ToolResultContentPart::Text { text } = part {
            if !output.is_empty() && output.len() < MAX_OUTPUT_BYTES {
                output.push('\n');
            }
            output.push_str(&bounded(text, MAX_OUTPUT_BYTES - output.len(), truncated));
            if *truncated && MAX_OUTPUT_BYTES - output.len() < 4 {
                break;
            }
        }
    }
    output
}

fn task_command(
    entry: &SessionLine,
    command: &str,
    output: &str,
    exit_code: Option<i32>,
    incomplete: bool,
    is_error: bool,
    mut truncated: bool,
) -> TaskCommand {
    let outcome = CommandOutcome::from_exit(exit_code, incomplete, is_error);
    TaskCommand {
        id: entry.id.clone(),
        command: bounded(command, 1024, &mut truncated),
        output: bounded(output, MAX_OUTPUT_BYTES, &mut truncated),
        exit_code,
        outcome,
        is_test: is_direct_test(command),
        verification_run: None,
        call_id: None,
        truncated,
    }
}

pub(crate) fn is_direct_test(command: &str) -> bool {
    if !command
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || b" \t-_.:/\\=,@+".contains(&byte))
    {
        return false;
    }
    let words: Vec<_> = command.split_ascii_whitespace().take(65).collect();
    if words.len() > 64 {
        return false;
    }
    if matches!(words.as_slice(), ["node", "--test", options @ ..] if options.contains(&"-v")) {
        return false;
    }
    if matches!(words.as_slice(), ["go", "test", options @ ..]
        if options.contains(&"-c") || options.contains(&"-c=true"))
    {
        return false;
    }
    if words.iter().any(|word| {
        matches!(
            *word,
            "-h" | "-V"
                | "--help"
                | "--version"
                | "--list"
                | "--list-tests"
                | "--listTests"
                | "--showConfig"
                | "--no-run"
                | "--dry-run"
                | "--collect-only"
                | "--collectonly"
                | "-co"
                | "-list"
                | "--if-present"
                | "--passWithNoTests"
                | "--pass-with-no-tests"
        ) || word.starts_with("-list=")
            || word.starts_with("--if-present=")
    }) {
        return false;
    }
    matches!(
        words.as_slice(),
        [
            "cargo" | "go" | "npm" | "pnpm" | "yarn" | "bun" | "deno" | "dotnet",
            "test",
            ..
        ] | ["npm" | "pnpm" | "yarn" | "bun", "run", "test", ..]
            | ["node", "--test", ..]
            | ["pytest", ..]
            | ["python" | "python3", "-m", "pytest" | "unittest", ..]
            | ["vitest", "run", ..]
            | ["npx", "vitest", "run", ..]
            | ["npx" | "pnpm" | "yarn", "playwright", "test", ..]
            | ["pnpm", "exec", "playwright", "test", ..]
    )
}

fn recorded_edit(entry: &SessionLine, tool: &str, details: &Value) -> Option<TaskEdit> {
    if details.get("fileUnchanged").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let path = details
        .get("recordedPath")
        .and_then(Value::as_str)
        .or_else(|| details.get("path").and_then(Value::as_str))?;
    let mut truncated = false;
    let mut hunks = Vec::new();
    let mut remaining = MAX_DIFF_LINES;
    if let Some(records) = details.get("hunks").and_then(Value::as_array) {
        for record in records {
            if remaining == 0 || hunks.len() == MAX_DIFF_LINES {
                truncated = true;
                break;
            }
            let Some(lines) = record.get("lines").and_then(Value::as_array) else {
                continue;
            };
            truncated |= lines.len() > remaining;
            let lines: Vec<_> = lines
                .iter()
                .take(remaining)
                .filter_map(|line| {
                    Some(DiffLine {
                        kind: match line.get("kind")?.as_str()? {
                            kind @ ("context" | "add" | "del") => kind.to_string(),
                            _ => return None,
                        },
                        old_line: line.get("oldLine").and_then(number),
                        new_line: line.get("newLine").and_then(number),
                        content: bounded(
                            line.get("content")?.as_str()?,
                            MAX_DIFF_LINE_BYTES,
                            &mut truncated,
                        ),
                    })
                })
                .collect();
            remaining -= lines.len();
            if !lines.is_empty() {
                hunks.push(DiffHunk {
                    old_start: record.get("oldStart").and_then(number).unwrap_or_default(),
                    old_lines: record.get("oldLines").and_then(number).unwrap_or_default(),
                    new_start: record.get("newStart").and_then(number).unwrap_or_default(),
                    new_lines: record.get("newLines").and_then(number).unwrap_or_default(),
                    lines,
                });
            }
        }
    }
    Some(TaskEdit {
        id: entry.id.clone(),
        path: bounded(path, 1024, &mut truncated),
        tool: tool.to_string(),
        added_lines: details
            .get("addedLines")
            .and_then(Value::as_u64)
            .unwrap_or_default(),
        removed_lines: details
            .get("removedLines")
            .and_then(Value::as_u64)
            .unwrap_or_default(),
        hunks,
        truncated,
    })
}

fn number(value: &Value) -> Option<usize> {
    usize::try_from(value.as_u64()?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::models::ApiProtocol;
    use crate::config::settings::ThinkingLevel;
    use crate::llm::UserContentPart;
    use crate::session::manager::SessionManager;
    use crate::session::timeline::{
        build_task_receipt, patch_tasks, TimelineTaskPatch, TimelineTree,
    };
    use serde_json::json;
    use std::path::Path;

    fn session() -> SessionManager {
        SessionManager::create_in_memory(Path::new("."), "test", "model", ThinkingLevel::Off, None)
            .unwrap()
    }

    #[test]
    fn record_verification_tool_result_becomes_task_evidence() {
        let mut mgr = session();
        user(&mut mgr, "fix the utf16 search");
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::ToolResult {
                tool_call_id: "verify-1".into(),
                tool_name: "record_verification".into(),
                content: vec![],
                is_error: false,
                timestamp: 1,
                details: Some(json!({"verification": {
                    "summary": "UTF-16 中文可以被 grep 搜到",
                    "reproduce": "grep 中文 utf16.txt",
                    "before": "No matches found.",
                    "after": "utf16.txt:2: needle 中文",
                    "status": "passed",
                    "truncated": false
                }})),
            },
        })
        .unwrap();

        let path = mgr.active_path_entries();
        let evidence = collect_turn(&path, path.len());
        assert_eq!(evidence.verifications.len(), 1);
        let verification = &evidence.verifications[0];
        assert_eq!(verification.status, VerificationStatus::Passed);
        assert_eq!(verification.source, None);
        assert_eq!(verification.summary, "UTF-16 中文可以被 grep 搜到");
        assert_eq!(verification.before.as_deref(), Some("No matches found."));
        assert_eq!(
            verification.after.as_deref(),
            Some("utf16.txt:2: needle 中文")
        );
        assert!(!verification.truncated);
    }

    #[tokio::test]
    async fn refactor_preview_is_not_an_edit_and_one_apply_rewinds_both_files() {
        use crate::config::{paths::PiPaths, project_trust::ProjectTrust};
        use crate::session::file_rewind::{self, batch::Change, FileRewindRecorder};
        use crate::tools::{code_refactor::CodeRefactorTool, AgentTool, ToolContext};
        use tokio_util::sync::CancellationToken;

        let temp = std::env::temp_dir().join(format!("pragent-batch-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(temp.join("project/src")).unwrap();
        let root = temp.join("project").canonicalize().unwrap();
        let paths = PiPaths::resolve_with_dir(Some(&temp));
        let trust = ProjectTrust::inspect(&paths, &root).unwrap();
        let tool = CodeRefactorTool::new(paths.clone(), trust.clone());
        let mut mgr = SessionManager::create_with_options(
            &root,
            Some(&paths.sessions_dir),
            true,
            "test",
            "model",
            ThinkingLevel::Off,
            None,
        )
        .unwrap();
        user(&mut mgr, "批量重构");
        let turn = mgr.active_path_entries().last().unwrap().id.clone();
        let base = paths.file_rewind_dir();
        let ctx = ToolContext {
            cwd: root.clone(),
            allow_outside_workspace: true,
            file_rewind: Some(FileRewindRecorder {
                directory: file_rewind::record_directory(&base, &mgr.header.id),
                session_id: mgr.header.id.clone(),
                call_id: "apply".into(),
            }),
            ..Default::default()
        };
        let originals = [
            ("a.ts", "\u{feff}old(1);\r\n"),
            ("src/中文.ts", "old(2);\n"),
        ];
        let changes = originals.map(|(path, text)| {
            std::fs::write(root.join(path), text).unwrap();
            Change::new(&root, path.into(), text, text.replace("old", "newCall"), 1).unwrap()
        });
        let preview = tool.stage(root.clone(), Vec::from(changes)).unwrap();
        let ToolResultContentPart::Text { text } = &preview.content[0] else {
            panic!()
        };
        let body: Value = serde_json::from_str(text).unwrap();
        let args = json!({"mode":"apply", "previewId":body["previewId"]});
        let apply = |tool: CodeRefactorTool| {
            let ctx = ctx.clone();
            let args = args.clone();
            async move {
                tool.execute(args, &ctx, CancellationToken::new())
                    .await
                    .unwrap()
            }
        };
        assert!(apply(CodeRefactorTool::new(paths, trust)).await.is_error);
        for (path, text) in originals {
            assert_eq!(std::fs::read(root.join(path)).unwrap(), text.as_bytes());
        }
        let applied = apply(tool.clone()).await;
        assert!(!applied.is_error, "{:?}", applied.content);
        assert!(apply(tool).await.is_error);
        for (id, output) in [("preview", preview), ("apply", applied)] {
            mgr.append_payload(SessionPayload::Message {
                message: AgentMessage::Assistant {
                    content: vec![AssistantContentPart::ToolCall {
                        id: id.into(),
                        name: "code_refactor".into(),
                        arguments: json!({}),
                    }],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "test".into(),
                    model: "model".into(),
                    usage: None,
                    stop_reason: None,
                    error_message: None,
                    timestamp: 1,
                },
            })
            .unwrap();
            mgr.append_payload(SessionPayload::Message {
                message: AgentMessage::ToolResult {
                    tool_call_id: id.into(),
                    tool_name: "code_refactor".into(),
                    content: output.content,
                    details: output.details,
                    is_error: false,
                    timestamp: 2,
                },
            })
            .unwrap();
        }
        let path = mgr.active_path_entries();
        let mut evidence = collect_turn(&path, path.len());
        evidence.add_net_changes(&mgr.header, &base);
        assert!(!evidence.unverified_edits);
        assert_eq!(evidence.edits.len(), 2);
        assert_ne!(evidence.edits[0].id, evidence.edits[1].id);
        assert_eq!(evidence.net_changes.len(), 2);
        for (path, text) in originals {
            assert_eq!(
                std::fs::read(root.join(path)).unwrap(),
                text.replace("old", "newCall").as_bytes()
            );
        }
        let rewind = file_rewind::preview(&mgr, &base, &turn).unwrap();
        let token = serde_json::to_value(rewind).unwrap();
        assert_eq!(
            file_rewind::apply(&mgr, &base, &turn, token["token"].as_str().unwrap()).unwrap(),
            2
        );
        for (path, text) in originals {
            assert_eq!(std::fs::read(root.join(path)).unwrap(), text.as_bytes());
        }
        std::fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn net_changes_merge_verified_history_without_attributing_current_workspace_edits() {
        use crate::session::file_rewind::{record_directory, FileRewindRecorder};

        let temp = std::env::temp_dir().join(format!("pragent-net-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(temp.join("project")).unwrap();
        let root = temp.join("project").canonicalize().unwrap();
        let base = temp.join("records");
        let mut mgr = SessionManager::create_with_options(
            &root,
            Some(&temp),
            true,
            "test",
            "model",
            ThinkingLevel::Off,
            None,
        )
        .unwrap();
        user(&mut mgr, "change a file twice");
        let file = root.join("验收.txt");
        std::fs::write(&file, "start\r\n").unwrap();
        let mut append_edit = |call: &str, before: &str, after: &str| {
            let recorder = FileRewindRecorder {
                directory: record_directory(&base, &mgr.header.id),
                session_id: mgr.header.id.clone(),
                call_id: call.into(),
            };
            let pending = FileRewindRecorder::capture(&root, &file, Some(before), after).unwrap();
            std::fs::write(&file, after).unwrap();
            let (key, relative) = recorder.finish(&root, pending, after).unwrap();
            mgr.append_payload(SessionPayload::Message {
                message: AgentMessage::Assistant {
                    content: vec![AssistantContentPart::ToolCall {
                        id: call.into(),
                        name: "edit".into(),
                        arguments: json!({}),
                    }],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "test".into(),
                    model: "model".into(),
                    usage: None,
                    stop_reason: None,
                    error_message: None,
                    timestamp: 1,
                },
            })
            .unwrap();
            mgr.append_payload(SessionPayload::Message {
                message: AgentMessage::ToolResult {
                    tool_call_id: call.into(),
                    tool_name: "edit".into(),
                    content: vec![],
                    is_error: false,
                    timestamp: 1,
                    details: Some(json!({"fileRewindId":key,"recordedPath":relative})),
                },
            })
            .unwrap();
            key
        };
        let first = append_edit("first", "start\r\n", "middle\r\n");
        let second = append_edit("second", "middle\r\n", "final\r\n");
        std::fs::write(&file, "external\r\n").unwrap();
        let path = mgr.active_path_entries();
        let evidence = || {
            let mut evidence = collect_turn(&path, path.len());
            evidence.add_net_changes(&mgr.header, &base);
            evidence
        };
        let result = evidence();
        assert_eq!(result.edits.len(), 2);
        assert_eq!(result.net_changes.len(), 1);
        assert_eq!(result.observed_changes.len(), 1);
        assert!(!result.unverified_edits);
        let historical: Vec<_> = result.net_changes[0].hunks[0]
            .lines
            .iter()
            .map(|line| line.content.as_str())
            .collect();
        assert_eq!(historical, ["start", "final"]);
        assert_eq!(
            result.observed_changes[0].hunks[0].lines[1].content,
            "external"
        );
        assert!(!result.limited_observations);

        std::fs::write(&file, [0]).unwrap();
        let binary = evidence();
        assert_eq!(binary.net_changes.len(), 1);
        assert!(binary.observed_changes.is_empty());
        assert!(binary.limited_observations);
        std::fs::remove_file(&file).unwrap();
        assert_eq!(evidence().observed_changes[0].tool, "removed");

        let second_path = record_directory(&base, &mgr.header.id).join(second);
        let mut record: Value =
            serde_json::from_slice(&std::fs::read(&second_path).unwrap()).unwrap();
        record["before"]["stamp"]["modified"] =
            json!({"secs_since_epoch": 1, "nanos_since_epoch": 0});
        std::fs::write(&second_path, serde_json::to_vec(&record).unwrap()).unwrap();
        let discontinuous = evidence();
        assert!(discontinuous.unverified_edits);
        assert!(discontinuous.net_changes.is_empty());
        assert!(discontinuous.observed_changes.is_empty());
        record.as_object_mut().unwrap().remove("after_text");
        std::fs::write(&second_path, serde_json::to_vec(&record).unwrap()).unwrap();
        assert!(evidence().unverified_edits);
        let first_path = record_directory(&base, &mgr.header.id).join(first);
        std::fs::remove_file(first_path).unwrap();
        assert!(evidence().unverified_edits);
        std::fs::remove_dir_all(temp).unwrap();
    }

    fn user(mgr: &mut SessionManager, text: &str) {
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::User {
                content: vec![UserContentPart::Text { text: text.into() }],
                timestamp: 1,
            },
        })
        .unwrap();
    }

    fn inline_shell(mgr: &mut SessionManager, command: &str, exit_code: Option<i32>) {
        mgr.append_payload(SessionPayload::BashExecution {
            command: command.into(),
            output: command.into(),
            exit_code,
            cancelled: false,
            truncated: false,
            full_output_path: None,
            exclude_from_context: false,
        })
        .unwrap();
    }

    #[test]
    fn timeline_matches_active_branch_and_tasks_beyond_the_visible_batch() {
        let mut mgr = session();
        let empty = TimelineTree {
            id: "tree".into(),
            title: "Tree".into(),
            description: String::new(),
            tasks: Vec::new(),
            created_at: 1,
            last_task_update: None,
        };
        let patches: Vec<_> = (1..=8)
            .map(|index| TimelineTaskPatch {
                id: format!("task-{index}"),
                title: Some(format!("Task {index}")),
                ..Default::default()
            })
            .collect();
        let tree = TimelineTree {
            tasks: patch_tasks(&[], &patches, 2, 12, false).unwrap(),
            ..empty.clone()
        };
        let base = mgr
            .append_payload(SessionPayload::TimelineImport {
                call_id: "import".into(),
                tree: tree.clone(),
                annotations: Vec::new(),
            })
            .unwrap();
        user(&mut mgr, "previous turn");
        inline_shell(&mut mgr, "go test", Some(0));
        user(&mut mgr, "this turn");
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::ToolResult {
                tool_call_id: "edit".into(),
                tool_name: "edit".into(),
                content: Vec::new(),
                details: Some(json!({
                    "path": "src/build.rs",
                    "addedLines": 1,
                    "hunks": [{"oldStart": 1, "oldLines": 0, "newStart": 1, "newLines": 1,
                        "lines": [{"kind": "add", "newLine": 1, "content": "fn verify() {}"}]}],
                })),
                is_error: false,
                timestamp: 2,
            },
        })
        .unwrap();
        inline_shell(&mut mgr, "pnpm test", Some(1));
        user(
            &mut mgr,
            "<goal_continue id=\"test\">continue</goal_continue>",
        );
        let changes: Vec<_> = patches
            .iter()
            .take(7)
            .map(|patch| TimelineTaskPatch {
                id: patch.id.clone(),
                note: Some("changed".into()),
                ..Default::default()
            })
            .collect();
        let tasks = patch_tasks(&tree.tasks, &changes, 3, 12, false).unwrap();
        let receipt = build_task_receipt(&tree, &tasks, &changes, 3).unwrap();
        assert_eq!(receipt.tasks.len(), 6);
        assert_eq!(receipt.extra_task_ids, vec!["task-7"]);
        let updated = TimelineTree { tasks, ..tree };
        let anchored = mgr
            .append_payload(SessionPayload::TimelineTreeUpdate {
                call_id: "update".into(),
                tree: updated.clone(),
                receipt: Some(receipt.clone()),
            })
            .unwrap();
        inline_shell(&mut mgr, "cargo test", Some(0));
        let path = mgr.active_path_entries();
        let found = timeline_evidence(&path, "tree", "task-7").unwrap();
        assert_eq!(found.edits[0].path, "src/build.rs");
        assert_eq!(found.edits[0].hunks[0].lines[0].content, "fn verify() {}");
        assert_eq!(found.commands.len(), 1);
        assert_eq!(found.commands[0].command, "pnpm test");
        assert_eq!(found.commands[0].outcome, CommandOutcome::Failed);
        assert!(timeline_evidence(&path, "tree", "task-8").is_none());
        assert!(timeline_evidence(&path, "other", "task-7").is_none());

        mgr.active_leaf_id = Some(base.id);
        assert!(timeline_evidence(&mgr.active_path_entries(), "tree", "task-7").is_none());
        mgr.active_leaf_id = Some(anchored.id);
        let mut legacy = serde_json::to_value(receipt).unwrap();
        legacy.as_object_mut().unwrap().remove("extraTaskIds");
        mgr.append_payload(SessionPayload::TimelineTreeUpdate {
            call_id: "legacy".into(),
            tree: updated,
            receipt: Some(serde_json::from_value(legacy).unwrap()),
        })
        .unwrap();
        assert!(timeline_evidence(&mgr.active_path_entries(), "tree", "task-7").is_none());
        assert!(timeline_evidence(&mgr.active_path_entries(), "tree", "task-1").is_some());
        mgr.append_payload(SessionPayload::TimelineRemove {
            tree_id: "tree".into(),
        })
        .unwrap();
        assert!(timeline_evidence(&mgr.active_path_entries(), "tree", "task-1").is_none());
    }

    #[test]
    fn shell_status_requires_a_recorded_terminal_exit_and_a_direct_test_command() {
        let mut mgr = session();
        user(&mut mgr, "test the changes");
        for (index, arguments, details, is_error) in [
            (
                "compile-only",
                json!({"command": "cargo test --no-run"}),
                json!({"exitCode": 0}),
                false,
            ),
            (
                "compound",
                json!({"command": "pnpm test || true"}),
                json!({"exitCode": 0}),
                false,
            ),
            (
                "timeout",
                json!({"command": "pytest"}),
                json!({"timedOut": true}),
                true,
            ),
            (
                "cancel",
                json!({"command": "cargo test"}),
                json!({"aborted": true, "exitCode": 0}),
                true,
            ),
            (
                "job-start",
                json!({"command": "go test ./...", "run_in_background": true, "job_id": "", "wait_secs": 0, "kill": false}),
                json!({"jobId": "job", "status": "started"}),
                false,
            ),
            (
                "job-finish",
                json!({"job_id": "job", "command": "true"}),
                json!({"jobId": "job", "status": "finished", "exitCode": 0,
                    "verificationRun":{"status":"passed", "attempt":2, "action":"verified"}}),
                false,
            ),
            (
                "job-polled-again",
                json!({"job_id":"job"}),
                json!({"jobId":"job", "status":"finished", "exitCode":0}),
                false,
            ),
            (
                "unrelated-job",
                json!({"job_id": "other"}),
                json!({"jobId": "other", "status": "finished", "exitCode": 0}),
                false,
            ),
            (
                "unobserved-job",
                json!({"command": "pnpm test", "run_in_background": true}),
                json!({"jobId": "pending", "status": "started"}),
                false,
            ),
        ] {
            mgr.append_payload(SessionPayload::Message {
                message: AgentMessage::Assistant {
                    content: vec![AssistantContentPart::ToolCall {
                        id: index.into(),
                        name: "bash".into(),
                        arguments,
                    }],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "test".into(),
                    model: "model".into(),
                    usage: None,
                    stop_reason: None,
                    error_message: None,
                    timestamp: 2,
                },
            })
            .unwrap();
            mgr.append_payload(SessionPayload::Message {
                message: AgentMessage::ToolResult {
                    tool_call_id: index.into(),
                    tool_name: "bash".into(),
                    content: vec![ToolResultContentPart::Text {
                        text: "结".repeat(MAX_OUTPUT_BYTES),
                    }],
                    details: Some(details),
                    is_error,
                    timestamp: 3,
                },
            })
            .unwrap();
        }
        for id in ["job-finish", "other"] {
            mgr.append_payload(SessionPayload::Message {
                message: AgentMessage::ToolResult {
                    tool_call_id: format!("verify-{id}"),
                    tool_name: "record_verification".into(),
                    content: Vec::new(),
                    details: Some(json!({"verification": {
                        "summary":"实测", "reproduce":"go test ./...", "status":"passed",
                        "source":"command", "commandCallId":id, "exitCode":0
                    }})),
                    is_error: false,
                    timestamp: 4,
                },
            })
            .unwrap();
        }
        let path = mgr.active_path_entries();
        let evidence = collect_turn(&path, path.len());
        assert_eq!(evidence.verifications[0].source, Some("command"));
        assert_eq!(evidence.verifications[0].exit_code, Some(0));
        assert_eq!(evidence.verifications[1].source, None);
        assert_eq!(
            evidence.commands[4]
                .verification_run
                .as_ref()
                .unwrap()
                .attempt,
            2
        );
        assert_eq!(
            evidence
                .commands
                .iter()
                .map(|item| (item.is_test, item.outcome))
                .collect::<Vec<_>>(),
            vec![
                (false, CommandOutcome::Succeeded),
                (false, CommandOutcome::Succeeded),
                (true, CommandOutcome::NotRecorded),
                (true, CommandOutcome::NotRecorded),
                (true, CommandOutcome::Succeeded),
                (true, CommandOutcome::NotRecorded),
            ]
        );
        assert!(evidence
            .commands
            .iter()
            .all(|command| command.truncated && command.output.len() <= MAX_OUTPUT_BYTES));
    }
}
