pub mod agents_md;
pub mod prompts;
pub mod skills;

use std::path::Path;

use serde::{Deserialize, Serialize};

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
    let agents = agents_md::discover_agents_md(cwd);
    let skills = skills::discover_skills(cwd);
    let prompt_templates = prompts::discover_prompt_templates(cwd);

    ResourcesBundle {
        skills,
        prompt_templates,
        agents_md_files: agents.into_iter().map(|a| a.path).collect(),
    }
}
