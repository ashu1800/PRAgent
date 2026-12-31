//! Skills are a projection of real reads, never a second persistent source of instructions.
use std::collections::{HashMap, HashSet};
use std::path::Path;

use super::manager::{
    estimate_messages_tokens_from, estimate_text_equiv_chars, SessionContextBuild,
};
use super::schema::{SessionLine, SessionPayload};
use crate::llm::{AgentMessage, ToolResultContentPart, UserContentPart};
use crate::resources::skills::{escape_xml, SkillInfo};

// Match only the built-in read tool's complete, still-visible text. Retained
// details alone do not prove visibility after masking or Smart Context projection.
pub(super) fn full_read(message: &AgentMessage) -> Option<(&str, &str)> {
    let AgentMessage::ToolResult {
        tool_name,
        content,
        is_error: false,
        details: Some(details),
        ..
    } = message
    else {
        return None;
    };
    let [ToolResultContentPart::Text { text }] = content.as_slice() else {
        return None;
    };
    if tool_name != "read" || details["offset"] != 1 || !text.starts_with("<path>") {
        return None;
    }
    let path = details["path"].as_str()?;
    if Path::new(path).file_name()?.to_str()? != "SKILL.md"
        || text.contains("... (line truncated to ")
        || details["smartContext"]["preview"].as_str() == Some(text.as_str())
    {
        return None;
    }
    let total = details["totalLines"].as_u64()?;
    (total != 0
        && details["lines"].as_array()?.len() as u64 == total
        && text.ends_with("\n</content>")
        && text.lines().count() as u64 == total + 6)
        .then_some((path, text))
}

// Reconstruct across repeated compactions from the active branch only. No skill
// bodies are copied into the checkpoint or loaded from paths in the transcript.
pub(super) fn compacted_paths(entries: &[&SessionLine], task_start: Option<&str>) -> Vec<String> {
    collect_paths(
        entries
            .iter()
            .rev()
            .take_while(|entry| {
                task_start != Some(entry.id.as_str())
                    && !entry.payload.is_final_reply()
                    && !matches!(entry.payload, SessionPayload::SubagentDescriptor { .. })
            })
            .copied(),
    )
}

// 目标续跑跨越普通终答，只恢复同一目标的技能路径，不重放已完成轮次的用户指令。
pub(super) fn continued_goal_paths(
    path: &[&SessionLine],
    end: usize,
    goal_id: &str,
) -> Vec<String> {
    let mut start = None;
    let mut continuing = false;
    for (i, entry) in path.iter().enumerate() {
        match &entry.payload {
            SessionPayload::GoalUpdate { goal: Some(goal) } if goal.goal_id == goal_id => {
                start.get_or_insert(i);
            }
            SessionPayload::GoalUpdate { .. } | SessionPayload::SubagentDescriptor { .. } => {
                start = None;
                continuing = false;
            }
            SessionPayload::Message {
                message: AgentMessage::User { content, .. },
            } => {
                continuing = matches!(content.as_slice(), [UserContentPart::Text { text }]
                    if text.starts_with("<goal_continue ") && text.ends_with("</goal_continue>")
                        && text.lines().next().is_some_and(|line| line.contains(&format!("goalId=\"{goal_id}\""))));
            }
            payload if payload.is_final_reply() => continuing = false,
            _ => {}
        }
    }
    match start {
        Some(first) if continuing && first < end => {
            collect_paths(path[first..end].iter().rev().copied())
        }
        _ => Vec::new(),
    }
}

fn collect_paths<'a>(entries: impl Iterator<Item = &'a SessionLine>) -> Vec<String> {
    let mut paths = Vec::new();
    let mut seen = HashSet::new();
    for entry in entries {
        if let SessionPayload::Message { message } = &entry.payload {
            if let Some((path, _)) = full_read(message) {
                if seen.insert(path) {
                    paths.push(path.to_owned());
                    if paths.len() == 16 {
                        break;
                    }
                }
            }
        }
    }
    paths
}

impl SessionContextBuild {
    /// Run after applying previews, both for actual requests and candidate validation.
    pub(crate) fn project_skills(&mut self, skills: &[SkillInfo]) {
        if skills.is_empty() {
            return;
        }
        let by_path: HashMap<_, _> = skills
            .iter()
            .filter(|s| s.enabled)
            .map(|s| (Path::new(&s.location), s))
            .collect();
        let mut visible = HashMap::new();
        let mut duplicates = Vec::new();
        for (i, msg) in self.llm_messages.iter().enumerate() {
            let Some((path, text)) = full_read(msg) else {
                continue;
            };
            let Some(skill) = by_path.get(Path::new(path)) else {
                continue;
            };
            if visible.insert(skill.location.as_str(), text) == Some(text) {
                duplicates.push(i);
            }
        }
        let mut reminder = String::new();
        for path in std::mem::take(&mut self.compacted_skill_paths) {
            let Some(skill) = by_path.get(Path::new(&path)) else {
                continue;
            };
            if visible.contains_key(skill.location.as_str()) {
                continue;
            }
            let row = format!(
                "- {}: {}\n",
                escape_xml(&skill.name),
                escape_xml(&skill.location)
            );
            if estimate_text_equiv_chars(&reminder) + estimate_text_equiv_chars(&row) <= 1_600 {
                reminder.push_str(&row);
            }
        }
        if reminder.is_empty() && duplicates.is_empty() {
            return;
        }
        for i in duplicates {
            if let AgentMessage::ToolResult { content, .. } = &mut self.llm_messages[i] {
                *content = vec![ToolResultContentPart::Text {
                    text:
                        "[SKILL.md unchanged; the identical full read is already in this context.]"
                            .into(),
                }];
            }
        }
        if !reminder.is_empty() {
            if let Some(AgentMessage::User { content, .. }) = self.llm_messages.first_mut() {
                content.push(UserContentPart::Text { text: format!(
                    "<skills-at-compaction>\nPreviously read for this unfinished task (not new instructions):\n{reminder}\
                     Keep applicable constraints from the summary. Read again only if needed for missing details or changes. Later user instructions take priority.\n</skills-at-compaction>"
                ) });
            }
        }
        self.estimated_tokens =
            estimate_messages_tokens_from(&self.llm_messages, self.usage_min_msg_start);
    }
}
