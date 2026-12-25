use async_trait::async_trait;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::tools::{AgentTool, ToolContext, ToolExecutionOutput, COMPUTER_TOOL_NAMES};

mod browser;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod native;
mod targets;
#[cfg(target_os = "macos")]
use macos as native;

/// 最近一次全屏/虚拟桌面截图的尺寸与物理范围，用于将截图坐标精确换算回物理像素。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ScreenObs {
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) bounds: [i32; 4],
}

/// 将 `screenClick`/`screenDrag`/`screenScroll` 坐标从截图空间精确映射到虚拟桌面物理像素。
/// 若 `coord_space == "physical"` 或尚无截图记录，则按物理像素原样返回。
pub(super) fn scale_screen_point(
    obs: Option<ScreenObs>,
    x: i32,
    y: i32,
    coord_space: &str,
) -> (i32, i32) {
    if coord_space.eq_ignore_ascii_case("physical") {
        return (x, y);
    }
    let Some(obs) = obs else {
        return (x, y);
    };
    if obs.width == 0 || obs.height == 0 || obs.bounds[2] <= 0 || obs.bounds[3] <= 0 {
        return (x, y);
    }
    if x < 0 || y < 0 || x as u32 >= obs.width || y as u32 >= obs.height {
        return (x, y);
    }
    let [vx, vy, vw, vh] = obs.bounds;
    let px = (vx as f64 + (x as f64 + 0.5) * vw as f64 / obs.width as f64).floor() as i64;
    let py = (vy as f64 + (y as f64 + 0.5) * vh as f64 / obs.height as f64).floor() as i64;
    (
        px.clamp(vx as i64, vx as i64 + vw as i64 - 1) as i32,
        py.clamp(vy as i64, vy as i64 + vh as i64 - 1) as i32,
    )
}

#[cfg(target_os = "macos")]
pub use macos::WindowObserver;
#[cfg(test)]
#[cfg(windows)]
pub(crate) use native::continuous::FixtureWindow;
#[cfg(windows)]
pub use native::continuous::WindowObserver;

/// 输入和截图共享队列；不改变目标、焦点或画面的 REPL 查询可以与其他会话并行。
static DESKTOP_ACTION_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(all(test, windows))]
pub(crate) fn desktop_action_lock_is_free_for_test() -> bool {
    DESKTOP_ACTION_LOCK.try_lock().is_ok()
}

/// 每次脚本执行独立持有，不跨轮保存。进入操作或用户接管后直到本次脚本退出均独占输入，
/// 但其他会话的纯 JS、应用发现和只读控件查询不必在登录/审批期间排队。
#[derive(Default)]
struct ReplActionLease(Option<tokio::sync::MutexGuard<'static, ()>>);

impl ReplActionLease {
    fn enter(
        &mut self,
        method: &str,
        runtime: Option<&tokio::runtime::Handle>,
        cancel: &CancellationToken,
    ) -> Result<(), String> {
        if self.0.is_some()
            || matches!(
                method,
                "check_permissions"
                    | "list_apps"
                    | "list_windows"
                    | "get_app"
                    | "window_info"
                    | "get_state"
                    | "inspect"
                    | "query"
                    | "browser_tabs"
                    | "clipboard_read"
                    | "sleep"
            )
        {
            return Ok(());
        }
        // 只在 QuickJS 专用线程等待；等待期间取消不能在锁变为可用时再执行。
        let rt = runtime.ok_or("Desktop runtime unavailable")?;
        self.0 = Some(rt.block_on(async {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => Err("cancelled"),
                guard = DESKTOP_ACTION_LOCK.lock() => Ok(guard),
            }
        })?);
        if cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        Ok(())
    }

    fn release(&mut self) {
        self.0.take();
    }
}

#[cfg(test)]
#[tokio::test]
async fn repl_wait_for_user_releases_input_until_resume() {
    let rt = tokio::runtime::Handle::current();
    let cancel = CancellationToken::new();
    let (released_tx, released_rx) = tokio::sync::oneshot::channel();
    let (resume_tx, resume_rx) = tokio::sync::oneshot::channel();
    let worker = tokio::task::spawn_blocking(move || {
        let mut lease = ReplActionLease::default();
        lease.enter("click", Some(&rt), &cancel).unwrap();
        lease.release();
        released_tx.send(()).unwrap();
        resume_rx.blocking_recv().unwrap();
        lease
            .enter("wait_for_user_resume", Some(&rt), &cancel)
            .unwrap();
        assert!(lease.0.is_some());
        lease.release();
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), released_rx)
        .await
        .unwrap()
        .unwrap();
    // A different task can acquire the serialized input while this script is handed to the user.
    let other_task = DESKTOP_ACTION_LOCK.lock().await;
    resume_tx.send(()).unwrap();
    tokio::task::yield_now().await;
    assert!(
        !worker.is_finished(),
        "the resumed script must wait for the other task"
    );
    drop(other_task);
    tokio::time::timeout(std::time::Duration::from_secs(5), worker)
        .await
        .unwrap()
        .unwrap();
}

#[cfg(test)]
#[tokio::test]
async fn repl_discovery_proceeds_while_another_session_owns_input() {
    let busy = DESKTOP_ACTION_LOCK.lock().await;
    let rt = tokio::runtime::Handle::current();
    let cancel = CancellationToken::new();
    let worker_cancel = cancel.clone();
    let (ready, received) = tokio::sync::oneshot::channel();
    let worker = tokio::task::spawn_blocking(move || {
        let mut lease = ReplActionLease::default();
        for method in [
            "list_windows",
            "list_apps",
            "inspect",
            "query",
            "check_permissions",
        ] {
            lease.enter(method, Some(&rt), &worker_cancel).unwrap();
        }
        assert!(lease.0.is_none());
        ready.send(()).unwrap();
        lease.enter("click", Some(&rt), &worker_cancel)
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), received)
        .await
        .unwrap()
        .unwrap();
    cancel.cancel();
    let result = worker.await.unwrap();
    assert_eq!(result.unwrap_err(), "cancelled");
    drop(busy);
}

pub struct ComputerTool {
    settings_path: Option<std::path::PathBuf>,
    name: &'static str,
}

pub(crate) fn tools_for(
    allowed: impl Fn(&str) -> bool,
    settings: &std::path::Path,
) -> Vec<Box<dyn AgentTool>> {
    COMPUTER_TOOL_NAMES
        .iter()
        .copied()
        .filter(|name| allowed(name))
        .map(|name| {
            Box::new(ComputerTool {
                name,
                settings_path: (crate::tools::computer_requires_screenshot(name)
                    || name == "cua_repl")
                    .then(|| settings.to_owned()),
            }) as Box<dyn AgentTool>
        })
        .collect()
}

/// 仅后台是用户设置的上限，不允许脚本用 mode 覆盖，整屏输入没有后台目标。
fn check_repl_input_mode(
    configured: crate::config::settings::ComputerUseInputMode,
    method: &str,
    requested: Option<&str>,
) -> Result<(), String> {
    use crate::config::settings::ComputerUseInputMode;
    let background_only = configured == ComputerUseInputMode::Background;
    let requested = requested.unwrap_or_default().trim().to_ascii_lowercase();
    let background = background_only || matches!(requested.as_str(), "background" | "bg");
    if (background_only && matches!(requested.as_str(), "foreground" | "fg"))
        || (background
            && (matches!(
                method,
                "screen_click"
                    | "screen_move_mouse"
                    | "screen_drag"
                    | "screen_scroll"
                    | "screen_type"
                    | "screen_hotkey"
            ) || method == "move_mouse"))
    {
        return Err("Foreground input is disabled in background mode. Use a window-targeted background action instead.".into());
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn background_repl_input_stays_window_scoped() {
    use crate::config::settings::ComputerUseInputMode::{Auto, Background};
    for method in [
        "move_mouse",
        "screen_click",
        "screen_drag",
        "screen_move_mouse",
        "screen_scroll",
        "screen_type",
        "screen_hotkey",
    ] {
        assert!(check_repl_input_mode(Background, method, None).is_err());
        assert!(check_repl_input_mode(Auto, method, Some("bg")).is_err());
        assert!(check_repl_input_mode(Auto, method, None).is_ok());
    }
    assert!(check_repl_input_mode(Background, "click", Some(" FG ")).is_err());
    assert!(check_repl_input_mode(Background, "click", None).is_ok());
    assert!(check_repl_input_mode(Background, "screen_screenshot", None).is_ok());
    assert!(check_repl_input_mode(Background, "wait_for_user", None).is_ok());
}

/// 将顶层行首的 `const ` / `let ` 改写为 `var `（仅在括号深度 0 且不在字符串/注释内），
/// 让 Windows 与 macOS 的 `cua_repl` 都支持跨轮次保留 `const app = await cua.getApp(...)`。
pub(super) fn prepare_repl_code(code: &str) -> String {
    let mut out = String::with_capacity(code.len() + 32);
    let mut depth: i32 = 0;
    let mut in_str: Option<char> = None;
    let mut in_line_comment = false;
    let mut in_block_comment = false;
    let mut line_start = true;
    let chars: Vec<char> = code.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();
        if in_line_comment {
            out.push(c);
            if c == '\n' {
                in_line_comment = false;
                line_start = true;
            }
            i += 1;
            continue;
        }
        if in_block_comment {
            out.push(c);
            if c == '*' && next == Some('/') {
                out.push('/');
                i += 2;
                in_block_comment = false;
            } else {
                i += 1;
            }
            continue;
        }
        if let Some(q) = in_str {
            out.push(c);
            if c == '\\' {
                if let Some(n) = next {
                    out.push(n);
                    i += 2;
                    continue;
                }
            } else if c == q {
                in_str = None;
            }
            i += 1;
            continue;
        }
        if c == '/' && next == Some('/') {
            out.push_str("//");
            in_line_comment = true;
            i += 2;
            continue;
        }
        if c == '/' && next == Some('*') {
            out.push_str("/*");
            in_block_comment = true;
            i += 2;
            continue;
        }
        if matches!(c, '\'' | '"' | '`') {
            in_str = Some(c);
            line_start = false;
            out.push(c);
            i += 1;
            continue;
        }
        if line_start && depth == 0 && (c == ' ' || c == '\t') {
            out.push(c);
            i += 1;
            continue;
        }
        if line_start && depth == 0 {
            let tail: String = chars[i..chars.len().min(i + 6)].iter().collect();
            if tail.starts_with("const ") {
                out.push_str("var ");
                i += 6;
                line_start = false;
                continue;
            }
            if tail.starts_with("let ") {
                out.push_str("var ");
                i += 4;
                line_start = false;
                continue;
            }
        }
        if c == '{' || c == '(' || c == '[' {
            depth += 1;
        } else if c == '}' || c == ')' || c == ']' {
            depth = (depth - 1).max(0);
        }
        if c == '\n' || c == ';' {
            line_start = true;
        } else if !c.is_whitespace() {
            line_start = false;
        }
        out.push(c);
        i += 1;
    }
    out
}

pub(crate) fn window_label_for_approval(tool_name: &str, args: &Value) -> Option<String> {
    if !crate::tools::is_computer_tool_name(tool_name)
        || matches!(
            tool_name,
            "computer_windows" | "computer_launch_app" | "cua_repl"
        )
    {
        return None;
    }
    let window = args.get("window").and_then(Value::as_str)?;
    if window.trim().is_empty() {
        None
    } else {
        native::window_label(window)
    }
}

pub(crate) fn window_process(window: &str) -> Option<String> {
    native::window_process(window)
}

pub(crate) fn frame_is_current(
    window: &str,
    expected: &str,
    intent: Option<uuid::Uuid>,
    size: [u32; 2],
) -> bool {
    native::frame_is_current(window, expected, intent, size)
}

pub(crate) fn forget_observation(intent: uuid::Uuid) {
    native::forget_observation(intent);
}

pub(crate) fn forget_intent(intent: uuid::Uuid) {
    native::forget_intent(intent);
}

/// 规划轮只发布一次同窗观察，后台采样不占用输入队列，发布时才与动作串行。
#[cfg(windows)]
pub(crate) async fn planning_frame(
    observer: std::sync::Arc<WindowObserver>,
    intent: uuid::Uuid,
    cancel: CancellationToken,
    has_image: bool,
) -> AppResult<Option<ToolExecutionOutput>> {
    let guard = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(AppError::Aborted),
        guard = DESKTOP_ACTION_LOCK.lock() => guard,
    };
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        observer.planning_frame(intent, &cancel, has_image)
    })
    .await
    .map_err(|e| AppError::Tool(format!("无法读取当前窗口画面：{e}")))?
    .map_err(AppError::Tool)
}

/// 只在核对期间占用桌面队列，不跨越用户等待时间。
pub(crate) async fn validate_approval_frame(
    args: &Value,
    expected: &str,
    intent: Option<uuid::Uuid>,
) -> Result<(), String> {
    let args = args.clone();
    let expected = expected.to_owned();
    let serial = DESKTOP_ACTION_LOCK.lock().await;
    tokio::task::spawn_blocking(move || {
        let _serial = serial;
        native::validate_approval_frame(&args, &expected, intent)
    })
    .await
    .map_err(|e| format!("无法核对审批截图：{e}"))?
}

fn definition_for(name: &'static str) -> ToolDefinition {
    let window =
        || json!({ "type": "string", "description": "Opaque token from `computer_windows`." });
    let (description, parameters) = match name {
        "cua_repl" => (
            "Persistent JavaScript REPL for Windows & macOS Computer Use (Codex-style `cua` global API). State persists across calls within the session. Supports top-level `await` and `console.log`. Key API: `await cua.checkPermissions()`, `await cua.openPermissionSettings('accessibility'|'screen')`, `await cua.listApps(query?)`, `await cua.launchApp(target, { args?, waitMs?, activate? })`, `await cua.openUrl(url)`, `await cua.listWindows({ includeMinimized?, query? })`, `await cua.getApp(tokenOrNameOrPid)` (or `{pid?,title?,process?}`; on AMBIGUOUS_WINDOW choose the exact window token), `await cua.getState()`, `await cua.getScreenScreenshot()`, `await cua.listBrowserTabs(port?)`, `await cua.openBrowserTab(url, port?)`, `await cua.activateBrowserTab(id, port?)`, `await cua.closeBrowserTab(id, port?)`, `await cua.screenClick(x, y, { button?, count?, coordSpace? })`, `await cua.screenDoubleClick(x, y, opts?)`, `await cua.screenRightClick(x, y, opts?)`, `await cua.screenMoveMouse(x, y, opts?)`, `await cua.screenDrag([x1, y1], [x2, y2], opts?)`, `await cua.screenScroll(x, y, deltaY, deltaX?, opts?)`, `await cua.screenType(text, { method? })`, `await cua.screenKey(key)`, `await cua.screenHotkey(keys)`, `await cua.readClipboard()`, `await cua.writeClipboard(text)`, `await cua.sleep(ms)`, `await cua.waitForUser(message)` (pause for QR/password/CAPTCHA/UAC/permission prompts). Screen coordinates auto-scale from the latest `getScreenScreenshot()` (works accurately on 2K/4K/dual monitors). App handle methods: `app.activate()`, `app.restore()`, `app.minimize()`, `app.maximize()`, `app.close()`, `app.refresh()`, `app.getAXState()`, `app.getScreenshot()`, `app.getState({ includeText?, includeScreenshot? })`, `app.getAXStateAndScreenshot()`, `app.query({ role?, name?, id?, text?, limit? })`, `app.click(target, { button?, count?, mode? })`, `app.doubleClick(target)`, `app.rightClick(target)`, `app.hover(target)`, `app.moveMouse(x, y)`, `app.drag(from, to, opts?)`, `app.scroll(target, deltaY, opts?)`, `app.typeText(text, target?, opts?)`, `app.setValue(target, value)`, `app.pressKey(key, opts?)`, `app.hotkey(keys, opts?)`, `app.waitFor(selector, { timeoutMs?, intervalMs?, stableMs? })`, `app.waitForAll([selector,...], opts?)` (1-16 unique matches in one scan, in order; wait for enabled:true or valueEquals:'literal' on a readable field, not text). After reflow use `await app.waitForAll([{control:field,valueEquals:wanted},{control:button,enabled:true}],{stableMs:250})` only for original wait results with canRelocate:true (same window, unique ID). Use the new objects; this only reads, never repeats input. Otherwise wait again by explicit selectors. `app.waitForWindowClose(timeoutMs?)`. Targets can be `[x, y]`, `{ x, y }`, a control object from `app.query(...)`, a selector `{ role?, name?, id?, text? }`, or numeric index from the last getAXState/getState. Selectors and waitFor require one match; exact:true matches whole strings. On AMBIGUOUS_TARGET inspect app.query() and choose explicitly; on STALE_TARGET read again. Use returned control objects directly, not copied coordinates. On Windows or macOS, query beyond a truncated overview with app.query(); a query index alone is not a target. snapshotTruncated:true marks partial candidates. INCOMPLETE_SNAPSHOT proves neither absence nor uniqueness; do not guess. On Windows prefer app.setValue(target, value) for fields, app.setChecked(target, true/false) for a desired checkbox state, and app.click(target) for buttons. Use app.selectOption(target, 'Exact label') for single-choice lists or supported comboboxes (role:'list' or 'combobox'); case and spaces matter. For an offscreen control in the Windows accessibility tree, use app.scrollIntoView(target) instead of guessing wheel steps. verified:true means at least partly in view, not clickable; refresh controls after scrolling. For Windows tree nodes use app.setExpanded({role:'treeitem',name:'Folder',exact:true}, true/false), then wait for the desired child after expanding; query results retain role:'row' with treeItem:true. setChecked, setExpanded, selectOption and scrollIntoView require auto/background controls, not coordinates. submitted:false with verified:true means already satisfied. Never use text entry as proof of selection. For a new exact status label use app.clickAndWait(target, 'Saved', {timeoutMs?,intervalMs?}) on Windows auto/background; statusObserved:true confirms the label, not task success. STATUS_ALREADY_PRESENT sends no click. Supported UIA patterns work without screenshots. Only verified:true confirms control state, not task success. After OUTCOME_UNKNOWN or READBACK_MISMATCH inspect the result, never blindly repeat. Screenshots returned by `getScreenshot()`/`getScreenScreenshot()`/`getState()` are automatically attached as images.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "code": { "type": "string", "minLength": 1, "description": "JavaScript code to execute in the persistent cua_repl context." },
                    "allowScreenshots": { "type": "boolean", "description": "Default false. Request separate user approval to capture images (including the whole screen) during this call only. Requires an active Computer Use task and a vision-capable model." },
                    "reset": { "type": "boolean", "description": "Optional: reset the persistent JS context before running code." },
                    "timeoutMs": { "type": "integer", "minimum": 1000, "maximum": 180000, "description": "Optional execution timeout in milliseconds (default 60000)." }
                },
                "required": ["code"]
            }),
        ),
        "computer_launch_app" => (
            "Launch or focus a Windows application by name (Chinese or English, e.g. 'CodeBuddy CN', 'WeGame', 'QQ', 'notepad'), Start Menu/Desktop shortcut, executable path, or http/https/ms-settings URL. Reuses and activates an already-running matching window when `args` is omitted. Returns resolved path and matching window tokens.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "app": { "type": "string", "minLength": 1, "description": "Application name, shortcut, executable path, or URL." },
                    "args": { "type": "string", "description": "Optional command-line arguments." },
                    "waitMs": { "type": "integer", "minimum": 0, "maximum": 15000, "description": "Optional wait time for a window to appear (default 1500)." },
                    "activate": { "type": "boolean", "description": "Bring matched window to foreground (default true)." }
                },
                "required": ["app"]
            }),
        ),
        "computer_activate_window" => (
            "Restore, focus/activate, minimize, maximize, close, move, or resize a selected Windows window.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "window": window(),
                    "action": { "type": "string", "enum": ["activate", "restore", "minimize", "maximize", "close", "move", "resize"] },
                    "x": { "type": "integer" },
                    "y": { "type": "integer" },
                    "width": { "type": "integer" },
                    "height": { "type": "integer" }
                },
                "required": ["window"]
            }),
        ),
        "computer_windows" => (
            "List visible Windows desktop windows. Returns opaque `window` tokens with process and title, bound to the window's process identity. The result may be saved to the session and sent to the active model.",
            json!({ "type": "object", "additionalProperties": false, "properties": {} }),
        ),
        "computer_observe" => (
            "Capture one selected window as an image (requires a vision-capable model). Coordinates match the returned screenshot. `frameSettled` is true when consecutive captured frames match or no new Windows.Graphics.Capture frame arrives for 150 ms; if changing frames continue through the 250 ms sample, the latest snapshot is returned with false. This is a visual hint, not proof that the app is ready. The result may be saved to the session and sent to the active model.",
            json!({
                "type": "object", "additionalProperties": false,
                "properties": { "window": window() },
                "required": ["window"]
            }),
        ),
        "computer_inspect" => (
            "Read the selected window's UI Automation tree and read-only controls. Each index/path applies only to this reading, never as an action target. Password values are omitted. The result may be saved to the session and sent to the active model.",
            json!({
                "type": "object", "additionalProperties": false,
                "properties": { "window": window() },
                "required": ["window"]
            }),
        ),
        "computer_click" => (
            "Click (x, y) in the selected window using pixels from the latest screenshot; does not move the global pointer.",
            json!({
                "type": "object", "additionalProperties": false,
                "properties": {
                    "window": window(),
                    "x": { "type": "integer", "minimum": 0 },
                    "y": { "type": "integer", "minimum": 0 }
                },
                "required": ["window", "x", "y"]
            }),
        ),
        "computer_type" => (
            "Type plain text into the selected window. No control characters. Use computer_key for Enter or Tab. Verify the result with computer_inspect or computer_observe.",
            json!({
                "type": "object", "additionalProperties": false,
                "properties": {
                    "window": window(),
                    "text": { "type": "string", "minLength": 1, "maxLength": 2000 }
                },
                "required": ["window", "text"]
            }),
        ),
        "computer_key" => (
            "Press a key or hotkey combo (e.g. 'enter', 'tab', 'ctrl+l', 'alt+tab', 'ctrl+shift+esc') in the selected window. Uses background messages for safe native single keys/ctrl+a/ctrl+z and foreground SendInput fallback when enabled.",
            json!({
                "type": "object", "additionalProperties": false,
                "properties": {
                    "window": window(),
                    "key": { "type": "string", "minLength": 1 }
                },
                "required": ["window", "key"]
            }),
        ),
        "computer_scroll" => (
            "Scroll at (x, y) in the latest computer_observe screenshot. Use 1 to 20 wheel notches, positive up or negative down.",
            json!({
                "type": "object", "additionalProperties": false,
                "properties": {
                    "window": window(),
                    "x": { "type": "integer", "minimum": 0 },
                    "y": { "type": "integer", "minimum": 0 },
                    "delta": { "type": "integer", "minimum": -20, "maximum": 20 }
                },
                "required": ["window", "x", "y", "delta"]
            }),
        ),
        "computer_drag" => (
            "Drag within one control in the selected window from (x, y) to (toX, toY) using pixels from the latest computer_observe screenshot. Does not move the global pointer; cross-control, cross-window and file drags are not supported.",
            json!({
                "type": "object", "additionalProperties": false,
                "properties": {
                    "window": window(),
                    "x": { "type": "integer", "minimum": 0 },
                    "y": { "type": "integer", "minimum": 0 },
                    "toX": { "type": "integer", "minimum": 0 },
                    "toY": { "type": "integer", "minimum": 0 }
                },
                "required": ["window", "x", "y", "toX", "toY"]
            }),
        ),
        _ => unreachable!("unknown computer tool name"),
    };
    ToolDefinition {
        name: name.to_string(),
        description: description.to_string(),
        parameters,
    }
}

fn check_screenshot_permission(path: Option<&std::path::Path>) -> Result<(), String> {
    if let Some(path) = path {
        if !crate::config::settings::load_settings(path)
            .is_ok_and(|s| s.allows_computer_screenshots())
        {
            return Err("Window screenshot permission is no longer available.".into());
        }
    }
    Ok(())
}

#[async_trait]
impl AgentTool for ComputerTool {
    fn definition(&self) -> ToolDefinition {
        definition_for(self.name)
    }

    async fn execute(
        &self,
        args: Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }
        if self.name == "cua_repl" {
            let code = args
                .get("code")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let reset = args.get("reset").and_then(Value::as_bool).unwrap_or(false);
            let timeout_ms = args
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(60_000)
                .clamp(1_000, 180_000);
            let mut ctx = ctx.clone();
            ctx.computer_allow_screenshots &= args["allowScreenshots"].as_bool() == Some(true);
            if ctx.computer_allow_screenshots {
                if let Err(error) = check_screenshot_permission(self.settings_path.as_deref()) {
                    return Ok(ToolExecutionOutput::error(error));
                }
            }
            return native::repl::execute_repl(&code, reset, timeout_ms, &ctx, cancel).await;
        }
        #[cfg(all(test, windows))]
        if !matches!(self.name, "computer_windows" | "computer_launch_app") {
            if let Some(fixture) = &ctx.computer_fixture {
                let window = args["window"].as_str().unwrap_or_default();
                if let Err(error) = fixture.validate_window(window) {
                    return Ok(ToolExecutionOutput::error(error));
                }
            }
        }
        if args.get("observationId").is_some() {
            return Ok(ToolExecutionOutput::error(
                "computer tools do not accept observationId; the host binds computer_click, computer_drag and computer_scroll to the latest computer_observe screenshot. Remove observationId and call computer_observe again if the screenshot is stale.",
            ));
        }
        if crate::tools::computer_requires_screenshot(self.name) && !ctx.supports_image {
            return Ok(ToolExecutionOutput::error(
                "computer_observe, computer_click, computer_drag and computer_scroll require a vision-capable model. Use `computer_inspect` to read the window's control tree, or switch to a vision-capable model.",
            ));
        }

        let serial = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(AppError::Aborted),
            guard = DESKTOP_ACTION_LOCK.lock() => guard,
        };
        if cancel.is_cancelled() {
            return Err(AppError::Aborted);
        }

        let name = self.name;
        #[cfg(windows)]
        let task_cancel = ctx.computer_observer.as_ref().map_or_else(
            || cancel.clone(),
            |observer| observer.cancel_token().clone(),
        );
        #[cfg(target_os = "macos")]
        let task_cancel = cancel.clone();
        let submitted = ctx.computer_submitted.clone();
        let intent = ctx.computer_intent;
        let expected_observation = ctx.computer_observation_id.clone();
        let settings_path = self.settings_path.clone();
        #[cfg(all(test, windows))]
        let fixture = ctx.computer_fixture.clone();
        #[cfg(windows)]
        let observer = ctx.computer_observer.clone();
        #[cfg(not(windows))]
        let observer: Option<()> = None;
        #[cfg(windows)]
        let auto_inspect = ctx.computer_auto_inspect;
        #[cfg(not(windows))]
        let auto_inspect = false;
        let input_mode = ctx.computer_input_mode;
        let emergency_hotkey = ctx.computer_emergency_hotkey.clone();
        let relax_landing = ctx.computer_allow_all_apps
            || input_mode != crate::config::settings::ComputerUseInputMode::Background;
        let joined = tokio::task::spawn_blocking(move || -> Result<_, String> {
            // Keep the guard inside the blocking task so dropping this future cannot let
            // another desktop call overlap a native action that is still running.
            let _serial = serial;
            // 等待审批或桌面队列期间可能撤权；复查画面后在提交点再核对。
            check_screenshot_permission(settings_path.as_deref())?;
            #[cfg(all(test, windows))]
            if let ("computer_windows", Some(fixture)) = (name, fixture) {
                return fixture.list_windows();
            }
            #[cfg(windows)]
            if name == "computer_observe" {
                if let Some(observer) = &observer {
                    let mut output = observer.observe(
                        args["window"].as_str().unwrap_or_default(),
                        intent.ok_or("Missing desktop intent")?,
                        &task_cancel,
                    )?;
                    if let Some(label) = window_label_for_approval(name, &args) {
                        output.details.get_or_insert_with(|| json!({}))["windowLabel"] =
                            json!(label);
                    }
                    return Ok(output);
                }
            }
            let input = matches!(
                name,
                "computer_click"
                    | "computer_type"
                    | "computer_key"
                    | "computer_scroll"
                    | "computer_drag"
            );
            let submitted_for_observer = submitted.clone();
            let mut dispatch = native::InputDispatch::new(task_cancel.clone(), submitted, intent)
                .with_mode(input_mode, relax_landing)
                .with_emergency_hotkey(emergency_hotkey);
            #[cfg(windows)]
            if let Some(observer) = observer.as_ref().filter(|_| input) {
                dispatch.bind_observer(observer.clone());
            }
            if matches!(name, "computer_click" | "computer_scroll" | "computer_drag") {
                let expected = expected_observation.as_deref().ok_or(native::STALE_FRAME)?;
                dispatch.bind_landing(&args, expected, settings_path)?;
            }
            let result = native::dispatch(name, &args, &dispatch);
            #[cfg(windows)]
            if input
                && submitted_for_observer
                    .is_some_and(|submitted| submitted.load(std::sync::atomic::Ordering::Acquire))
            {
                if let Some(observer) = &observer {
                    observer.note_input();
                }
            }
            #[cfg(not(windows))]
            let _ = (submitted_for_observer, observer, input);
            let mut output = result?;
            #[cfg(windows)]
            if auto_inspect && input && !output.is_error {
                if let (Some(observer), Some(intent)) = (&observer, intent) {
                    let window = args["window"].as_str().unwrap_or_default();
                    if let Ok(read) = observer.inspect(window, intent, &task_cancel) {
                        if let Some(data) = read.content.iter().find_map(|part| match part {
                            crate::llm::ToolResultContentPart::Text { text } => {
                                serde_json::from_str::<Value>(text).ok()
                            }
                            _ => None,
                        }) {
                            output.details.get_or_insert_with(|| json!({}))["desktopRead"] = json!({
                                "source": "host", "toolName": "computer_inspect", "data": data,
                            });
                        }
                    }
                }
            }
            #[cfg(not(windows))]
            let _ = auto_inspect;
            if let Some(label) = window_label_for_approval(name, &args) {
                output.details.get_or_insert_with(|| json!({}))["windowLabel"] = json!(label);
            }
            Ok(output)
        })
        .await;
        match joined {
            Ok(Ok(output)) => Ok(output),
            Ok(Err(message)) => {
                if cancel.is_cancelled() {
                    Err(AppError::Aborted)
                } else {
                    Ok(ToolExecutionOutput::error(message))
                }
            }
            Err(join_error) => {
                if cancel.is_cancelled() {
                    Err(AppError::Aborted)
                } else {
                    Err(AppError::Tool(format!(
                        "Desktop tool task failed: {join_error}"
                    )))
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_ctx(supports_image: bool) -> ToolContext {
        ToolContext {
            supports_image,
            ..Default::default()
        }
    }

    #[test]
    fn definitions_cover_every_desktop_tool_with_closed_schemas() {
        let defs: Vec<ToolDefinition> = tools_for(|_| true, std::path::Path::new("."))
            .iter()
            .map(|tool| tool.definition())
            .collect();
        assert_eq!(defs.len(), COMPUTER_TOOL_NAMES.len());
        for def in defs {
            assert_eq!(def.parameters["type"], "object");
            assert_eq!(def.parameters["additionalProperties"], false);
            if !matches!(
                def.name.as_str(),
                "computer_windows" | "computer_launch_app" | "cua_repl"
            ) {
                assert_eq!(def.parameters["required"][0], "window");
            }
        }
    }

    #[test]
    fn invalid_window_has_no_trusted_approval_label() {
        assert!(window_label_for_approval("read", &json!({ "window": "x" })).is_none());
        assert!(window_label_for_approval("computer_observe", &json!({})).is_none());
        assert!(window_label_for_approval("computer_observe", &json!({ "window": "" })).is_none());
    }

    fn action_args(name: &str, observation_id: Option<&str>) -> Value {
        let mut args = match name {
            "computer_drag" => json!({
                "window": "missing-token", "x": 0, "y": 0, "toX": 10, "toY": 10
            }),
            "computer_scroll" => json!({
                "window": "missing-token", "x": 0, "y": 0, "delta": 1
            }),
            _ => json!({ "window": "missing-token", "x": 0, "y": 0 }),
        };
        if let Some(id) = observation_id {
            args["observationId"] = json!(id);
        }
        args
    }

    #[tokio::test]
    async fn coordinates_cannot_use_a_model_supplied_observation() {
        for name in ["computer_click", "computer_scroll", "computer_drag"] {
            let output = ComputerTool {
                name,
                settings_path: None,
            }
            .execute(
                action_args(name, Some("fake")),
                &test_ctx(true),
                CancellationToken::new(),
            )
            .await
            .unwrap();
            assert!(output.is_error);
            assert!(matches!(
                output.content.first(),
                Some(crate::llm::ToolResultContentPart::Text { text }) if text.contains("computer_observe again")
            ));
        }
    }

    #[tokio::test]
    async fn model_supplied_observation_id_is_refused_even_with_host_frame() {
        for name in ["computer_click", "computer_scroll", "computer_drag"] {
            let output = ComputerTool {
                name,
                settings_path: None,
            }
            .execute(
                action_args(name, Some("host-current")),
                &ToolContext {
                    computer_observation_id: Some("host-current".into()),
                    ..test_ctx(true)
                },
                CancellationToken::new(),
            )
            .await
            .unwrap();
            assert!(output.is_error);
            assert!(matches!(
                output.content.first(),
                Some(crate::llm::ToolResultContentPart::Text { text }) if text.contains("observationId")
            ));
        }
    }

    #[tokio::test]
    async fn screenshot_revoked_while_queued_never_reaches_capture() {
        let path = std::env::temp_dir().join(format!("pragent-{}.json", uuid::Uuid::new_v4()));
        let tools = tools_for(|name| name == "computer_observe", &path);
        let busy = DESKTOP_ACTION_LOCK.lock().await;
        let ctx = test_ctx(true);
        let mut pending =
            tools[0].execute(json!({"window":"fixture"}), &ctx, CancellationToken::new());
        tokio::select! {
            biased;
            _ = &mut pending => panic!("desktop lock bypassed"),
            _ = tokio::task::yield_now() => {}
        }
        std::fs::write(&path, r#"{"computerUse":{"screenshots":"never"}}"#).unwrap();
        drop(busy);
        let out = pending.await.unwrap();
        std::fs::remove_file(path).unwrap();
        assert!(out.is_error);
        assert!(
            matches!(out.content.first(), Some(crate::llm::ToolResultContentPart::Text { text }) if text.contains("permission"))
        );
    }

    #[tokio::test]
    async fn correction_cancels_queued_input_before_desktop_dispatch() {
        let _busy = DESKTOP_ACTION_LOCK.lock().await;
        let run = CancellationToken::new();
        let intent = run.child_token();
        let ctx = ToolContext {
            computer_submitted: Some(Default::default()),
            ..test_ctx(true)
        };
        let tool = ComputerTool {
            settings_path: None,
            name: "computer_key",
        };
        let mut pending = tool.execute(
            json!({"window":"fixture", "key":"enter"}),
            &ctx,
            intent.clone(),
        );
        tokio::select! {
            biased;
            _ = &mut pending => panic!("desktop lock bypassed"),
            _ = tokio::task::yield_now() => {}
        }
        intent.cancel();
        assert!(matches!(pending.await, Err(AppError::Aborted)));
        assert!(!run.is_cancelled());
        assert!(!ctx
            .computer_submitted
            .unwrap()
            .load(std::sync::atomic::Ordering::Acquire));
    }

    #[tokio::test]
    async fn drag_requires_host_bound_screenshot_before_dispatch() {
        let output = ComputerTool {
            settings_path: None,
            name: "computer_drag",
        }
        .execute(
            action_args("computer_drag", None),
            &test_ctx(true),
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert!(output.is_error);
        assert!(matches!(
            output.content.first(),
            Some(crate::llm::ToolResultContentPart::Text { text })
                if text.contains("Missing or changed screenshot")
                    && text.contains("dragging")
        ));
    }

    #[test]
    fn drag_and_combo_key_schemas_are_closed_and_complete() {
        let drag = definition_for("computer_drag");
        assert_eq!(drag.parameters["additionalProperties"], false);
        assert_eq!(
            drag.parameters["required"],
            json!(["window", "x", "y", "toX", "toY"])
        );
        for field in ["x", "y", "toX", "toY"] {
            assert_eq!(drag.parameters["properties"][field]["type"], "integer");
            assert_eq!(drag.parameters["properties"][field]["minimum"], 0);
        }
        let key = definition_for("computer_key");
        assert_eq!(key.parameters["properties"]["key"]["type"], "string");
        assert_eq!(key.parameters["properties"]["key"]["minLength"], 1);
    }

    #[test]
    fn screen_point_scaling_maps_4k_and_dual_monitors_accurately() {
        let obs4k = ScreenObs {
            width: 1920,
            height: 1080,
            bounds: [0, 0, 3840, 2160],
        };
        assert_eq!(scale_screen_point(Some(obs4k), 0, 0, "auto"), (1, 1));
        assert_eq!(
            scale_screen_point(Some(obs4k), 960, 540, "auto"),
            (1921, 1081)
        );
        assert_eq!(
            scale_screen_point(Some(obs4k), 1919, 1079, "auto"),
            (3839, 2159)
        );
        assert_eq!(
            scale_screen_point(Some(obs4k), 500, 300, "physical"),
            (500, 300)
        );
        let dual = ScreenObs {
            width: 1920,
            height: 540,
            bounds: [-1920, 0, 3840, 1080],
        };
        assert_eq!(scale_screen_point(Some(dual), 0, 0, "auto"), (-1919, 1));
        assert_eq!(scale_screen_point(Some(dual), 960, 270, "auto"), (1, 541));
        assert_eq!(scale_screen_point(None, 250, 350, "auto"), (250, 350));
    }

    #[tokio::test]
    async fn text_only_models_are_rejected_before_capturing() {
        for (name, args) in [
            ("computer_observe", json!({ "window": "missing-token" })),
            (
                "computer_click",
                json!({ "window": "missing-token", "x": 0, "y": 0 }),
            ),
            (
                "computer_scroll",
                json!({ "window": "missing-token", "x": 0, "y": 0, "delta": 1 }),
            ),
            (
                "computer_drag",
                json!({ "window": "missing-token", "x": 0, "y": 0, "toX": 10, "toY": 10 }),
            ),
        ] {
            let out = ComputerTool {
                name,
                settings_path: None,
            }
            .execute(
                args,
                &ToolContext {
                    computer_observation_id: Some("host-current".into()),
                    ..test_ctx(false)
                },
                CancellationToken::new(),
            )
            .await
            .unwrap();
            assert!(out.is_error, "{name} must be rejected for text-only models");
            assert!(matches!(
                out.content.first(),
                Some(crate::llm::ToolResultContentPart::Text { text })
                    if text.contains("vision-capable") && text.contains("computer_inspect")
            ));
        }
    }
}
