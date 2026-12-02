pub mod agents_md;
pub mod prompts;
pub mod rules;
pub mod skills;

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::config::{paths::PiPaths, project_trust::ProjectTrust};
use prompts::PromptTemplateInfo;
use skills::SkillInfo;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourcesBundle {
    pub skills: Vec<SkillInfo>,
    pub prompt_templates: Vec<PromptTemplateInfo>,
    pub agents_md_files: Vec<String>,
}

pub fn load_resources(cwd: &Path) -> ResourcesBundle {
    load_resources_with_paths(&PiPaths::resolve(), cwd)
}

pub fn load_resources_with_paths(paths: &PiPaths, cwd: &Path) -> ResourcesBundle {
    let trust = ProjectTrust::inspect(paths, cwd).ok();
    let agents = agents_md::discover_agents_md_for_trust(paths, cwd, trust.as_ref());
    let skills = skills::discover_skills_for_trust(paths, cwd, trust.as_ref());
    let prompt_templates = prompts::discover_prompt_templates_for_trust(paths, cwd, trust.as_ref());

    ResourcesBundle {
        skills,
        prompt_templates,
        agents_md_files: agents.files.into_iter().map(|a| a.path).collect(),
    }
}

pub(crate) fn expand_resource_prompt(paths: &PiPaths, cwd: &Path, raw: &str) -> Option<String> {
    let command_line = raw.trim().strip_prefix('/')?;
    let (command, args) = command_line
        .split_once(char::is_whitespace)
        .unwrap_or((command_line, ""));
    let trust = ProjectTrust::inspect(paths, cwd).ok();
    if let Some(name) = command.strip_prefix("skill:") {
        let skill = skills::discover_skills_for_trust(paths, cwd, trust.as_ref())
            .into_iter()
            .find(|item| item.name == name)?;
        let task = if args.trim().is_empty() {
            "follow the skill instructions."
        } else {
            args.trim()
        };
        Some(format!("Use the skill \"{}\" located at \"{}\". Read it first with the read tool, then complete: {task}", skill.name, skill.location))
    } else {
        let template = prompts::discover_prompt_templates_for_trust(paths, cwd, trust.as_ref())
            .into_iter()
            .find(|item| item.name == command)?;
        Some(prompts::expand_prompt_template(&template.content, args))
    }
}
