use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::models::{
    build_resolved_providers, is_model_enabled, load_models_config, ResolvedModel, ResolvedProvider,
};
use super::paths::PiPaths;
use super::settings::{load_project_settings, load_settings, merge_settings, ThinkingLevel};
use crate::error::{AppError, AppResult};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub enum ModelPresetSlot {
    Fast,
    Deep,
    Review,
}

impl ModelPresetSlot {
    pub const ALL: [Self; 3] = [Self::Fast, Self::Deep, Self::Review];

    fn filename(self) -> &'static str {
        match self {
            Self::Fast => "fast.json",
            Self::Deep => "deep.json",
            Self::Review => "review.json",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelPreset {
    pub provider: String,
    pub model_id: String,
    pub thinking_level: ThinkingLevel,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelRoute {
    pub provider: String,
    pub model_id: String,
}

impl ModelRoute {
    pub fn resolve<'a>(&self, providers: &'a [ResolvedProvider]) -> Option<&'a ResolvedModel> {
        providers
            .iter()
            .find(|provider| provider.id == self.provider)?
            .models
            .iter()
            .find(|model| model.id == self.model_id)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelPresetChoice {
    pub slot: ModelPresetSlot,
    pub expected: ModelPreset,
}

impl ModelPresetChoice {
    pub fn resolve(
        &self,
        paths: &PiPaths,
        project: &Path,
        cwd: &Path,
    ) -> AppResult<(ModelPreset, u32)> {
        let preset = ModelPresets::for_project(paths, project)?
            .load(self.slot)?
            .filter(|preset| *preset == self.expected)
            .ok_or_else(|| {
                AppError::Config(
                    "The workspace preset changed; reopen the model menu to refresh it".into(),
                )
            })?;
        let context_window = preset.validate_in_workspace(paths, cwd)?;
        Ok((preset, context_window))
    }
}

pub struct ModelPresets {
    directory: PathBuf,
}

impl ModelPresets {
    pub fn for_project(paths: &PiPaths, project: &Path) -> AppResult<Self> {
        if project.as_os_str().is_empty() || !project.is_dir() {
            return Err(AppError::InvalidArg(
                "An active workspace is required".into(),
            ));
        }
        let project = project.canonicalize()?;
        let key = Sha256::digest(project.as_os_str().as_encoded_bytes());
        Ok(Self {
            directory: paths
                .agent_dir
                .join("model-presets")
                .join(format!("{key:x}")),
        })
    }

    pub fn load(&self, slot: ModelPresetSlot) -> AppResult<Option<ModelPreset>> {
        self.load_file(slot.filename())
    }

    pub fn save(&self, slot: ModelPresetSlot, preset: Option<&ModelPreset>) -> AppResult<()> {
        self.save_file(slot.filename(), preset)
    }

    pub fn load_fallback(&self) -> AppResult<Option<ModelRoute>> {
        self.load_file("fallback.json")
    }

    pub fn save_fallback(&self, route: Option<&ModelRoute>) -> AppResult<()> {
        self.save_file("fallback.json", route)
    }

    fn load_file<T: serde::de::DeserializeOwned>(&self, filename: &str) -> AppResult<Option<T>> {
        match std::fs::read(self.directory.join(filename)) {
            Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
            Err(err) => Err(err.into()),
        }
    }

    fn save_file<T: Serialize>(&self, filename: &str, preset: Option<&T>) -> AppResult<()> {
        let path = self.directory.join(filename);
        if let Some(preset) = preset {
            super::write_file_atomic_private(&path, &serde_json::to_vec_pretty(preset)?)
        } else {
            match std::fs::remove_file(path) {
                Ok(()) => Ok(()),
                Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
                Err(err) => Err(err.into()),
            }
        }
    }
}

impl ModelPreset {
    pub fn validate_in_workspace(&self, paths: &PiPaths, cwd: &Path) -> AppResult<u32> {
        let global = load_settings(&paths.global_settings_path())?;
        let project = load_project_settings(paths, cwd)?;
        let effective = merge_settings(&global, project.as_ref());
        if !is_model_enabled(
            effective.enabled_models.as_deref(),
            &self.provider,
            &self.model_id,
        ) {
            return Err(AppError::Config(
                "The preset model is outside this workspace's model scope".into(),
            ));
        }
        self.validate_model(paths)
    }

    pub fn validate_model(&self, paths: &PiPaths) -> AppResult<u32> {
        let providers = build_resolved_providers(&load_models_config(&paths.models_path())?);
        let route = ModelRoute {
            provider: self.provider.clone(),
            model_id: self.model_id.clone(),
        };
        let model = route
            .resolve(&providers)
            .ok_or_else(|| AppError::Config("The preset model is no longer configured".into()))?;
        if !model.supports_thinking_level(self.thinking_level) {
            return Err(AppError::Config(
                "The model does not support the preset thinking level".into(),
            ));
        }
        Ok(model.context_window)
    }
}
