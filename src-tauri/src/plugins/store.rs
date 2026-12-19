//! 插件安装目录的底层 IO：有上限的文件读取、同字节摘要、状态文件。
//!
//! 安全边界说明：这里只保证“读到的字节就是摘要绑定的字节”，不宣称对 Node 脚本提供
//! 系统沙箱。插件代码以当前用户权限运行，安装/启用必须是用户的显式动作。

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::manifest::{parse_manifest, ValidatedManifest};

/// `plugin.json` 的大小上限。
pub(crate) const MANIFEST_MAX_BYTES: u64 = 256 * 1024;
/// 自包含入口 `bundle.mjs` 的大小上限。
pub(crate) const BUNDLE_MAX_BYTES: u64 = 8 * 1024 * 1024;
/// 持久化状态文件的大小上限。
pub(crate) const STATE_MAX_BYTES: u64 = 1024 * 1024;
/// 固定入口文件名；安装时只复制这个文件与 `plugin.json`（以及可选的 `ui.html`）。
pub(crate) const BUNDLE_FILE_NAME: &str = "bundle.mjs";
pub(crate) const MANIFEST_FILE_NAME: &str = "plugin.json";
pub(crate) const UI_FILE_NAME: &str = "ui.html";
pub(crate) const STATE_FILE_NAME: &str = "state.json";

pub(crate) const UI_MAX_BYTES: u64 = 2 * 1024 * 1024;

const DIGEST_DOMAIN: &[u8] = b"pragent-plugin-files-v1\0";
const DIGEST_DOMAIN_UI: &[u8] = b"pragent-plugin-files-v2\0";

/// 调用/列表只需要清单与摘要，不应把最大 8 MiB 的 bundle 保留在内存里。
#[derive(Debug, Clone)]
pub(crate) struct PluginMeta {
    pub manifest: ValidatedManifest,
    pub digest: String,
    pub dir: PathBuf,
    pub manifest_path: PathBuf,
}

#[derive(Debug, Clone)]
pub(crate) struct PluginFiles {
    pub manifest: ValidatedManifest,
    pub digest: String,
    pub manifest_bytes: Vec<u8>,
    pub bundle_bytes: Vec<u8>,
    pub ui_bytes: Option<Vec<u8>>,
}

/// 从一个目录加载并校验 `plugin.json` + `bundle.mjs`（及所需 `ui.html`），同时计算同字节摘要。
pub(crate) fn load_plugin_dir(dir: &Path) -> Result<PluginFiles, String> {
    ensure_plain_directory(dir, "plugin directory")?;
    let manifest_path = dir.join(MANIFEST_FILE_NAME);
    let bundle_path = dir.join(BUNDLE_FILE_NAME);
    let manifest_bytes =
        read_regular_file_capped(&manifest_path, MANIFEST_MAX_BYTES, "plugin.json")?;
    let bundle_bytes = read_regular_file_capped(&bundle_path, BUNDLE_MAX_BYTES, BUNDLE_FILE_NAME)?;
    let manifest = parse_manifest(&manifest_bytes)?;
    let ui_bytes = if manifest.requires_ui_file() {
        Some(read_regular_file_capped(
            &dir.join(UI_FILE_NAME),
            UI_MAX_BYTES,
            UI_FILE_NAME,
        )?)
    } else {
        None
    };
    let digest = compute_files_digest_with_ui(&manifest_bytes, &bundle_bytes, ui_bytes.as_deref());
    Ok(PluginFiles {
        manifest,
        digest,
        manifest_bytes,
        bundle_bytes,
        ui_bytes,
    })
}

/// 单文件分发包 v1：固定文件槽，包内不接受任何文件名或解压路径。
const PACKAGE_MAGIC: &[u8; 16] = b"PRAGENT-PLUGIN\0\x01";
const PACKAGE_HEADER: usize = PACKAGE_MAGIC.len() + 3 * 4;
const DIGEST_LEN: usize = 64;

pub(super) fn is_package(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pragent-plugin"))
        && !path.is_dir()
}

pub(super) fn load_package(path: &Path) -> Result<PluginFiles, String> {
    let limit =
        MANIFEST_MAX_BYTES + BUNDLE_MAX_BYTES + UI_MAX_BYTES + (PACKAGE_HEADER + DIGEST_LEN) as u64;
    let (mut file, size) = open_regular_file_capped(path, limit, "插件包")?;
    let mut header = [0u8; PACKAGE_HEADER];
    file.read_exact(&mut header)
        .map_err(|_| "插件包头部不完整")?;
    if !header.starts_with(PACKAGE_MAGIC) {
        return Err("不是受支持的 PRAgent 插件包（格式版本 1）".into());
    }
    let length = |offset| u32::from_be_bytes(header[offset..offset + 4].try_into().unwrap()) as u64;
    let (manifest_len, bundle_len, ui_len) = (length(16), length(20), length(24));
    if manifest_len > MANIFEST_MAX_BYTES || bundle_len > BUNDLE_MAX_BYTES || ui_len > UI_MAX_BYTES {
        return Err("插件包中的文件超出大小限制".into());
    }
    if size != (PACKAGE_HEADER + DIGEST_LEN) as u64 + manifest_len + bundle_len + ui_len {
        return Err("插件包长度不符，文件可能已截断或包含额外数据".into());
    }
    let mut read = |len: u64| {
        let mut bytes = vec![0; len as usize];
        file.read_exact(&mut bytes)
            .map_err(|error| format!("无法读取插件包：{error}"))?;
        Ok::<_, String>(bytes)
    };
    let manifest_bytes = read(manifest_len)?;
    let manifest = parse_manifest(&manifest_bytes)?;
    super::manifest::validate_installable_plugin_id(&manifest.id)?;
    super::manifest::version_parts(&manifest.version, "插件包 version")?;
    if !manifest.requires_ui_file() && ui_len != 0 {
        return Err("插件包包含清单未声明的 ui.html".into());
    }
    let bundle_bytes = read(bundle_len)?;
    let ui_bytes = manifest
        .requires_ui_file()
        .then(|| read(ui_len))
        .transpose()?;
    let digest = compute_files_digest_with_ui(&manifest_bytes, &bundle_bytes, ui_bytes.as_deref());
    if read(DIGEST_LEN as u64)? != digest.as_bytes() {
        return Err("插件包内容摘要不匹配，请重新获取文件".into());
    }
    Ok(PluginFiles {
        manifest,
        digest,
        manifest_bytes,
        bundle_bytes,
        ui_bytes,
    })
}

/// 加载清单并流式计算摘要，不保留 bundle 字节；供列表/启用/调用使用。
pub(crate) fn load_plugin_meta(dir: &Path) -> Result<PluginMeta, String> {
    ensure_plain_directory(dir, "plugin directory")?;
    let manifest_path = dir.join(MANIFEST_FILE_NAME);
    let manifest_bytes =
        read_regular_file_capped(&manifest_path, MANIFEST_MAX_BYTES, "plugin.json")?;
    let manifest = parse_manifest(&manifest_bytes)?;
    let ui_path = manifest.requires_ui_file().then(|| dir.join(UI_FILE_NAME));
    let digest = compute_bundle_digest(
        &manifest_bytes,
        &dir.join(BUNDLE_FILE_NAME),
        BUNDLE_MAX_BYTES,
        ui_path.as_deref(),
    )?;
    Ok(PluginMeta {
        manifest,
        digest,
        dir: dir.to_path_buf(),
        manifest_path,
    })
}

pub(crate) fn load_ui_file(dir: &Path) -> Result<Vec<u8>, String> {
    read_regular_file_capped(&dir.join(UI_FILE_NAME), UI_MAX_BYTES, UI_FILE_NAME)
}

/// 校验用户给出的安装源：必须是真实目录（拒绝符号链接/reparse point），返回规范化路径。
pub(crate) fn canonical_source_dir(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("plugin source must not be empty".to_string());
    }
    let path = PathBuf::from(trimmed);
    ensure_plain_directory(&path, "plugin source")?;
    std::fs::canonicalize(&path).map_err(|error| {
        format!(
            "failed to resolve plugin source `{}`: {error}",
            path.display()
        )
    })
}

/// 目录本身必须是普通目录；符号链接/Windows reparse point 一律拒绝。
pub(crate) fn ensure_plain_directory(path: &Path, label: &str) -> Result<(), String> {
    let metadata = std::fs::symlink_metadata(path)
        .map_err(|error| format!("{label} `{}` is not accessible: {error}", path.display()))?;
    if is_link_like(&metadata) {
        return Err(format!(
            "{label} `{}` must not be a symlink",
            path.display()
        ));
    }
    if !metadata.is_dir() {
        return Err(format!("{label} `{}` is not a directory", path.display()));
    }
    Ok(())
}

/// 读取普通文件并施加字节上限；符号链接、非普通文件与超限都会失败。
pub(crate) fn read_regular_file_capped(
    path: &Path,
    max_bytes: u64,
    label: &str,
) -> Result<Vec<u8>, String> {
    let (file, length) = open_regular_file_capped(path, max_bytes, label)?;
    let mut bytes = Vec::with_capacity(length.min(max_bytes) as usize);
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("failed to read {label} `{}`: {error}", path.display()))?;
    if bytes.len() as u64 > max_bytes {
        return Err(format!(
            "{label} `{}` exceeds the {} byte limit",
            path.display(),
            max_bytes
        ));
    }
    Ok(bytes)
}

pub(super) fn open_regular_file_capped(
    path: &Path,
    max_bytes: u64,
    label: &str,
) -> Result<(std::fs::File, u64), String> {
    let link_metadata = std::fs::symlink_metadata(path)
        .map_err(|error| format!("failed to read {label} `{}`: {error}", path.display()))?;
    if is_link_like(&link_metadata) {
        return Err(format!(
            "{label} `{}` must not be a symlink",
            path.display()
        ));
    }
    if !link_metadata.is_file() {
        return Err(format!(
            "{label} `{}` is not a regular file",
            path.display()
        ));
    }
    if link_metadata.len() > max_bytes {
        return Err(format!(
            "{label} `{}` exceeds the {} byte limit",
            path.display(),
            max_bytes
        ));
    }

    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // 避免检查与打开之间被替换成符号链接。
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = options
        .open(path)
        .map_err(|error| format!("failed to open {label} `{}`: {error}", path.display()))?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("failed to stat {label} `{}`: {error}", path.display()))?;
    if !metadata.is_file() {
        return Err(format!(
            "{label} `{}` is not a regular file",
            path.display()
        ));
    }
    if metadata.len() > max_bytes {
        return Err(format!(
            "{label} `{}` exceeds the {} byte limit",
            path.display(),
            max_bytes
        ));
    }
    Ok((file, metadata.len()))
}

fn digest_hasher(manifest: &[u8], with_ui: bool) -> Sha256 {
    let mut hasher = Sha256::new();
    hasher.update(if with_ui {
        DIGEST_DOMAIN_UI
    } else {
        DIGEST_DOMAIN
    });
    hasher.update((manifest.len() as u64).to_be_bytes());
    hasher.update(manifest);
    hasher
}

fn finalize_digest(hasher: Sha256) -> String {
    let digest = hasher.finalize();
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// 对 `plugin.json` 与 `bundle.mjs` 的原始字节做 SHA-256，包含长度前缀避免拼接歧义。
#[cfg(test)]
pub(crate) fn compute_files_digest(manifest: &[u8], bundle: &[u8]) -> String {
    compute_files_digest_with_ui(manifest, bundle, None)
}

pub(crate) fn compute_files_digest_with_ui(
    manifest: &[u8],
    bundle: &[u8],
    ui: Option<&[u8]>,
) -> String {
    let mut hasher = digest_hasher(manifest, ui.is_some());
    hasher.update((bundle.len() as u64).to_be_bytes());
    hasher.update(bundle);
    if let Some(ui) = ui {
        hasher.update((ui.len() as u64).to_be_bytes());
        hasher.update(ui);
    }
    finalize_digest(hasher)
}

fn hash_file_into(
    hasher: &mut Sha256,
    path: &Path,
    max_bytes: u64,
    label: &str,
) -> Result<(), String> {
    let (mut file, expected_len) = open_regular_file_capped(path, max_bytes, label)?;
    hasher.update(expected_len.to_be_bytes());
    let mut chunk = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let read = file
            .read(&mut chunk)
            .map_err(|error| format!("failed to read {label}: {error}"))?;
        if read == 0 {
            break;
        }
        total = total.saturating_add(read as u64);
        if total > expected_len {
            return Err(format!("{label} changed while being read"));
        }
        hasher.update(&chunk[..read]);
    }
    if total != expected_len {
        return Err(format!("{label} changed while being read"));
    }
    Ok(())
}

/// 只对 bundle 做流式读取/摘要，避免在排队等待并发配额时保留最大 8 MiB 缓冲。
fn compute_bundle_digest(
    manifest: &[u8],
    bundle_path: &Path,
    max_bytes: u64,
    ui_path: Option<&Path>,
) -> Result<String, String> {
    let mut hasher = digest_hasher(manifest, ui_path.is_some());
    hash_file_into(&mut hasher, bundle_path, max_bytes, BUNDLE_FILE_NAME)?;
    if let Some(ui_path) = ui_path {
        hash_file_into(&mut hasher, ui_path, UI_MAX_BYTES, UI_FILE_NAME)?;
    }
    Ok(finalize_digest(hasher))
}

/// 判断是否为摘要格式（64 位小写十六进制）。
pub(crate) fn is_digest(value: &str) -> bool {
    value.len() == DIGEST_LEN
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct PluginStateEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub development_path: Option<PathBuf>,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct PluginsState {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub plugins: BTreeMap<String, PluginStateEntry>,
}

pub(crate) fn load_state(root: &Path) -> PluginsState {
    let path = root.join(STATE_FILE_NAME);
    let bytes = match read_regular_file_capped(&path, STATE_MAX_BYTES, "plugin state") {
        Ok(bytes) => bytes,
        Err(error) => {
            if path.exists() || std::fs::symlink_metadata(&path).is_ok() {
                tracing::warn!(target: "plugins", "ignoring unreadable plugin state: {error}");
            }
            return PluginsState::default();
        }
    };
    let text = match std::str::from_utf8(&bytes) {
        Ok(text) => text.strip_prefix('\u{feff}').unwrap_or(text),
        Err(error) => {
            tracing::warn!(target: "plugins", "ignoring non-UTF-8 plugin state: {error}");
            return PluginsState::default();
        }
    };
    match serde_json::from_str::<PluginsState>(text) {
        Ok(mut state) => {
            // 未知版本说明状态由更新/更旧的宿主写入；按空状态处理最安全（全部默认禁用）。
            if state.version != 0 && state.version != 1 {
                tracing::warn!(
                    target: "plugins",
                    "ignoring plugin state with unsupported version {}",
                    state.version
                );
                return PluginsState::default();
            }
            state.version = 1;
            state
        }
        Err(error) => {
            tracing::warn!(target: "plugins", "ignoring invalid plugin state: {error}");
            PluginsState::default()
        }
    }
}

pub(crate) fn save_state(root: &Path, state: &PluginsState) -> Result<(), String> {
    let mut snapshot = state.clone();
    snapshot.version = 1;
    let json = serde_json::to_vec_pretty(&snapshot)
        .map_err(|error| format!("failed to serialize plugin state: {error}"))?;
    crate::config::write_file_atomic(&root.join(STATE_FILE_NAME), &json)
        .map_err(|error| format!("failed to persist plugin state: {error}"))
}

fn is_link_like(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if metadata.file_type().is_symlink() {
            return true;
        }
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir()
                .join(format!("pragent-plugins-{tag}-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write(path: &Path, bytes: &[u8]) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("mkdir");
        }
        let mut file = std::fs::File::create(path).expect("create");
        file.write_all(bytes).expect("write");
    }

    #[test]
    fn digest_is_stable_and_sensitive_to_each_file() {
        let base = compute_files_digest(b"a", b"b");
        assert_eq!(base, compute_files_digest(b"a", b"b"));
        assert_ne!(base, compute_files_digest(b"b", b"b"));
        assert_ne!(base, compute_files_digest(b"a", b"c"));
        assert_eq!(base.len(), 64);
        assert!(is_digest(&base));
        assert!(!is_digest("A"));
    }

    #[test]
    fn loads_manifest_and_enforces_file_caps() {
        let dir = TempDir::new("load");
        write(
            &dir.0.join(MANIFEST_FILE_NAME),
            br#"{"apiVersion":1,"id":"demo","name":"Demo","version":"1.0.0"}"#,
        );
        write(&dir.0.join(BUNDLE_FILE_NAME), b"export {};");
        let loaded = load_plugin_dir(&dir.0).expect("load plugin");
        assert_eq!(loaded.manifest.id, "demo");
        assert!(is_digest(&loaded.digest));
        let meta = load_plugin_meta(&dir.0).expect("load plugin meta");
        assert_eq!(meta.digest, loaded.digest, "streaming digest must match");

        write(
            &dir.0.join(BUNDLE_FILE_NAME),
            &vec![b'x'; BUNDLE_MAX_BYTES as usize + 1],
        );
        assert!(load_plugin_dir(&dir.0).is_err());
    }

    #[test]
    fn rejects_missing_bundle_and_symlinked_manifest() {
        let dir = TempDir::new("missing");
        write(
            &dir.0.join(MANIFEST_FILE_NAME),
            br#"{"apiVersion":1,"id":"demo","name":"Demo","version":"1.0.0"}"#,
        );
        assert!(load_plugin_dir(&dir.0).is_err());

        write(&dir.0.join(BUNDLE_FILE_NAME), b"export {};");
        #[cfg(unix)]
        {
            let link = dir.0.join("bundle-link.mjs");
            std::os::unix::fs::symlink(dir.0.join(BUNDLE_FILE_NAME), &link).expect("symlink");
            assert!(read_regular_file_capped(&link, 1024, "bundle").is_err());
        }
    }

    #[test]
    fn state_round_trips_and_recovers_from_corruption() {
        let dir = TempDir::new("state");
        let mut state = PluginsState::default();
        state.plugins.insert(
            "demo".to_string(),
            PluginStateEntry {
                enabled: true,
                digest: Some("a".repeat(64)),
                ..Default::default()
            },
        );
        save_state(&dir.0, &state).expect("save");
        let loaded = load_state(&dir.0);
        assert!(loaded.plugins["demo"].enabled);

        write(&dir.0.join(STATE_FILE_NAME), b"not json");
        let recovered = load_state(&dir.0);
        assert!(recovered.plugins.is_empty());
    }
}
