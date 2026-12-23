//! 桌面任务只在接管时选一次路由。候选验证只读缓存，不发请求或授予观察权限。
use crate::config::models::{
    computer_use_candidate, find_resolved_model, is_model_enabled, ComputerUseFallback,
    ResolvedModel, ResolvedProvider,
};
use crate::config::settings::PiSettings;
use crate::error::{AppError, AppResult};
use crate::llm::desktop_probe::{DesktopProbe, ProbeStatus, ProbeTarget};

/// 仅用于宿主审批卡，不能从工具参数构造。端点只显示协议、主机和端口。
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerAuthorization {
    pub provider: String,
    pub model_id: String,
    pub endpoint: String,
    pub scope: String,
}

#[cfg(windows)]
enum ContinuousAccess {
    Off,
    Ask,
    Approved(String),
}

pub(in crate::agent) struct DesktopRoute {
    pub task_id: String,
    pub model: ResolvedModel,
    pub reason: ComputerUseFallback,
    listed: bool,
    connection: String,
    // 随任务销毁。换窗须重新确认；拒绝后不循环弹卡或重发上一张图。
    approved_window: Option<String>,
    screenshots_denied: bool,
    #[cfg(windows)]
    continuous: ContinuousAccess,
}

impl DesktopRoute {
    pub(in crate::agent) fn select(
        task_id: &str,
        standard: ResolvedModel,
        providers: &[ResolvedProvider],
        settings: &PiSettings,
        probe: &DesktopProbe,
        key: Option<String>,
    ) -> Self {
        let selected = if !settings.allows_computer_sampling() {
            Err(ComputerUseFallback::StandardOnly)
        } else {
            computer_use_candidate(providers, settings, &standard).and_then(|candidate| {
                let target = ProbeTarget::configured(candidate, key.clone())
                    .map_err(|_| ComputerUseFallback::Unavailable)?;
                select_verified_candidate(candidate, probe.cached_status(&target))
            })
        };
        // 验证只允许为具体窗口询问；同意截图也不能自动打开本地采样。
        #[cfg(windows)]
        let continuous = if selected.is_ok() {
            ContinuousAccess::Ask
        } else {
            ContinuousAccess::Off
        };
        let (model, reason) = match selected {
            Ok(candidate) => (candidate, ComputerUseFallback::NotEnabled),
            Err(reason) => (standard, reason),
        };
        let connection = crate::config::fingerprints::route(&model, key.as_deref());
        let listed = listed(providers, &model);
        Self {
            task_id: task_id.into(),
            model,
            reason,
            listed,
            connection,
            approved_window: None,
            screenshots_denied: false,
            #[cfg(windows)]
            continuous,
        }
    }

    #[cfg(windows)]
    pub(in crate::agent) fn needs_continuous_authorization(&self, window: &str) -> bool {
        self.may_send(window) && matches!(self.continuous, ContinuousAccess::Ask)
    }

    #[cfg(windows)]
    pub(in crate::agent) fn continuous_decision(&mut self, window: &str, approved: bool) {
        self.continuous = if approved && self.needs_continuous_authorization(window) {
            ContinuousAccess::Approved(window.to_owned())
        } else {
            ContinuousAccess::Off
        };
    }

    #[cfg(windows)]
    pub(in crate::agent) fn may_sample(&self, window: &str) -> bool {
        self.may_send(window)
            && matches!(&self.continuous, ContinuousAccess::Approved(token) if token == window)
    }

    pub(in crate::agent) fn can_observe(&self) -> bool {
        !self.screenshots_denied
            && self.model.supports_image
            && self.model.desktop_profile.allows("computer_observe")
    }

    pub(in crate::agent) fn may_send(&self, window: &str) -> bool {
        self.can_observe() && self.approved_window.as_deref() == Some(window)
    }

    pub(in crate::agent) fn screenshot_decision(&mut self, window: &str, approved: bool) {
        #[cfg(windows)]
        if matches!(&self.continuous, ContinuousAccess::Approved(token) if token != window) {
            self.continuous = ContinuousAccess::Ask;
        }
        self.approved_window = approved.then(|| window.to_owned());
        self.screenshots_denied = !approved;
    }

    pub(in crate::agent) fn screenshot_authorization(&self) -> ComputerAuthorization {
        ComputerAuthorization {
            provider: self.model.provider.clone(),
            model_id: self.model.id.clone(),
            endpoint: url::Url::parse(&self.model.base_url)
                .ok()
                .filter(|u| matches!(u.scheme(), "http" | "https"))
                .map(|u| u.origin().ascii_serialization())
                .unwrap_or_default(),
            scope: "screenshot".into(),
        }
    }

    /// 继续使用本任务的模型；切换偏好留到下一任务，移除路由或权限时不改投。
    pub(in crate::agent) fn validate(
        &self,
        providers: &[ResolvedProvider],
        settings: &PiSettings,
        key: Option<&str>,
    ) -> AppResult<()> {
        let model = &self.model;
        let valid = is_model_enabled(
            settings.enabled_models.as_deref(),
            &model.provider,
            &model.id,
        ) && (!self.listed || listed(providers, model))
            && find_resolved_model(providers, &model.provider, &model.id).is_some_and(|current| {
                crate::config::fingerprints::route(&current, key) == self.connection
                    && current.desktop_profile == model.desktop_profile
                    && current.supports_image == model.supports_image
            });
        if !valid {
            return Err(AppError::Config(
                "Computer Use 模型、接收方或桌面能力已变更，请核对设置后重新开始任务。".into(),
            ));
        }
        Ok(())
    }
}

fn listed(providers: &[ResolvedProvider], model: &ResolvedModel) -> bool {
    providers
        .iter()
        .any(|p| p.id == model.provider && p.models.iter().any(|m| m.id == model.id))
}

fn select_verified_candidate(
    candidate: &ResolvedModel,
    status: Option<ProbeStatus>,
) -> Result<ResolvedModel, ComputerUseFallback> {
    use ComputerUseFallback::*;
    match status {
        None | Some(ProbeStatus::Cancelled) => Err(Unverified),
        Some(ProbeStatus::Unauthorized) => Err(Unauthorized),
        Some(ProbeStatus::Unavailable) => Err(Unavailable),
        Some(ProbeStatus::Unsupported) => Err(Unsupported),
        Some(ProbeStatus::Verified) => Ok(candidate.clone()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::models::{build_resolved_providers, DesktopProfile, ModelsConfig};
    use serde_json::json;

    #[test]
    fn screenshot_scope_is_window_and_task_bound_never_granted_by_model() {
        let config: ModelsConfig = serde_json::from_value(json!({"providers":{
            "work":{"baseUrl":"http://user@example.invalid:9000/private?key=removed#fragment","models":[
                {"id":"chat","input":["text","image"],"desktopProfile":"pixels"}
            ]}
        }})).unwrap();
        let providers = build_resolved_providers(&config);
        let settings: PiSettings =
            serde_json::from_value(json!({"computerUse":{"continuousObservation":"never"}}))
                .unwrap();
        let select = |id| {
            DesktopRoute::select(
                id,
                providers[0].models[0].clone(),
                &providers,
                &settings,
                &DesktopProbe::default(),
                None,
            )
        };
        let mut route = select("first");
        assert_eq!(route.reason, ComputerUseFallback::StandardOnly);
        assert_eq!(route.screenshot_authorization().scope, "screenshot");
        assert_eq!(
            route.screenshot_authorization().endpoint,
            "http://example.invalid:9000"
        );
        assert!(route.can_observe() && !route.may_send("a"));
        route.screenshot_decision("a", true);
        assert!(route.may_send("a") && !route.may_send("b"));
        assert!(!select("second").may_send("a"));
        route.screenshot_decision("b", false);
        assert!(!route.can_observe() && !route.may_send("a"));
    }

    #[test]
    fn verified_candidate_changes_only_the_pinned_responses_recipient() {
        let config: ModelsConfig = serde_json::from_value(json!({"providers":{
            "work":{"baseUrl":"https://work.invalid/v1","api":"openai-responses","models":[
                {"id":"chat","input":["text","image"],"desktopProfile":"pixels"},
                {"id":"gpt-6.1-terra","input":["text","image"],"desktopProfile":"pixels"}
            ]}
        }}))
        .unwrap();
        let providers = build_resolved_providers(&config);
        let standard = providers[0].models[0].clone();
        let candidate = providers[0].models[1].clone();

        let selected = select_verified_candidate(&candidate, Some(ProbeStatus::Verified)).unwrap();
        assert_eq!(selected.id, "gpt-6.1-terra");
        assert_eq!(selected.provider, standard.provider);
        assert_eq!(selected.base_url, standard.base_url);
        assert_eq!(
            select_verified_candidate(&candidate, None).unwrap_err(),
            ComputerUseFallback::Unverified
        );
    }

    #[test]
    fn desktop_route_pins_the_model_but_not_revoked_capabilities() {
        let config: ModelsConfig = serde_json::from_value(json!({"providers":{
            "work":{"baseUrl":"http://127.0.0.1:1/v1","api":"openai-responses","models":[
                {"id":"chat","input":["text","image"],"desktopProfile":"pixels"},
                {"id":"gpt-6.1-terra","input":["text","image"],"desktopProfile":"pixels"}
            ]}
        }}))
        .unwrap();
        let mut providers = build_resolved_providers(&config);
        let settings = PiSettings::default();
        let route = DesktopRoute::select(
            "one",
            providers[0].models[0].clone(),
            &providers,
            &settings,
            &DesktopProbe::default(),
            None,
        );
        assert_eq!(route.reason, ComputerUseFallback::Unverified);
        let changed: PiSettings = serde_json::from_value(
            json!({"computerUse":{"modelProvider":"work", "modelId":"gpt-6.1-terra"}}),
        )
        .unwrap();
        route.validate(&providers, &changed, None).unwrap();
        assert_eq!(route.model.id, "chat");
        assert!(route
            .validate(&providers, &settings, Some("changed"))
            .is_err());
        let disabled = PiSettings {
            enabled_models: Some(vec!["work/gpt-6.1-terra".into()]),
            ..PiSettings::default()
        };
        assert!(route.validate(&providers, &disabled, None).is_err());
        providers[0].models[0].desktop_profile = DesktopProfile::ReadOnly;
        assert!(route.validate(&providers, &settings, None).is_err());
        providers[0].models[0].desktop_profile = DesktopProfile::Pixels;
        providers[0].models[0].base_url.push_str("/other");
        assert!(route.validate(&providers, &settings, None).is_err());
    }
}
