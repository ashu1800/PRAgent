pub mod agents_md;
pub mod prompts;
pub mod rules;
pub mod skills;

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::config::{paths::PiPaths, project_trust::ProjectTrust};
use crate::error::{AppError, AppResult};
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

pub(crate) fn resolve_resource_prompt(
    paths: &PiPaths,
    cwd: &Path,
    raw: String,
) -> AppResult<String> {
    if let Some(expanded) = expand_resource_prompt(paths, cwd, &raw) {
        Ok(expanded)
    } else if raw.trim_start().starts_with("/plugin:") {
        Err(AppError::InvalidArg(
            "Plugin prompt unavailable. Check the plugin is enabled and the name is correct. Executable plugin commands are available in the desktop app."
                .into(),
        ))
    } else {
        Ok(raw)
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
        let templates = if command.starts_with("plugin:") {
            crate::plugins::enabled_prompt_templates(&paths.plugins_dir())
        } else {
            prompts::discover_file_prompt_templates_for_trust(paths, cwd, trust.as_ref())
        };
        let template = templates.into_iter().find(|item| item.name == command)?;
        Some(prompts::expand_prompt_template(&template.content, args))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_enabled_plugin_templates_with_arguments() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let source = root.join("source");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(
            source.join("plugin.json"),
            r#"{"apiVersion":1,"id":"fixture","name":"Fixture","version":"1","prompts":[{"id":"summary","title":"Summary","text":"Summarize $ARGUMENTS"}]}"#,
        )
        .unwrap();
        std::fs::write(source.join("bundle.mjs"), "export {};").unwrap();
        let paths = PiPaths::resolve_with_dir(Some(&root));
        let manager = crate::plugins::PluginManager::new(paths.plugins_dir());
        let source = source.to_str().unwrap();
        let inspected = manager.inspect(source).unwrap();
        manager
            .install(source, inspected.digest.as_deref().unwrap())
            .unwrap();
        let raw = "/plugin:fixture:prompt:summary the changelog";
        assert!(resolve_resource_prompt(&paths, &root, raw.into()).is_err());
        manager.set_enabled("fixture", true).unwrap();
        assert_eq!(
            resolve_resource_prompt(&paths, &root, raw.into()).unwrap(),
            "Summarize the changelog"
        );
        manager.set_enabled("fixture", false).unwrap();
        assert!(resolve_resource_prompt(&paths, &root, raw.into()).is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn unavailable_plugin_commands_do_not_fall_back_to_agent_input() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let paths = PiPaths::resolve_with_dir(Some(&root));
        assert!(resolve_resource_prompt(&paths, &root, "/plugin:test:missing".into()).is_err());
        assert!(
            resolve_resource_prompt(&paths, &root, "/plugin:test:prompt:missing".into()).is_err()
        );
        assert_eq!(
            resolve_resource_prompt(&paths, &root, "Explain /plugin:test:missing".into()).unwrap(),
            "Explain /plugin:test:missing"
        );
    }
}
