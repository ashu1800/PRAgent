use std::collections::{HashMap, HashSet};
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};

use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::config::settings::{PiSettings, ThinkingLevel};
use crate::error::{AppError, AppResult};
use crate::llm::{AgentMessage, AssistantContentPart, UserContentPart};
use crate::session::goal::GoalState;
use crate::session::path::new_session_file_path;
use crate::session::schema::{
    CompactionDetails, DisplayEntry, SessionHeader, SessionLine, SessionPayload, SessionTreeNode,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextStats {
    pub estimated_tokens: u32,
    pub context_window: u32,
    pub usage_ratio: f64,
    pub compaction_count: usize,
    pub system_tokens: u32,
    pub system_prompt_tokens: u32,
    pub tools_tokens: u32,
    pub messages_tokens: u32,
    pub uncached_input_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub output_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLoadedState {
    pub session_id: String,
    pub session_path: String,
    pub cwd: String,
    pub name: Option<String>,
    pub active_leaf_id: Option<String>,
    pub active_provider: String,
    pub active_model_id: String,
    pub thinking_level: ThinkingLevel,
    pub plan_mode: bool,
    pub goal_state: Option<GoalState>,
    pub linear_entries: Vec<DisplayEntry>,
    pub total_entries: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub load_warnings: Vec<String>,
    pub context_stats: ContextStats,
}

pub struct SessionContextBuild {
    pub llm_messages: Vec<AgentMessage>,
    pub display_entries: Vec<DisplayEntry>,
    pub active_provider: String,
    pub active_model_id: String,
    pub thinking_level: ThinkingLevel,
    pub plan_mode: bool,
    pub goal_state: Option<GoalState>,
    pub compaction_count: usize,
    pub estimated_tokens: u32,
}

#[derive(Debug, Clone)]
pub struct SessionManager {
    pub header: SessionHeader,
    pub file_path: PathBuf,
    pub persist: bool,
    pub entries: Vec<SessionLine>,
    pub index_by_id: HashMap<String, usize>,
    pub active_leaf_id: Option<String>,
    pub load_warnings: Vec<String>,
}

impl SessionManager {
    pub fn create(
        cwd: &Path,
        default_provider: &str,
        default_model: &str,
        default_thinking: ThinkingLevel,
        parent_session: Option<String>,
    ) -> AppResult<Self> {
        Self::create_with_options(
            cwd,
            None,
            true,
            default_provider,
            default_model,
            default_thinking,
            parent_session,
        )
    }

    pub fn create_in_memory(
        cwd: &Path,
        default_provider: &str,
        default_model: &str,
        default_thinking: ThinkingLevel,
        parent_session: Option<String>,
    ) -> AppResult<Self> {
        Self::create_with_options(
            cwd,
            None,
            false,
            default_provider,
            default_model,
            default_thinking,
            parent_session,
        )
    }

    pub fn create_with_options(
        cwd: &Path,
        session_dir: Option<&Path>,
        persist: bool,
        default_provider: &str,
        default_model: &str,
        default_thinking: ThinkingLevel,
        parent_session: Option<String>,
    ) -> AppResult<Self> {
        let session_id = uuid::Uuid::new_v4().to_string();
        let file_path = if !persist {
            PathBuf::new()
        } else if let Some(dir) = session_dir {
            let ts = Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ");
            dir.join(format!("{ts}_{session_id}.jsonl"))
        } else {
            new_session_file_path(cwd, &session_id)
        };

        let header = SessionHeader {
            record_type: "session".to_string(),
            version: 3,
            id: session_id,
            timestamp: Utc::now().to_rfc3339(),
            cwd: cwd.to_string_lossy().to_string(),
            parent_session,
        };

        if persist {
            if let Some(parent) = file_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let mut file = OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&file_path)?;
            writeln!(file, "{}", serde_json::to_string(&header)?)?;
        }

        let mut mgr = Self {
            header,
            file_path,
            persist,
            entries: Vec::new(),
            index_by_id: HashMap::new(),
            active_leaf_id: None,
            load_warnings: Vec::new(),
        };

        if !default_provider.trim().is_empty() && !default_model.trim().is_empty() {
            mgr.append_payload(SessionPayload::ModelChange {
                provider: default_provider.to_string(),
                model_id: default_model.to_string(),
            })?;
        }
        mgr.append_payload(SessionPayload::ThinkingLevelChange {
            thinking_level: default_thinking,
        })?;

        Ok(mgr)
    }

    pub fn open(path: &Path) -> AppResult<Self> {
        if !path.exists() {
            return Err(AppError::NotFound(format!(
                "Session file not found: {}",
                path.display()
            )));
        }
        let content = std::fs::read_to_string(path)?;
        let mut lines = content.lines();
        let raw_first = lines
            .next()
            .ok_or_else(|| AppError::Session("Empty session file".to_string()))?;
        let first = raw_first.trim_start_matches('\u{FEFF}');
        let header: SessionHeader = serde_json::from_str(first)
            .map_err(|e| AppError::Session(format!("Invalid session header: {e}")))?;

        let mut entries = Vec::new();
        let mut index_by_id = HashMap::new();
        let mut active_leaf_id = None;
        let mut load_warnings = Vec::new();

        for (line_idx, raw_line) in lines.enumerate() {
            let line = raw_line.trim_start_matches('\u{FEFF}');
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<SessionLine>(line) {
                Ok(mut entry) => {
                    if matches!(entry.payload, SessionPayload::Unknown) {
                        entry.raw_payload = serde_json::from_str(line).ok();
                    }
                    let idx = entries.len();
                    index_by_id.insert(entry.id.clone(), idx);
                    active_leaf_id = Some(entry.id.clone());
                    entries.push(entry);
                }
                Err(err) => {
                    let warning = format!("Skipped malformed JSONL line {}: {err}", line_idx + 2);
                    tracing::warn!(session = %path.display(), "{warning}");
                    load_warnings.push(warning);
                }
            }
        }

        Ok(Self {
            header,
            file_path: path.to_path_buf(),
            persist: true,
            entries,
            index_by_id,
            active_leaf_id,
            load_warnings,
        })
    }

    pub fn append_payload(&mut self, payload: SessionPayload) -> AppResult<SessionLine> {
        let entry = SessionLine {
            id: short_id(),
            parent_id: self.active_leaf_id.clone(),
            timestamp: Utc::now().to_rfc3339(),
            payload,
            raw_payload: None,
        };
        self.write_entry_line(&entry)?;
        let idx = self.entries.len();
        self.index_by_id.insert(entry.id.clone(), idx);
        self.active_leaf_id = Some(entry.id.clone());
        self.entries.push(entry.clone());
        Ok(entry)
    }

    pub fn append_payload_under(
        &mut self,
        parent_id: Option<String>,
        payload: SessionPayload,
    ) -> AppResult<SessionLine> {
        let entry = SessionLine {
            id: short_id(),
            parent_id,
            timestamp: Utc::now().to_rfc3339(),
            payload,
            raw_payload: None,
        };
        self.write_entry_line(&entry)?;
        let idx = self.entries.len();
        self.index_by_id.insert(entry.id.clone(), idx);
        self.active_leaf_id = Some(entry.id.clone());
        self.entries.push(entry.clone());
        Ok(entry)
    }

    fn write_entry_line(&self, entry: &SessionLine) -> AppResult<()> {
        if !self.persist || self.file_path.as_os_str().is_empty() {
            return Ok(());
        }
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.file_path)?;
        writeln!(file, "{}", serde_json::to_string(entry)?)?;
        Ok(())
    }

    pub fn active_path_entries(&self) -> Vec<&SessionLine> {
        self.path_to_entry(self.active_leaf_id.as_deref())
    }

    pub fn path_to_entry(&self, target_id: Option<&str>) -> Vec<&SessionLine> {
        let mut path = Vec::new();
        let mut cur = target_id.map(|s| s.to_string());
        let mut visited = HashSet::new();

        while let Some(id) = cur {
            if !visited.insert(id.clone()) {
                break;
            }
            if let Some(&idx) = self.index_by_id.get(&id) {
                let entry = &self.entries[idx];
                path.push(entry);
                cur = entry.parent_id.clone();
            } else {
                break;
            }
        }
        path.reverse();
        path
    }

    pub fn build_labels_map(&self) -> HashMap<String, String> {
        let mut labels = HashMap::new();
        for e in &self.entries {
            if let SessionPayload::Label { target_id, label } = &e.payload {
                match label {
                    Some(l) if !l.trim().is_empty() => {
                        labels.insert(target_id.clone(), l.clone());
                    }
                    _ => {
                        labels.remove(target_id);
                    }
                }
            }
        }
        labels
    }

    pub fn session_name(&self) -> Option<String> {
        self.entries.iter().rev().find_map(|e| match &e.payload {
            SessionPayload::SessionInfo { name } => name.clone(),
            _ => None,
        })
    }

    pub fn build_context(&self, settings: &PiSettings) -> SessionContextBuild {
        let path = self.active_path_entries();
        let labels = self.build_labels_map();

        let mut active_provider = settings.default_provider.clone().unwrap_or_default();
        let mut active_model_id = settings.default_model.clone().unwrap_or_default();
        let mut thinking_level = settings.default_thinking_level.unwrap_or_default();
        let mut plan_mode = false;
        let mut goal_state: Option<GoalState> = None;

        let mut last_compaction_idx: Option<usize> = None;
        let mut compaction_count = 0usize;

        for (idx, entry) in path.iter().enumerate() {
            match &entry.payload {
                SessionPayload::ModelChange { provider, model_id } => {
                    active_provider = provider.clone();
                    active_model_id = model_id.clone();
                }
                SessionPayload::ThinkingLevelChange { thinking_level: tl } => {
                    thinking_level = *tl;
                }
                SessionPayload::PlanModeChange { plan_mode: pm } => {
                    plan_mode = *pm;
                }
                SessionPayload::GoalUpdate { goal } => {
                    goal_state = goal.clone();
                }
                SessionPayload::Message {
                    message:
                        AgentMessage::Assistant {
                            provider, model, ..
                        },
                } => {
                    active_provider = provider.clone();
                    active_model_id = model.clone();
                }
                SessionPayload::Compaction { .. } => {
                    last_compaction_idx = Some(idx);
                    compaction_count += 1;
                }
                _ => {}
            }
        }

        // Display entries: full linear path for UI visibility
        let mut display_entries = Vec::new();
        for entry in &path {
            let label = labels.get(&entry.id).cloned();
            match &entry.payload {
                SessionPayload::Message { message } => {
                    display_entries.push(DisplayEntry::Message {
                        id: entry.id.clone(),
                        timestamp: entry.timestamp.clone(),
                        label,
                        message: message.clone(),
                    });
                }
                SessionPayload::Compaction {
                    summary,
                    first_kept_entry_id,
                    tokens_before,
                    details,
                } => {
                    let d = details.clone().unwrap_or_default();
                    display_entries.push(DisplayEntry::Compaction {
                        id: entry.id.clone(),
                        timestamp: entry.timestamp.clone(),
                        summary: summary.clone(),
                        tokens_before: *tokens_before,
                        first_kept_entry_id: first_kept_entry_id.clone(),
                        read_files: d.read_files,
                        modified_files: d.modified_files,
                    });
                }
                SessionPayload::BranchSummary {
                    from_id, summary, ..
                } => {
                    display_entries.push(DisplayEntry::BranchSummary {
                        id: entry.id.clone(),
                        timestamp: entry.timestamp.clone(),
                        from_id: from_id.clone(),
                        summary: summary.clone(),
                    });
                }
                SessionPayload::BashExecution {
                    command,
                    output,
                    exit_code,
                    cancelled,
                    truncated,
                    full_output_path,
                    exclude_from_context,
                } => {
                    display_entries.push(DisplayEntry::BashExecution {
                        id: entry.id.clone(),
                        timestamp: entry.timestamp.clone(),
                        command: command.clone(),
                        output: output.clone(),
                        exit_code: *exit_code,
                        cancelled: *cancelled,
                        truncated: *truncated,
                        full_output_path: full_output_path.clone(),
                        exclude_from_context: *exclude_from_context,
                    });
                }
                _ => {}
            }
        }

        // LLM messages: apply compaction boundary if present
        let mut llm_messages = Vec::new();
        let mut post_compaction_msg_start = 0usize;
        if let Some(c_idx) = last_compaction_idx {
            if let SessionPayload::Compaction {
                summary,
                first_kept_entry_id,
                details,
                ..
            } = &path[c_idx].payload
            {
                llm_messages.push(compaction_to_user_message(summary, details.as_ref()));
                let kept_start = path
                    .iter()
                    .position(|e| e.id == *first_kept_entry_id)
                    .unwrap_or(c_idx + 1);
                for entry in path.iter().take(c_idx).skip(kept_start) {
                    push_entry_to_llm(&mut llm_messages, entry);
                }
                post_compaction_msg_start = llm_messages.len();
                for entry in path.iter().skip(c_idx + 1) {
                    push_entry_to_llm(&mut llm_messages, entry);
                }
            }
        } else {
            for entry in &path {
                push_entry_to_llm(&mut llm_messages, entry);
            }
        }

        let llm_messages = repair_unpaired_tool_calls(llm_messages);
        let estimated_tokens =
            estimate_messages_tokens_from(&llm_messages, post_compaction_msg_start);

        SessionContextBuild {
            llm_messages,
            display_entries,
            active_provider,
            active_model_id,
            thinking_level,
            plan_mode,
            goal_state,
            compaction_count,
            estimated_tokens,
        }
    }

    pub fn to_loaded_state(
        &self,
        settings: &PiSettings,
        context_window: u32,
    ) -> SessionLoadedState {
        let built = self.build_context(settings);
        let sys_prompt = crate::agent::system_prompt::build_system_prompt(
            Path::new(&self.header.cwd),
            settings.shell_path.as_deref(),
        );
        let tool_defs =
            crate::tools::tool_definitions_for_selection(settings.default_tools.as_deref(), true);
        let tools_json_bytes = serde_json::to_string(&tool_defs)
            .map(|s| s.len())
            .unwrap_or(2800);
        let system_prompt_tokens = (sys_prompt.len() / 4) as u32;
        let tools_tokens = (tools_json_bytes / 4) as u32;
        let system_tokens = system_prompt_tokens.saturating_add(tools_tokens);

        let mut uncached_input_tokens = 0u64;
        let mut cache_read_tokens = 0u64;
        let mut cache_write_tokens = 0u64;
        let mut output_tokens = 0u64;
        let mut has_usage = false;
        for entry in &built.display_entries {
            if let DisplayEntry::Message {
                message: AgentMessage::Assistant { usage: Some(u), .. },
                ..
            } = entry
            {
                has_usage = true;
                uncached_input_tokens += u.input;
                cache_read_tokens += u.cache_read;
                cache_write_tokens += u.cache_write;
                output_tokens += u.output;
            }
        }

        let estimated_tokens = if has_usage {
            built.estimated_tokens
        } else {
            built.estimated_tokens.saturating_add(system_tokens)
        };
        let messages_tokens = if has_usage {
            estimated_tokens.saturating_sub(system_tokens)
        } else {
            built.estimated_tokens
        };
        let ratio = if context_window > 0 {
            (estimated_tokens as f64) / (context_window as f64)
        } else {
            0.0
        };
        SessionLoadedState {
            session_id: self.header.id.clone(),
            session_path: self.file_path.to_string_lossy().to_string(),
            cwd: self.header.cwd.clone(),
            name: self.session_name(),
            active_leaf_id: self.active_leaf_id.clone(),
            active_provider: built.active_provider,
            active_model_id: built.active_model_id,
            thinking_level: built.thinking_level,
            plan_mode: built.plan_mode,
            goal_state: built.goal_state,
            linear_entries: built.display_entries,
            total_entries: self.entries.len(),
            load_warnings: self.load_warnings.clone(),
            context_stats: ContextStats {
                estimated_tokens,
                context_window,
                usage_ratio: ratio,
                compaction_count: built.compaction_count,
                system_tokens,
                system_prompt_tokens,
                tools_tokens,
                messages_tokens,
                uncached_input_tokens,
                cache_read_tokens,
                cache_write_tokens,
                output_tokens,
            },
        }
    }

    pub fn get_tree_nodes(&self) -> Vec<SessionTreeNode> {
        let active_ids: HashSet<String> = self
            .active_path_entries()
            .into_iter()
            .map(|e| e.id.clone())
            .collect();
        let labels = self.build_labels_map();

        self.entries
            .iter()
            .filter_map(|e| {
                let (entry_type, preview) = match &e.payload {
                    SessionPayload::Message { message } => match message {
                        AgentMessage::User { content, .. } => {
                            let txt = content
                                .iter()
                                .filter_map(|p| match p {
                                    UserContentPart::Text { text } => Some(text.as_str()),
                                    _ => None,
                                })
                                .collect::<Vec<_>>()
                                .join(" ");
                            ("user", truncate_preview(&txt, 90))
                        }
                        AgentMessage::Assistant { content, .. } => {
                            let txt = content
                                .iter()
                                .filter_map(|p| match p {
                                    AssistantContentPart::Text { text } => Some(text.as_str()),
                                    AssistantContentPart::ToolCall { name, .. } => {
                                        Some(name.as_str())
                                    }
                                    _ => None,
                                })
                                .collect::<Vec<_>>()
                                .join(" ");
                            ("assistant", truncate_preview(&txt, 90))
                        }
                        AgentMessage::ToolResult { tool_name, .. } => {
                            ("toolResult", format!("Tool result: {tool_name}"))
                        }
                    },
                    SessionPayload::Compaction { summary, .. } => {
                        ("compaction", truncate_preview(summary, 90))
                    }
                    SessionPayload::BranchSummary { summary, .. } => {
                        ("branch_summary", truncate_preview(summary, 90))
                    }
                    SessionPayload::ModelChange { provider, model_id } => {
                        ("model_change", format!("{provider}/{model_id}"))
                    }
                    SessionPayload::ThinkingLevelChange { thinking_level } => (
                        "thinking_change",
                        format!("Thinking: {}", thinking_level.as_str()),
                    ),
                    SessionPayload::PlanModeChange { plan_mode } => (
                        "plan_mode",
                        if *plan_mode {
                            "Plan mode: ON".to_string()
                        } else {
                            "Plan mode: OFF".to_string()
                        },
                    ),
                    SessionPayload::GoalUpdate { goal } => match goal {
                        Some(g) => (
                            "goal",
                            truncate_preview(
                                &format!(
                                    "Goal [{} · {}/{}]: {}",
                                    g.phase.as_str(),
                                    g.rounds_used,
                                    g.max_goal_rounds,
                                    g.objective
                                ),
                                90,
                            ),
                        ),
                        None => ("goal", "Goal cleared".to_string()),
                    },
                    SessionPayload::BashExecution {
                        command,
                        exclude_from_context,
                        ..
                    } => {
                        let prefix = if *exclude_from_context { "!!" } else { "!" };
                        ("bash", truncate_preview(&format!("{prefix} {command}"), 90))
                    }
                    _ => return None,
                };

                Some(SessionTreeNode {
                    id: e.id.clone(),
                    parent_id: e.parent_id.clone(),
                    entry_type: entry_type.to_string(),
                    timestamp: e.timestamp.clone(),
                    preview_text: preview,
                    label: labels.get(&e.id).cloned(),
                    is_on_active_path: active_ids.contains(&e.id),
                })
            })
            .collect()
    }

    pub fn fork_from(&self, entry_id: &str) -> AppResult<SessionManager> {
        if !self.index_by_id.contains_key(entry_id) {
            return Err(AppError::NotFound(format!("Entry not found: {entry_id}")));
        }
        let path_entries: Vec<SessionLine> = self
            .path_to_entry(Some(entry_id))
            .into_iter()
            .cloned()
            .collect();

        let new_id = uuid::Uuid::new_v4().to_string();
        let cwd = PathBuf::from(&self.header.cwd);
        let header = SessionHeader {
            record_type: "session".to_string(),
            version: 3,
            id: new_id,
            timestamp: Utc::now().to_rfc3339(),
            cwd: self.header.cwd.clone(),
            parent_session: Some(self.file_path.to_string_lossy().to_string()),
        };

        if !self.persist {
            let mut index_by_id = HashMap::new();
            let mut active_leaf_id = None;
            for (idx, e) in path_entries.iter().enumerate() {
                index_by_id.insert(e.id.clone(), idx);
                active_leaf_id = Some(e.id.clone());
            }
            return Ok(Self {
                header,
                file_path: PathBuf::new(),
                persist: false,
                entries: path_entries,
                index_by_id,
                active_leaf_id,
                load_warnings: Vec::new(),
            });
        }

        let new_path = new_session_file_path(&cwd, &header.id);
        if let Some(parent) = new_path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&new_path)?;
        writeln!(file, "{}", serde_json::to_string(&header)?)?;
        for e in &path_entries {
            if let Some(raw) = &e.raw_payload {
                writeln!(file, "{}", serde_json::to_string(raw)?)?;
            } else {
                writeln!(file, "{}", serde_json::to_string(e)?)?;
            }
        }

        Self::open(&new_path)
    }
}

pub fn bash_execution_to_user_message(
    command: &str,
    output: &str,
    exit_code: Option<i32>,
    cancelled: bool,
) -> AgentMessage {
    let status = if cancelled {
        "cancelled".to_string()
    } else if let Some(code) = exit_code {
        format!("exit code {code}")
    } else {
        "completed".to_string()
    };
    let text = format!(
        "User executed shell command (`{status}`):\n```bash\n{command}\n```\nOutput:\n```\n{output}\n```"
    );
    AgentMessage::User {
        content: vec![UserContentPart::Text { text }],
        timestamp: Utc::now().timestamp_millis(),
    }
}

fn repair_unpaired_tool_calls(messages: Vec<AgentMessage>) -> Vec<AgentMessage> {
    let mut out = Vec::with_capacity(messages.len());
    let mut i = 0usize;
    while i < messages.len() {
        let msg = messages[i].clone();
        let expected_calls: Vec<(String, String, i64)> = match &msg {
            AgentMessage::Assistant {
                content, timestamp, ..
            } => content
                .iter()
                .filter_map(|p| match p {
                    crate::llm::AssistantContentPart::ToolCall { id, name, .. } => {
                        Some((id.clone(), name.clone(), *timestamp))
                    }
                    _ => None,
                })
                .collect(),
            _ => Vec::new(),
        };
        out.push(msg);
        i += 1;
        if expected_calls.is_empty() {
            continue;
        }
        let mut seen_ids: HashSet<String> = HashSet::new();
        while i < messages.len() {
            if let AgentMessage::ToolResult { tool_call_id, .. } = &messages[i] {
                seen_ids.insert(tool_call_id.clone());
                out.push(messages[i].clone());
                i += 1;
            } else {
                break;
            }
        }
        for (tc_id, tc_name, ts) in expected_calls {
            if !seen_ids.contains(&tc_id) {
                out.push(AgentMessage::ToolResult {
                    tool_call_id: tc_id,
                    tool_name: tc_name,
                    content: vec![crate::llm::ToolResultContentPart::Text {
                        text: "Tool execution was interrupted or did not complete.".to_string(),
                    }],
                    is_error: true,
                    details: None,
                    timestamp: ts,
                });
            }
        }
    }
    out
}

fn push_entry_to_llm(out: &mut Vec<AgentMessage>, entry: &SessionLine) {
    match &entry.payload {
        SessionPayload::Message { message } => out.push(message.clone()),
        SessionPayload::BranchSummary {
            summary, details, ..
        } => {
            out.push(compaction_to_user_message(summary, details.as_ref()));
        }
        SessionPayload::BashExecution {
            command,
            output,
            exit_code,
            cancelled,
            exclude_from_context,
            ..
        } if !*exclude_from_context => {
            out.push(bash_execution_to_user_message(
                command, output, *exit_code, *cancelled,
            ));
        }
        _ => {}
    }
}

fn compaction_to_user_message(summary: &str, details: Option<&CompactionDetails>) -> AgentMessage {
    let mut text = format!(
        "The conversation history before this point was compacted into the following summary:\n\n<summary>\n{summary}\n</summary>"
    );
    if let Some(d) = details {
        if !d.read_files.is_empty() {
            text.push_str(&format!(
                "\n\n<read-files>\n{}\n</read-files>",
                d.read_files.join("\n")
            ));
        }
        if !d.modified_files.is_empty() {
            text.push_str(&format!(
                "\n\n<modified-files>\n{}\n</modified-files>",
                d.modified_files.join("\n")
            ));
        }
    }
    AgentMessage::User {
        content: vec![UserContentPart::Text { text }],
        timestamp: Utc::now().timestamp_millis(),
    }
}

fn usage_has_tokens(u: &crate::llm::TokenUsage) -> bool {
    u.input > 0 || u.cache_read > 0 || u.cache_write > 0 || u.output > 0
}

/// Estimates active context tokens, including system prompt and tool schemas before the
/// first provider `usage` response arrives.
pub fn estimate_context_tokens(
    messages: &[AgentMessage],
    system_prompt_bytes: usize,
    tools_bytes: usize,
) -> u32 {
    let base = estimate_messages_tokens(messages);
    let has_usage = messages.iter().any(|m| {
        matches!(
            m,
            AgentMessage::Assistant {
                usage: Some(ref u),
                ..
            } if usage_has_tokens(u)
        )
    });
    if has_usage {
        base
    } else {
        base.saturating_add(((system_prompt_bytes + tools_bytes) / 4) as u32)
    }
}

pub fn estimate_messages_tokens(messages: &[AgentMessage]) -> u32 {
    estimate_messages_tokens_from(messages, 0)
}

pub fn estimate_messages_tokens_from(messages: &[AgentMessage], min_usage_idx: usize) -> u32 {
    let start = min_usage_idx.min(messages.len());
    // Use last non-empty assistant usage (at or after compaction boundary) + trailing chars/4 when available
    let last_usage_rel = messages[start..].iter().rposition(|m| {
        matches!(
            m,
            AgentMessage::Assistant {
                usage: Some(ref u),
                ..
            } if usage_has_tokens(u)
        )
    });

    if let Some(rel) = last_usage_rel {
        let idx = start + rel;
        if let AgentMessage::Assistant {
            usage: Some(ref u), ..
        } = messages[idx]
        {
            let base = (u.input + u.cache_read + u.cache_write + u.output) as u32;
            let trailing_chars: usize = messages[idx + 1..].iter().map(estimate_msg_chars).sum();
            return base + (trailing_chars / 4) as u32;
        }
    }

    let total_chars: usize = messages.iter().map(estimate_msg_chars).sum();
    (total_chars / 4) as u32
}

pub fn estimate_msg_chars(msg: &AgentMessage) -> usize {
    match msg {
        AgentMessage::User { content, .. } => content
            .iter()
            .map(|p| match p {
                UserContentPart::Text { text } => text.len(),
                UserContentPart::Image { .. } => 4000,
            })
            .sum(),
        AgentMessage::Assistant { content, .. } => content
            .iter()
            .map(|p| match p {
                AssistantContentPart::Text { text } => text.len(),
                AssistantContentPart::Thinking { thinking, .. } => thinking.len(),
                AssistantContentPart::ToolCall {
                    name, arguments, ..
                } => name.len() + arguments.to_string().len(),
            })
            .sum(),
        AgentMessage::ToolResult { content, .. } => content
            .iter()
            .map(|p| match p {
                crate::llm::ToolResultContentPart::Text { text } => text.len(),
                crate::llm::ToolResultContentPart::Image { .. } => 4000,
            })
            .sum(),
    }
}

fn truncate_preview(s: &str, max_chars: usize) -> String {
    let single_line = s.replace(['\r', '\n'], " ");
    let trimmed = single_line.trim();
    if trimmed.chars().count() <= max_chars {
        trimmed.to_string()
    } else {
        let mut out: String = trimmed.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}

fn short_id() -> String {
    uuid::Uuid::new_v4().to_string()[..8].to_string()
}
