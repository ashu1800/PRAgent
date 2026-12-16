//! 随应用分发的第一方 SDK 插件字节。文件由仓库 `plugins/` 下的构建产物提供，
//! 启动时写入插件目录并纳入普通摘要校验流程。

pub(crate) struct BuiltinPlugin {
    pub id: &'static str,
    pub manifest: &'static [u8],
    pub bundle: &'static [u8],
    pub ui: Option<&'static [u8]>,
}

const TIMELINE_MANIFEST: &[u8] = include_bytes!("../../../plugins/timeline/plugin.json");
const TIMELINE_BUNDLE: &[u8] = include_bytes!("../../../plugins/timeline/bundle.mjs");
const TIMELINE_UI: &[u8] = include_bytes!("../../../plugins/timeline/ui.html");

pub(crate) fn builtin_plugins() -> Vec<BuiltinPlugin> {
    vec![BuiltinPlugin {
        id: "pragent.timeline",
        manifest: TIMELINE_MANIFEST,
        bundle: TIMELINE_BUNDLE,
        ui: Some(TIMELINE_UI),
    }]
}
