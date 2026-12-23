//! 随应用分发的第一方 SDK 插件字节。文件由仓库 `plugins/` 下的构建产物提供，
//! 启动时写入插件目录并纳入普通摘要校验流程。

pub(crate) struct BuiltinPlugin {
    pub id: &'static str,
    pub manifest: &'static [u8],
    pub bundle: &'static [u8],
    pub ui: Option<&'static [u8]>,
    pub default_enabled: bool,
}

const PROGRESS_RULES_MANIFEST: &[u8] =
    include_bytes!("../../../plugins/progress-rules/plugin.json");
const PROGRESS_RULES_BUNDLE: &[u8] = include_bytes!("../../../plugins/progress-rules/bundle.mjs");
const PROGRESS_RULES_UI: &[u8] = include_bytes!("../../../plugins/progress-rules/ui.html");
const INSTRUCTIONS_MANIFEST: &[u8] = include_bytes!("../../../plugins/instructions/plugin.json");
const INSTRUCTIONS_BUNDLE: &[u8] = include_bytes!("../../../plugins/instructions/bundle.mjs");
const INSTRUCTIONS_UI: &[u8] = include_bytes!("../../../plugins/instructions/ui.html");

pub(crate) fn builtin_plugins() -> Vec<BuiltinPlugin> {
    vec![
        BuiltinPlugin {
            id: "pragent.progress-rules",
            manifest: PROGRESS_RULES_MANIFEST,
            bundle: PROGRESS_RULES_BUNDLE,
            ui: Some(PROGRESS_RULES_UI),
            default_enabled: true,
        },
        BuiltinPlugin {
            id: "pragent.instructions",
            manifest: INSTRUCTIONS_MANIFEST,
            bundle: INSTRUCTIONS_BUNDLE,
            ui: Some(INSTRUCTIONS_UI),
            default_enabled: false,
        },
    ]
}
