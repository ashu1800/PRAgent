//! Windows 应用发现与启动：聚合运行中窗口、开始菜单/桌面快捷方式及注册表 App Paths，
//! 并通过 `ShellExecuteW` 安全启动应用或打开 URL（不拼接 shell 命令行，防注入）。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::Registry::{
    RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER,
    HKEY_LOCAL_MACHINE, KEY_READ, REG_EXPAND_SZ, REG_SZ,
};
use windows::Win32::UI::Shell::{
    FOLDERID_AppsFolder, IEnumIDList, IShellFolder, SHBindToObject, SHGetKnownFolderIDList,
    ShellExecuteW, KF_FLAG_DEFAULT, SHCONTF_NONFOLDERS, SHGDN_FORPARSING, SHGDN_NORMAL,
};
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

use super::window;

const MAX_SHORTCUT_DEPTH: usize = 5;
const MAX_APPS: usize = 200;
const DISCOVERY_CACHE_TTL: Duration = Duration::from_secs(60);
const DEFAULT_LAUNCH_WAIT_MS: u64 = 4000;

type InstalledCache = Option<(Instant, Vec<DiscoveredApp>)>;

fn installed_cache() -> &'static Mutex<InstalledCache> {
    static CACHE: OnceLock<Mutex<InstalledCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

#[derive(Debug, Clone)]
pub(super) struct DiscoveredApp {
    pub(super) name: String,
    pub(super) path: String,
    pub(super) kind: &'static str,
    pub(super) source: &'static str,
}

fn wide_null(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn shortcut_roots() -> Vec<(&'static str, PathBuf)> {
    let mut roots = Vec::new();
    if let Ok(pd) = std::env::var("ProgramData") {
        roots.push((
            "start-menu",
            PathBuf::from(pd)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs"),
        ));
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        roots.push((
            "start-menu",
            PathBuf::from(appdata)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs"),
        ));
    }
    if let Ok(public) = std::env::var("PUBLIC") {
        roots.push(("desktop", PathBuf::from(public).join("Desktop")));
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        roots.push(("desktop", PathBuf::from(profile).join("Desktop")));
    }
    roots
}

fn walk_shortcuts(
    dir: &Path,
    source: &'static str,
    depth: usize,
    seen: &mut HashSet<String>,
    out: &mut Vec<DiscoveredApp>,
) {
    if depth > MAX_SHORTCUT_DEPTH || out.len() >= MAX_APPS * 2 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= MAX_APPS * 2 {
            return;
        }
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            walk_shortcuts(&path, source, depth + 1, seen, out);
            continue;
        }
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase());
        if !matches!(ext.as_deref(), Some("lnk" | "url")) {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let lower_stem = stem.to_ascii_lowercase();
        if lower_stem.contains("uninstall") || stem.contains("卸载") {
            continue;
        }
        let full = path.to_string_lossy().to_string();
        if seen.insert(full.to_ascii_lowercase()) {
            out.push(DiscoveredApp {
                name: stem.to_string(),
                path: full,
                kind: if ext.as_deref() == Some("url") {
                    "url-shortcut"
                } else {
                    "shortcut"
                },
                source,
            });
        }
    }
}

fn read_default_reg_string(key: HKEY) -> Option<String> {
    let mut reg_type = 0u32;
    let mut len = 0u32;
    // SAFETY: querying the default value size on an open read-only registry key.
    unsafe {
        let rc = RegQueryValueExW(
            key,
            PCWSTR::null(),
            None,
            Some(&mut reg_type as *mut u32 as *mut _),
            None,
            Some(&mut len),
        );
        if rc.0 != 0 || len == 0 || (reg_type != REG_SZ.0 && reg_type != REG_EXPAND_SZ.0) {
            return None;
        }
        let mut buf = vec![0u16; (len as usize).div_ceil(2)];
        let rc = RegQueryValueExW(
            key,
            PCWSTR::null(),
            None,
            Some(&mut reg_type as *mut u32 as *mut _),
            Some(buf.as_mut_ptr() as *mut u8),
            Some(&mut len),
        );
        if rc.0 != 0 {
            return None;
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let raw = String::from_utf16_lossy(&buf[..end]).trim().to_string();
        let trimmed = raw.trim_matches('"').to_string();
        (!trimmed.is_empty()).then_some(trimmed)
    }
}

fn scan_app_paths(hive: HKEY, seen: &mut HashSet<String>, out: &mut Vec<DiscoveredApp>) {
    let subkey = wide_null(r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths");
    let mut root = HKEY::default();
    // SAFETY: read-only open of standard App Paths key.
    if unsafe { RegOpenKeyExW(hive, PCWSTR(subkey.as_ptr()), Some(0), KEY_READ, &mut root) }.0 != 0
    {
        return;
    }
    let mut index = 0u32;
    loop {
        if out.len() >= MAX_APPS * 2 {
            break;
        }
        let mut name_buf = [0u16; 256];
        let mut name_len = name_buf.len() as u32;
        // SAFETY: enumerating subkey names with bounded buffer.
        let rc = unsafe {
            RegEnumKeyExW(
                root,
                index,
                Some(PWSTR(name_buf.as_mut_ptr())),
                &mut name_len,
                None,
                None,
                None,
                None,
            )
        };
        if rc.0 != 0 {
            break;
        }
        index += 1;
        let sub_name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
        let sub_wide = wide_null(&sub_name);
        let mut item = HKEY::default();
        if unsafe {
            RegOpenKeyExW(
                root,
                PCWSTR(sub_wide.as_ptr()),
                Some(0),
                KEY_READ,
                &mut item,
            )
        }
        .0 != 0
        {
            continue;
        }
        if let Some(exe_path) = read_default_reg_string(item) {
            if Path::new(&exe_path).is_file() && seen.insert(exe_path.to_ascii_lowercase()) {
                let name = sub_name
                    .strip_suffix(".exe")
                    .or_else(|| sub_name.strip_suffix(".EXE"))
                    .unwrap_or(&sub_name)
                    .to_string();
                out.push(DiscoveredApp {
                    name,
                    path: exe_path,
                    kind: "executable",
                    source: "app-paths",
                });
            }
        }
        unsafe {
            let _ = RegCloseKey(item);
        }
    }
    unsafe {
        let _ = RegCloseKey(root);
    }
}

fn shell_display_name(
    folder: &IShellFolder,
    pidl: *const windows::Win32::UI::Shell::Common::ITEMIDLIST,
    flags: windows::Win32::UI::Shell::SHGDNF,
) -> Option<String> {
    use windows::Win32::UI::Shell::Common::{STRRET, STRRET_CSTR, STRRET_WSTR};
    let mut ret = STRRET::default();
    // SAFETY: folder is a valid IShellFolder and pidl is a child item from EnumObjects.
    unsafe {
        folder.GetDisplayNameOf(pidl, flags, &mut ret).ok()?;
        match ret.uType {
            t if t == STRRET_WSTR.0 as u32 => {
                let ptr = ret.Anonymous.pOleStr;
                if ptr.is_null() {
                    return None;
                }
                let s = ptr.to_string().ok();
                CoTaskMemFree(Some(ptr.as_ptr() as *const _));
                s.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
            }
            t if t == STRRET_CSTR.0 as u32 => {
                let bytes = &ret.Anonymous.cStr;
                let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
                let s = String::from_utf8_lossy(&bytes[..end]).trim().to_string();
                (!s.is_empty()).then_some(s)
            }
            _ => None,
        }
    }
}

/// 枚举 `shell:AppsFolder`（Microsoft Store / MSIX / UWP 应用以及系统注册应用）。
fn scan_apps_folder(seen: &mut HashSet<String>, out: &mut Vec<DiscoveredApp>) {
    let _ = super::with_com(|| {
        // SAFETY: standard Win32 Shell enumeration; all returned PIDLs are freed with CoTaskMemFree.
        unsafe {
            let Ok(root_pidl) =
                SHGetKnownFolderIDList(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT.0 as u32, None)
            else {
                return Ok(());
            };
            let folder_res: windows::core::Result<IShellFolder> =
                SHBindToObject(None, root_pidl, None);
            CoTaskMemFree(Some(root_pidl as *const _));
            let Ok(folder) = folder_res else {
                return Ok(());
            };
            let mut enum_opt: Option<IEnumIDList> = None;
            if folder
                .EnumObjects(
                    windows::Win32::Foundation::HWND::default(),
                    SHCONTF_NONFOLDERS.0 as u32,
                    &mut enum_opt,
                )
                .is_err()
            {
                return Ok(());
            }
            let Some(enumerator) = enum_opt else {
                return Ok(());
            };
            while out.len() < MAX_APPS * 2 {
                let mut child = [std::ptr::null_mut()];
                let mut fetched = 0u32;
                let hr = enumerator.Next(&mut child, Some(&mut fetched));
                if hr.is_err() || fetched == 0 || child[0].is_null() {
                    break;
                }
                let pidl = child[0];
                let name = shell_display_name(&folder, pidl, SHGDN_NORMAL);
                let aumid = shell_display_name(&folder, pidl, SHGDN_FORPARSING);
                CoTaskMemFree(Some(pidl as *const _));
                let (Some(name), Some(aumid)) = (name, aumid) else {
                    continue;
                };
                if aumid.chars().any(|c| c.is_control() || c == '"') {
                    continue;
                }
                let path = format!(r"shell:AppsFolder\{aumid}");
                let lower_name = name.to_ascii_lowercase();
                if lower_name.contains("uninstall") || name.contains("卸载") {
                    continue;
                }
                if seen.insert(path.to_ascii_lowercase())
                    && seen.insert(format!("name:{lower_name}"))
                {
                    out.push(DiscoveredApp {
                        name,
                        path,
                        kind: "uwp",
                        source: "apps-folder",
                    });
                }
            }
        }
        Ok(())
    });
}

fn discover_installed() -> Vec<DiscoveredApp> {
    if let Ok(guard) = installed_cache().lock() {
        if let Some((at, cached)) = guard.as_ref() {
            if at.elapsed() < DISCOVERY_CACHE_TTL {
                return cached.clone();
            }
        }
    }
    let mut seen = HashSet::new();
    let mut apps = Vec::new();
    for (source, root) in shortcut_roots() {
        walk_shortcuts(&root, source, 0, &mut seen, &mut apps);
    }
    scan_app_paths(HKEY_CURRENT_USER, &mut seen, &mut apps);
    scan_app_paths(HKEY_LOCAL_MACHINE, &mut seen, &mut apps);
    scan_apps_folder(&mut seen, &mut apps);
    if let Ok(mut guard) = installed_cache().lock() {
        *guard = Some((Instant::now(), apps.clone()));
    }
    apps
}

fn is_url_or_uri(raw: &str) -> bool {
    let lower = raw.trim().to_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("ms-settings:")
        || lower.starts_with("explorer:")
        || lower.starts_with("shell:appsfolder\\")
        || lower.starts_with("steam://")
        || lower.starts_with("tencent://")
}

fn matches_running_window(title: &str, process: &str, query_lower: &str, stem_lower: &str) -> bool {
    let title_l = title.to_lowercase();
    let proc_l = process.to_lowercase();
    let proc_stem = proc_l.strip_suffix(".exe").unwrap_or(&proc_l);
    let hit = |q: &str| {
        if q.is_empty() {
            return false;
        }
        proc_stem == q || title_l == q || title_l.contains(q) || proc_l.contains(q)
    };
    hit(query_lower) || hit(stem_lower)
}

fn matches_query(haystack: &str, query: &str) -> bool {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return true;
    }
    haystack.to_lowercase().contains(&q)
}

/// 列出正在运行的应用窗口以及已发现的快捷方式 / App Paths。
pub(super) fn list_apps(query: Option<&str>) -> Value {
    let filter = query.unwrap_or_default().trim();
    let windows = window::enumerate_all(true).unwrap_or_default();
    let mut running = Vec::new();
    for w in &windows {
        let hay = format!("{} {}", w.title, w.process);
        if matches_query(&hay, filter) {
            running.push(json!({
                "name": if w.title.trim().is_empty() { &w.process } else { &w.title },
                "process": w.process,
                "pid": w.pid,
                "title": w.title,
                "minimized": w.minimized,
                "foreground": w.foreground,
                "running": true,
            }));
        }
    }
    let installed: Vec<Value> = discover_installed()
        .into_iter()
        .filter(|app| matches_query(&format!("{} {}", app.name, app.path), filter))
        .take(MAX_APPS)
        .map(|app| {
            json!({
                "name": app.name,
                "path": app.path,
                "kind": app.kind,
                "source": app.source,
                "running": false,
            })
        })
        .collect();
    let mut apps = running;
    apps.extend(installed);
    apps.truncate(MAX_APPS);
    json!({
        "query": filter,
        "count": apps.len(),
        "apps": apps,
    })
}

fn resolve_app_target(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.is_empty() {
        return String::new();
    }
    if Path::new(trimmed).exists() {
        return trimmed.to_string();
    }
    let lower = trimmed.to_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("ms-settings:")
        || lower.starts_with("explorer:")
        || lower.starts_with("shell:appsfolder\\")
        || lower.starts_with("steam://")
        || lower.starts_with("tencent://")
    {
        return trimmed.to_string();
    }
    let candidates = discover_installed();
    // 优先精确匹配名称（含去掉 .exe 的名称），其次前缀匹配，最后子串匹配。
    let stem_query = lower.strip_suffix(".exe").unwrap_or(&lower);
    if let Some(hit) = candidates.iter().find(|app| {
        let name = app.name.to_lowercase();
        name == lower || name == stem_query
    }) {
        return hit.path.clone();
    }
    if let Some(hit) = candidates
        .iter()
        .find(|app| app.name.to_lowercase().starts_with(stem_query))
    {
        return hit.path.clone();
    }
    if let Some(hit) = candidates.iter().find(|app| {
        app.name.to_lowercase().contains(stem_query) || app.path.to_lowercase().contains(stem_query)
    }) {
        return hit.path.clone();
    }
    // 兜底交给 ShellExecuteW 解析（例如 notepad、calc、mspaint、explorer、cmd 等 PATH 应用）。
    trimmed.to_string()
}

pub(super) fn shell_execute_open(target: &str, args: Option<&str>) -> Result<(), String> {
    let verb = wide_null("open");
    let is_apps_folder = target
        .to_ascii_lowercase()
        .starts_with(r"shell:appsfolder\");
    let (file, params) = if is_apps_folder {
        if target.chars().any(|c| c.is_control() || c == '"') {
            return Err(format!("Invalid shell:AppsFolder target '{target}'"));
        }
        (wide_null("explorer.exe"), Some(wide_null(target)))
    } else {
        (
            wide_null(target),
            args.map(str::trim).filter(|s| !s.is_empty()).map(wide_null),
        )
    };
    let params_ptr = params
        .as_ref()
        .map_or(PCWSTR::null(), |buf| PCWSTR(buf.as_ptr()));
    // SAFETY: ShellExecuteW copies the NUL-terminated strings; no shell command interpolation.
    let result = unsafe {
        ShellExecuteW(
            None,
            PCWSTR(verb.as_ptr()),
            PCWSTR(file.as_ptr()),
            params_ptr,
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    let code = result.0 as isize;
    if code <= 32 {
        return Err(format!(
            "Failed to launch '{target}' (ShellExecuteW code {code}). Try passing an exact executable or shortcut path from listApps()."
        ));
    }
    Ok(())
}

pub(super) fn open_url(url: &str) -> Result<Value, String> {
    let trimmed = url.trim();
    let parsed = url::Url::parse(trimmed).map_err(|e| format!("Invalid URL '{trimmed}': {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https" | "ms-settings") {
        return Err(format!(
            "Unsupported URL scheme '{}': only http, https and ms-settings are allowed",
            parsed.scheme()
        ));
    }
    shell_execute_open(parsed.as_str(), None)?;
    Ok(json!({ "opened": true, "url": parsed.as_str() }))
}

/// 启动应用并返回当前匹配到的新窗口/已有窗口（由调用方决定是否注册窗口令牌）。
/// 当未传启动参数且目标不是 URL/URI 时，若已有匹配的运行中窗口则直接复用并激活，避免重复拉起或苦等。
pub(super) fn launch_app(
    target: &str,
    args: Option<&str>,
    wait_ms: u64,
    activate: bool,
) -> Result<(String, Vec<super::Target>), String> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err("app target must not be empty".into());
    }
    let has_args = args.is_some_and(|s| !s.trim().is_empty());
    let query_lower = trimmed
        .to_lowercase()
        .strip_suffix(".exe")
        .unwrap_or(&trimmed.to_lowercase())
        .to_string();
    let stem_from_target = Path::new(trimmed)
        .file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    if !has_args && !is_url_or_uri(trimmed) {
        let existing: Vec<super::Target> = window::enumerate_all(true)
            .unwrap_or_default()
            .into_iter()
            .filter(|w| {
                matches_running_window(&w.title, &w.process, &query_lower, &stem_from_target)
            })
            .collect();
        if !existing.is_empty() {
            if activate {
                let _ = window::activate_window(&existing[0]);
            }
            return Ok((format!("running:{}", existing[0].process), existing));
        }
    }

    let resolved = resolve_app_target(target);
    if resolved.is_empty() {
        return Err("app target must not be empty".into());
    }
    let before: HashSet<isize> = window::enumerate_all(true)
        .unwrap_or_default()
        .into_iter()
        .map(|w| w.hwnd)
        .collect();
    let stem_lower = Path::new(&resolved)
        .file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();

    shell_execute_open(&resolved, args)?;

    let effective_wait = if wait_ms == 0 { 0 } else { wait_ms.min(15_000) };
    let deadline = Instant::now() + Duration::from_millis(effective_wait);
    let mut matched: Vec<super::Target>;
    loop {
        let all = window::enumerate_all(true).unwrap_or_default();
        matched = all
            .into_iter()
            .filter(|w| {
                let is_new = !before.contains(&w.hwnd);
                is_new || matches_running_window(&w.title, &w.process, &query_lower, &stem_lower)
            })
            .collect();
        if !matched.is_empty() || Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    if activate {
        if let Some(first) = matched.first() {
            let _ = window::activate_window(first);
        }
    }
    Ok((resolved, matched))
}

pub(super) fn default_launch_wait_ms() -> u64 {
    DEFAULT_LAUNCH_WAIT_MS
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_matching_supports_chinese_and_case_insensitive_english() {
        assert!(matches_query("英雄联盟 WeGame.exe", "英雄联盟"));
        assert!(matches_query("英雄联盟 WeGame.exe", "wegame"));
        assert!(matches_query("Notepad", ""));
        assert!(!matches_query("Calculator", "chrome"));
    }

    #[test]
    fn open_url_rejects_dangerous_schemes() {
        assert!(open_url("file:///C:/Windows/System32/cmd.exe").is_err());
        assert!(open_url("javascript:alert(1)").is_err());
        assert!(open_url("not-a-url").is_err());
    }

    #[test]
    fn running_window_match_supports_electron_names_and_process_stems() {
        assert!(matches_running_window(
            "CodeBuddy CN",
            "CodeBuddy.exe",
            "codebuddy cn",
            "codebuddy cn"
        ));
        assert!(matches_running_window(
            "Welcome - CodeBuddy",
            "CodeBuddy CN.exe",
            "codebuddy",
            "codebuddy"
        ));
        assert!(!matches_running_window(
            "Notepad",
            "notepad.exe",
            "codebuddy cn",
            "codebuddy cn"
        ));
        assert!(is_url_or_uri("https://example.com"));
        assert!(is_url_or_uri(
            r"shell:AppsFolder\Microsoft.WindowsCalculator"
        ));
        assert!(!is_url_or_uri("CodeBuddy CN"));
    }

    #[test]
    fn shell_apps_folder_discovers_uwp_entries_and_rejects_quotes() {
        let mut seen = HashSet::new();
        let mut found = Vec::new();
        scan_apps_folder(&mut seen, &mut found);
        assert!(
            !found.is_empty(),
            "expected shell:AppsFolder to enumerate installed Windows apps"
        );
        assert!(found
            .iter()
            .all(|a| a.kind == "uwp" && a.path.starts_with(r"shell:AppsFolder\")));
        assert!(shell_execute_open(r#"shell:AppsFolder\Bad"Target"#, None).is_err());
    }
}
