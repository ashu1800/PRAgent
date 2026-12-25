//! 持久化 JS REPL（`cua_repl`）：对齐 Codex 的 `cua_repl` / `@oai/sky` 工作流，
//! 内嵌 QuickJS（`rquickjs`），零外部 Node.js 依赖，支持：
//! - 跨轮次持久化会话变量与 `app` 句柄（自动提升顶层 `const`/`let` 为可跨轮保留的绑定）
//! - 顶层 `await`、`console.log/warn/error` 输出采集
//! - 内存上限（64 MB）、栈上限（1 MB）、`CancellationToken` 与超时即时中断死循环
//! - 完整 `cua` 全局对象 + `AppHandle` 句柄 + 弹性截图附加 + `waitForUser` 登录交还

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use rquickjs::{Context, Function, Promise, Runtime, Value as JsValue};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::config::settings::ComputerUseInputMode;
use crate::error::{AppError, AppResult};
use crate::llm::ToolResultContentPart;
use crate::tools::{ComputerHandoff, ToolContext, ToolExecutionOutput};

use super::{apps, foreground, window};

const MAX_IMAGES_PER_EVAL: usize = 3;
const REPL_MEMORY_LIMIT: usize = 64 * 1024 * 1024;
const REPL_STACK_LIMIT: usize = 1024 * 1024;
const MAX_OUTPUT_CHARS: usize = 32 * 1024;

const CUA_PRELUDE: &str = include_str!("../repl_prelude.js");

struct CallEnv {
    intent: Uuid,
    input_mode: ComputerUseInputMode,
    allow_screenshots: bool,
    supports_image: bool,
    cancel: CancellationToken,
    deadline: Instant,
    handoff: Option<Arc<dyn ComputerHandoff>>,
    rt_handle: Option<tokio::runtime::Handle>,
    images: Vec<(String, String)>,
    last_screen: Option<crate::tools::computer::ScreenObs>,
    action_lease: crate::tools::computer::ReplActionLease,
    emergency_hotkey: Option<String>,
    estop: Option<foreground::EmergencyStopGuard>,
    pill: Option<foreground::IndicatorGuard>,
}

impl Drop for CallEnv {
    fn drop(&mut self) {
        self.release_foreground_guards();
    }
}

impl CallEnv {
    fn stopped(&self) -> bool {
        self.cancel.is_cancelled() || Instant::now() >= self.deadline
    }

    fn ensure_foreground_guards(&mut self, label: &str) {
        if self.estop.is_none() {
            let hotkey = self.emergency_hotkey.as_deref();
            self.estop = Some(foreground::EmergencyStopGuard::start(
                self.cancel.clone(),
                hotkey,
            ));
            self.pill = Some(foreground::IndicatorGuard::show(label, hotkey));
            foreground::set_guards_held(true);
        }
    }

    fn release_foreground_guards(&mut self) {
        foreground::set_guards_held(false);
        self.pill = None;
        self.estop = None;
    }

    fn resolve_screen_xy(
        &self,
        params: &Value,
        x_key: &str,
        y_key: &str,
    ) -> Result<(i32, i32), String> {
        let x = params[x_key]
            .as_i64()
            .ok_or_else(|| format!("needs numeric {x_key}"))? as i32;
        let y = params[y_key]
            .as_i64()
            .ok_or_else(|| format!("needs numeric {y_key}"))? as i32;
        let space = params["coordSpace"].as_str().unwrap_or("auto");
        Ok(crate::tools::computer::scale_screen_point(
            self.last_screen,
            x,
            y,
            space,
        ))
    }

    fn push_image(&mut self, label: String, jpeg: &[u8]) -> usize {
        if self.images.len() >= MAX_IMAGES_PER_EVAL {
            self.images.remove(0);
        }
        self.images.push((label, BASE64.encode(jpeg)));
        self.images.len() - 1
    }

    fn require_screenshot_allowed(&self) -> Result<(), String> {
        if !self.supports_image {
            return Err(
                "Current model does not support image input; use app.getAXState() / app.query() or switch to a vision-capable model."
                    .into(),
            );
        }
        if !self.allow_screenshots {
            return Err("Window screenshot permission is disabled in settings.".into());
        }
        Ok(())
    }

    fn effective_mode(&self, requested: Option<&str>) -> ComputerUseInputMode {
        match requested
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "foreground" | "fg" => ComputerUseInputMode::Foreground,
            "background" | "bg" => ComputerUseInputMode::Background,
            "auto" if self.input_mode != ComputerUseInputMode::Background => {
                ComputerUseInputMode::Auto
            }
            _ => self.input_mode,
        }
    }
}

struct EvalRequest {
    code: String,
    timeout_ms: u64,
    env: CallEnv,
    interrupt: Arc<AtomicBool>,
    reply: Sender<EvalResponse>,
}

struct EvalResponse {
    output: Result<String, String>,
    images: Vec<(String, String)>,
}

type ActiveInterrupt = Arc<Mutex<Option<(Arc<AtomicBool>, Instant)>>>;

struct ReplWorker {
    tx: Sender<EvalRequest>,
    active_interrupt: ActiveInterrupt,
}

static SESSIONS: OnceLock<Mutex<HashMap<String, ReplWorker>>> = OnceLock::new();

fn sessions() -> &'static Mutex<HashMap<String, ReplWorker>> {
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn spawn_worker() -> Result<ReplWorker, String> {
    let (tx, rx): (Sender<EvalRequest>, Receiver<EvalRequest>) = mpsc::channel();
    let active_interrupt: ActiveInterrupt = Arc::new(Mutex::new(None));
    let interrupt_ref = active_interrupt.clone();
    let thread_interrupt = active_interrupt.clone();
    let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();

    thread::Builder::new()
        .name("pragent-cua-repl".into())
        .spawn(move || {
            let rt = match Runtime::new() {
                Ok(rt) => rt,
                Err(e) => {
                    let _ = ready_tx.send(Err(format!("Failed to initialize QuickJS: {e}")));
                    return;
                }
            };
            rt.set_memory_limit(REPL_MEMORY_LIMIT);
            rt.set_max_stack_size(REPL_STACK_LIMIT);
            rt.set_interrupt_handler(Some(Box::new(move || {
                let guard = interrupt_ref.lock().unwrap_or_else(|p| p.into_inner());
                guard.as_ref().is_some_and(|(flag, deadline)| {
                    flag.load(Ordering::Acquire) || Instant::now() >= *deadline
                })
            })));
            let ctx = match Context::full(&rt) {
                Ok(ctx) => ctx,
                Err(e) => {
                    let _ = ready_tx.send(Err(format!("Failed to create QuickJS context: {e}")));
                    return;
                }
            };
            let shared_env: Rc<RefCell<Option<CallEnv>>> = Rc::new(RefCell::new(None));
            let env_for_rpc = shared_env.clone();
            let init_res = ctx.with(|c| -> Result<(), String> {
                let globals = c.globals();
                let rpc_fn = Function::new(
                    c.clone(),
                    move |method: String, params_json: String| -> String {
                        let mut env_slot = env_for_rpc.borrow_mut();
                        let Some(env) = env_slot.as_mut() else {
                            return json!({ "ok": false, "error": "cua_repl host env missing" })
                                .to_string();
                        };
                        if env.cancel.is_cancelled() {
                            return json!({ "ok": false, "error": "cancelled" }).to_string();
                        }
                        let params: Value =
                            serde_json::from_str(&params_json).unwrap_or(Value::Null);
                        let res = window::with_thread_dpi(|| dispatch_rpc(env, &method, &params));
                        match res {
                            Ok(data) => json!({ "ok": true, "data": data }).to_string(),
                            Err(err) => json!({ "ok": false, "error": err }).to_string(),
                        }
                    },
                )
                .map_err(|e| e.to_string())?;
                globals
                    .set("__cua_rpc", rpc_fn)
                    .map_err(|e| e.to_string())?;
                let _: JsValue = c.eval(CUA_PRELUDE).map_err(|e| e.to_string())?;
                Ok(())
            });
            if let Err(e) = init_res {
                let _ = ready_tx.send(Err(e));
                return;
            }
            let _ = ready_tx.send(Ok(()));

            while let Ok(mut req) = rx.recv() {
                let deadline = Instant::now() + Duration::from_millis(req.timeout_ms);
                req.env.deadline = deadline;
                {
                    let mut guard = thread_interrupt.lock().unwrap_or_else(|p| p.into_inner());
                    *guard = Some((req.interrupt.clone(), deadline));
                }
                *shared_env.borrow_mut() = Some(req.env);

                let prepared = crate::tools::computer::prepare_repl_code(&req.code);
                let eval_out = ctx.with(|c| -> Result<String, String> {
                    let _: JsValue = c
                        .eval("globalThis.__cua_logs = [];")
                        .map_err(|e| e.to_string())?;
                    let map_err = |err: rquickjs::Error| -> String {
                        if req.interrupt.load(Ordering::Acquire) || Instant::now() >= deadline {
                            format!(
                                "cua_repl execution interrupted or timed out after {}ms",
                                req.timeout_ms
                            )
                        } else {
                            format_js_err(&c, err)
                        }
                    };
                    let promise: Promise = c.eval_promise(prepared).map_err(map_err)?;
                    let result: Value = match promise.finish::<JsValue>() {
                        Ok(val) => {
                            let globals = c.globals();
                            let ser: Function =
                                globals.get("__cua_serialize").map_err(|e| e.to_string())?;
                            let s: String = ser.call((val,)).map_err(|e| e.to_string())?;
                            json!(s)
                        }
                        Err(err) => return Err(map_err(err)),
                    };
                    let logs_json: String = c
                        .eval("JSON.stringify(globalThis.__cua_logs || [])")
                        .unwrap_or_else(|_| "[]".into());
                    let logs: Vec<String> = serde_json::from_str(&logs_json).unwrap_or_default();
                    let mut sections = Vec::new();
                    if !logs.is_empty() {
                        sections.push(format!("Console:\n{}", logs.join("\n")));
                    }
                    let rendered = result.as_str().unwrap_or("undefined");
                    if rendered != "undefined" || sections.is_empty() {
                        sections.push(format!("Result:\n{rendered}"));
                    }
                    let mut combined = sections.join("\n\n");
                    if combined.chars().count() > MAX_OUTPUT_CHARS {
                        combined = combined.chars().take(MAX_OUTPUT_CHARS).collect::<String>()
                            + "\n… (output truncated)";
                    }
                    Ok(combined)
                });

                let images = shared_env
                    .borrow_mut()
                    .take()
                    .map(|mut e| {
                        e.release_foreground_guards();
                        std::mem::take(&mut e.images)
                    })
                    .unwrap_or_default();
                {
                    let mut guard = thread_interrupt.lock().unwrap_or_else(|p| p.into_inner());
                    *guard = None;
                }
                let _ = req.reply.send(EvalResponse {
                    output: eval_out,
                    images,
                });
            }
        })
        .map_err(|e| format!("Failed to spawn cua_repl thread: {e}"))?;

    ready_rx
        .recv()
        .map_err(|_| "cua_repl thread exited during startup".to_string())??;
    Ok(ReplWorker {
        tx,
        active_interrupt,
    })
}

fn format_js_err<'js>(ctx: &rquickjs::Ctx<'js>, err: rquickjs::Error) -> String {
    if matches!(err, rquickjs::Error::Exception) {
        let exc = ctx.catch();
        let ser = ctx
            .globals()
            .get::<_, Function>("__cua_serialize")
            .ok()
            .and_then(|f| f.call::<_, String>((exc,)).ok());
        if let Some(msg) = ser {
            return msg;
        }
    }
    err.to_string()
}

/// 生成紧凑的单行控件摘要（借鉴 Windows-MCP / ARIA Snapshot），减少 `cua_repl` 返回的冗余 JSON token。
fn format_ax_summary(controls: &[Value]) -> String {
    let mut lines = Vec::with_capacity(controls.len().min(200));
    for c in controls {
        if c["secure"] == true {
            continue;
        }
        let role = c["role"].as_str().unwrap_or("control");
        let name = c["name"].as_str().unwrap_or_default().trim();
        let id = c["id"].as_str().unwrap_or_default().trim();
        let value = c["value"].as_str().unwrap_or_default().trim();
        if role == "group" && name.is_empty() && id.is_empty() && value.is_empty() {
            continue;
        }
        let idx = c["index"].as_u64().unwrap_or(0);
        let mut line = format!("[{idx}] {role}");
        if !name.is_empty() {
            let clipped: String = name.chars().take(60).collect();
            line.push_str(&format!(" \"{clipped}\""));
        }
        if !id.is_empty() {
            line.push_str(&format!(" id={id}"));
        }
        if !value.is_empty() {
            let clipped: String = value.chars().take(40).collect();
            line.push_str(&format!(" val=\"{clipped}\""));
        }
        if c["editable"] == true {
            line.push_str(" [editable]");
        }
        if c["enabled"] == false {
            line.push_str(" [disabled]");
        }
        if let Some(b) = c["bounds"].as_object() {
            if let (Some(x), Some(y), Some(w), Some(h)) = (
                b.get("x").and_then(Value::as_i64),
                b.get("y").and_then(Value::as_i64),
                b.get("width").and_then(Value::as_i64),
                b.get("height").and_then(Value::as_i64),
            ) {
                line.push_str(&format!(" ({x},{y},{w}x{h})"));
            }
        }
        lines.push(line);
        if lines.len() >= 200 {
            break;
        }
    }
    lines.join("\n")
}

fn inspect_for_repl(env: &CallEnv, params: &Value) -> Result<Value, String> {
    let token = super::require_window(params)?;
    let mut payload = super::inspect_window_value(&token, Some(env.intent))?;
    if let Some(obj) = payload.as_object_mut() {
        // 移除与 `controls` 重复的嵌套 `nodes`，避免 `cua_repl` 输出体积翻倍被截断。
        obj.remove("nodes");
        if let Some(controls) = obj.get("controls").and_then(Value::as_array) {
            let summary = format_ax_summary(controls);
            if !summary.is_empty() {
                obj.insert("summary".into(), json!(summary));
            }
        }
    }
    Ok(payload)
}

fn dispatch_rpc(env: &mut CallEnv, method: &str, params: &Value) -> Result<Value, String> {
    if env.stopped() {
        return Err("cancelled or timed out".into());
    }
    crate::tools::computer::check_repl_input_mode(env.input_mode, method, params["mode"].as_str())?;
    env.action_lease
        .enter(method, env.rt_handle.as_ref(), &env.cancel)?;
    if env.stopped() {
        return Err("cancelled or timed out".into());
    }
    // 只在输入锁内选择原生目标。只有未发出任何输入且缺少对应模式时才允许坐标路径。
    let mode = env.effective_mode(params["mode"].as_str());
    let fallback = match super::uia::semantic::attempt(
        method,
        params,
        mode,
        env.intent,
        &env.cancel,
        env.deadline,
    )? {
        super::uia::semantic::Attempt::Done(receipt) => return Ok(receipt),
        super::uia::semantic::Attempt::Coordinates(snapshot) => snapshot,
    };
    let resolved = crate::tools::computer::targets::prepare(method, params, || match fallback {
        Some(snapshot) => Ok(snapshot),
        None => super::uia::semantic::controls(
            params,
            env.intent,
            &env.cancel,
            super::uia::View::Action(params),
        ),
    })?;
    let params = resolved.as_ref();
    if env.stopped() {
        return Err("cancelled or timed out".into());
    }
    match method {
        "check_permissions" => Ok(json!({
            "platform": "windows",
            "accessibility": true,
            "screenRecording": true,
            "granted": true,
        })),
        "open_permission_settings" => Ok(json!({
            "opened": false,
            "platform": "windows",
        })),
        "sleep" => {
            let ms = params["ms"].as_u64().unwrap_or(0).min(30_000);
            let deadline = Instant::now() + Duration::from_millis(ms);
            while Instant::now() < deadline {
                if env.stopped() {
                    return Err("cancelled or timed out".into());
                }
                let slice = deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(50));
                thread::sleep(slice);
            }
            Ok(json!(true))
        }
        "list_apps" => {
            let query = params["query"].as_str();
            Ok(apps::list_apps(query))
        }
        "launch_app" => {
            let target = params["app"].as_str().unwrap_or_default();
            let args = params["args"].as_str();
            let wait_ms = params["waitMs"]
                .as_u64()
                .unwrap_or_else(apps::default_launch_wait_ms);
            let activate = params["activate"].as_bool().unwrap_or(true);
            let (resolved, matched) = apps::launch_app(target, args, wait_ms, activate)?;
            let windows = super::register_matched_windows(matched);
            Ok(json!({
                "launched": true,
                "target": target,
                "resolvedPath": resolved,
                "windows": windows,
            }))
        }
        "open_url" => apps::open_url(params["url"].as_str().unwrap_or_default()),
        "list_windows" => {
            let include_minimized = params["includeMinimized"].as_bool().unwrap_or(true);
            let query = params["query"].as_str();
            super::list_windows_data(include_minimized, query)
        }
        "get_app" => {
            let (token, target) = super::resolve_window_token(&params["identifier"])?;
            let b = &target.bounds;
            Ok(json!({
                "supportsSetExpanded": true,
                "supportsScrollIntoView": true,
                "supportsSelectOption": true,
                "supportsSetChecked": true,
                "supportsClickAndWait": true,
                "window": token,
                "title": target.title,
                "process": target.process,
                "pid": target.pid,
                "minimized": target.minimized,
                "foreground": target.foreground,
                "bounds": { "x": b[0], "y": b[1], "width": b[2], "height": b[3] },
            }))
        }
        "window_info" => {
            let token = super::require_window(params)?;
            let entry = super::get_entry(&token)?;
            let raw = window::validate_identity(&entry.target)?;
            let [l, t, r, bt] = raw.bounds;
            Ok(json!({
                "window": token,
                "title": raw.title,
                "process": entry.target.process,
                "pid": entry.target.pid,
                "minimized": raw.iconic,
                "foreground": unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() }.0 as isize == entry.target.hwnd,
                "bounds": { "x": l, "y": t, "width": (r - l).max(0), "height": (bt - t).max(0) },
            }))
        }
        "window_action" => {
            let token = super::require_window(params)?;
            let action = params["action"].as_str().unwrap_or("activate");
            let entry = super::get_entry(&token)?;
            let state = window::window_action(&entry.target, action, None)?;
            let mut out = json!({ "window": token, "action": action, "ok": true });
            if let Some(s) = state {
                out["bounds"] = json!({
                    "x": s.bounds[0],
                    "y": s.bounds[1],
                    "width": s.bounds[2],
                    "height": s.bounds[3],
                });
            }
            Ok(out)
        }
        "get_state" => {
            let data = super::list_windows_data(true, None)?;
            let [vx, vy, vw, vh] = foreground::virtual_screen_bounds();
            let fg = data["windows"]
                .as_array()
                .and_then(|ws| ws.iter().find(|w| w["foreground"] == true))
                .cloned();
            Ok(json!({
                "inputMode": env.input_mode,
                "screen": { "x": vx, "y": vy, "width": vw, "height": vh },
                "activeWindow": fg,
                "windows": data["windows"],
            }))
        }
        "inspect" => inspect_for_repl(env, params),
        "query" => crate::tools::computer::targets::run_query(
            params,
            || env.stopped(),
            |query| {
                super::uia::semantic::controls(
                    params,
                    env.intent,
                    &env.cancel,
                    super::uia::View::Query(query),
                )
            },
        ),
        "screenshot" => {
            env.require_screenshot_allowed()?;
            let token = super::require_window(params)?;
            let (jpeg, mut meta) = super::observe_window_bytes(&token, env.intent, &env.cancel)?;
            let idx = env.push_image(format!("window:{token}"), &jpeg);
            meta["imageIndex"] = json!(idx);
            Ok(meta)
        }
        "screen_screenshot" => {
            env.require_screenshot_allowed()?;
            let (jpeg, width, height, bounds) = super::capture_screen_snapshot()?;
            env.last_screen = Some(crate::tools::computer::ScreenObs {
                width,
                height,
                bounds,
            });
            let idx = env.push_image("screen".into(), &jpeg);
            let scale_x = if width > 0 {
                bounds[2] as f64 / width as f64
            } else {
                1.0
            };
            let scale_y = if height > 0 {
                bounds[3] as f64 / height as f64
            } else {
                1.0
            };
            Ok(json!({
                "width": width,
                "height": height,
                "bounds": { "x": bounds[0], "y": bounds[1], "width": bounds[2], "height": bounds[3] },
                "scaleX": scale_x,
                "scaleY": scale_y,
                "coordinateSpace": "screenshot",
                "imageIndex": idx,
            }))
        }
        "browser_tabs" | "browser_open_tab" | "browser_activate_tab" | "browser_close_tab" => {
            crate::tools::computer::browser::cdp_dispatch(method, params, env.rt_handle.as_ref())
        }
        "click" => {
            let token = super::require_window(params)?;
            let x = params["x"].as_i64().ok_or("click needs numeric x")? as i32;
            let y = params["y"].as_i64().ok_or("click needs numeric y")? as i32;
            let button = foreground::MouseButton::parse(params["button"].as_str())?;
            let count = params["count"].as_u64().unwrap_or(1) as u32;
            let mode = env.effective_mode(params["mode"].as_str());
            if mode != ComputerUseInputMode::Background {
                env.ensure_foreground_guards("desktop");
            }
            let via = super::hybrid_click(
                &token,
                x,
                y,
                button,
                count,
                super::HybridOpts {
                    intent: Some(env.intent),
                    mode,
                    hotkey: env.emergency_hotkey.as_deref(),
                },
                &env.cancel,
            )?;
            Ok(json!({ "ok": true, "x": x, "y": y, "via": via }))
        }
        "move_mouse" => {
            let token = super::require_window(params)?;
            let entry = super::get_entry(&token)?;
            let x = params["x"].as_i64().ok_or("move_mouse needs numeric x")? as i32;
            let y = params["y"].as_i64().ok_or("move_mouse needs numeric y")? as i32;
            let pt = super::WindowInputSpace::for_entry(&entry, Some(env.intent))?.point(x, y)?;
            env.ensure_foreground_guards(&entry.target.process);
            foreground::ensure_foreground(&entry.target)?;
            if env.cancel.is_cancelled() {
                return Err("cancelled".into());
            }
            foreground::move_mouse(pt)?;
            Ok(json!({ "ok": true, "x": x, "y": y }))
        }
        "drag" => {
            let token = super::require_window(params)?;
            let from = (
                params["x"].as_i64().ok_or("drag needs x")? as i32,
                params["y"].as_i64().ok_or("drag needs y")? as i32,
            );
            let to = (
                params["toX"].as_i64().ok_or("drag needs toX")? as i32,
                params["toY"].as_i64().ok_or("drag needs toY")? as i32,
            );
            let button = foreground::MouseButton::parse(params["button"].as_str())?;
            let mode = env.effective_mode(params["mode"].as_str());
            if mode != ComputerUseInputMode::Background {
                env.ensure_foreground_guards("desktop");
            }
            let via = super::hybrid_drag(
                &token,
                from,
                to,
                button,
                super::HybridOpts {
                    intent: Some(env.intent),
                    mode,
                    hotkey: env.emergency_hotkey.as_deref(),
                },
                &env.cancel,
            )?;
            Ok(json!({ "ok": true, "via": via }))
        }
        "scroll" => {
            let token = super::require_window(params)?;
            let x = params["x"].as_i64().ok_or("scroll needs x")? as i32;
            let y = params["y"].as_i64().ok_or("scroll needs y")? as i32;
            let dy = params["deltaY"].as_i64().unwrap_or(0) as i32;
            let dx = params["deltaX"].as_i64().unwrap_or(0) as i32;
            let mode = env.effective_mode(params["mode"].as_str());
            if mode != ComputerUseInputMode::Background {
                env.ensure_foreground_guards("desktop");
            }
            let via = super::hybrid_scroll(
                &token,
                x,
                y,
                dy,
                dx,
                super::HybridOpts {
                    intent: Some(env.intent),
                    mode,
                    hotkey: env.emergency_hotkey.as_deref(),
                },
                &env.cancel,
            )?;
            Ok(json!({ "ok": true, "via": via }))
        }
        "type_text" => {
            let token = super::require_window(params)?;
            let text = params["text"].as_str().unwrap_or_default();
            let method = params["method"].as_str().unwrap_or("auto");
            let mode = env.effective_mode(params["mode"].as_str());
            if mode != ComputerUseInputMode::Background {
                env.ensure_foreground_guards("desktop");
            }
            let via = super::hybrid_type(
                &token,
                text,
                method,
                mode,
                env.emergency_hotkey.as_deref(),
                &env.cancel,
            )?;
            Ok(json!({ "ok": true, "typedChars": text.chars().count(), "via": via }))
        }
        "set_value" => {
            let token = super::require_window(params)?;
            let x = params["x"].as_i64().ok_or("set_value needs x")? as i32;
            let y = params["y"].as_i64().ok_or("set_value needs y")? as i32;
            let value = params["value"].as_str().unwrap_or_default();
            let mode = env.effective_mode(params["mode"].as_str());
            if mode != ComputerUseInputMode::Background {
                env.ensure_foreground_guards("desktop");
            }
            let via = super::hybrid_set_value(
                &token,
                x,
                y,
                value,
                super::HybridOpts {
                    intent: Some(env.intent),
                    mode,
                    hotkey: env.emergency_hotkey.as_deref(),
                },
                &env.cancel,
            )?;
            Ok(json!({ "ok": true, "via": via }))
        }
        "hotkey" => {
            let token = super::require_window(params)?;
            let keys: Vec<String> = params["keys"]
                .as_array()
                .ok_or("hotkey needs keys array")?
                .iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect();
            let mode = env.effective_mode(params["mode"].as_str());
            if mode != ComputerUseInputMode::Background {
                env.ensure_foreground_guards("desktop");
            }
            let via = super::hybrid_hotkey(
                &token,
                &keys,
                mode,
                env.emergency_hotkey.as_deref(),
                &env.cancel,
            )?;
            Ok(json!({ "ok": true, "keys": keys, "via": via }))
        }
        "screen_click" => {
            let (x, y) = env.resolve_screen_xy(params, "x", "y")?;
            let button = foreground::MouseButton::parse(params["button"].as_str())?;
            let count = params["count"].as_u64().unwrap_or(1) as u32;
            env.ensure_foreground_guards("desktop");
            foreground::click_at(windows::Win32::Foundation::POINT { x, y }, button, count)?;
            Ok(json!({ "ok": true, "x": x, "y": y, "via": "foreground-sendinput" }))
        }
        "screen_move_mouse" => {
            let (x, y) = env.resolve_screen_xy(params, "x", "y")?;
            env.ensure_foreground_guards("desktop");
            foreground::move_mouse(windows::Win32::Foundation::POINT { x, y })?;
            Ok(json!({ "ok": true, "x": x, "y": y }))
        }
        "screen_drag" => {
            let (x, y) = env.resolve_screen_xy(params, "x", "y")?;
            let (tx, ty) = env.resolve_screen_xy(params, "toX", "toY")?;
            let button = foreground::MouseButton::parse(params["button"].as_str())?;
            env.ensure_foreground_guards("desktop");
            foreground::drag_between(
                windows::Win32::Foundation::POINT { x, y },
                windows::Win32::Foundation::POINT { x: tx, y: ty },
                button,
                &env.cancel,
            )?;
            Ok(
                json!({ "ok": true, "x": x, "y": y, "toX": tx, "toY": ty, "via": "foreground-sendinput" }),
            )
        }
        "screen_scroll" => {
            let (x, y) = env.resolve_screen_xy(params, "x", "y")?;
            let dy = params["deltaY"].as_i64().unwrap_or(0) as i32;
            let dx = params["deltaX"].as_i64().unwrap_or(0) as i32;
            env.ensure_foreground_guards("desktop");
            foreground::scroll_at(windows::Win32::Foundation::POINT { x, y }, dy, dx)?;
            Ok(json!({ "ok": true, "x": x, "y": y, "via": "foreground-sendinput" }))
        }
        "screen_type" => {
            let text = params["text"].as_str().unwrap_or_default();
            let method = params["method"].as_str().unwrap_or("auto");
            env.ensure_foreground_guards("desktop");
            let via = foreground::type_text(text, method, &env.cancel)?;
            Ok(json!({ "ok": true, "typedChars": text.chars().count(), "via": via }))
        }
        "screen_hotkey" => {
            let keys: Vec<String> = params["keys"]
                .as_array()
                .ok_or("screen_hotkey needs keys array")?
                .iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect();
            env.ensure_foreground_guards("desktop");
            foreground::press_hotkey(&keys)?;
            Ok(json!({ "ok": true, "keys": keys, "via": "foreground-sendinput" }))
        }
        "clipboard_read" => {
            let mut cb = arboard::Clipboard::new().map_err(|e| format!("clipboard error: {e}"))?;
            let text = cb.get_text().unwrap_or_default();
            Ok(json!({ "text": text }))
        }
        "clipboard_write" => {
            let text = params["text"].as_str().unwrap_or_default();
            let mut cb = arboard::Clipboard::new().map_err(|e| format!("clipboard error: {e}"))?;
            cb.set_text(text.to_string())
                .map_err(|e| format!("clipboard set error: {e}"))?;
            Ok(json!({ "ok": true, "chars": text.chars().count() }))
        }
        "wait_for_user" => {
            let message = params["message"]
                .as_str()
                .unwrap_or("请完成登录/验证码/UAC 授权后点击继续");
            let Some(handoff) = env.handoff.clone() else {
                return Err(
                    "Interactive user handoff is unavailable in non-interactive mode.".into(),
                );
            };
            let Some(rt_handle) = env.rt_handle.clone() else {
                return Err("Async runtime handle unavailable for waitForUser.".into());
            };
            env.release_foreground_guards();
            // 接管会改变桌面；不沿用接管前的图或整屏坐标。
            env.images.clear();
            env.last_screen = None;
            env.action_lease.release();
            let reply = rt_handle
                .block_on(handoff.wait_for_user(message, &env.cancel))
                .map_err(|e| e.to_string())?;
            env.action_lease
                .enter("wait_for_user_resume", env.rt_handle.as_ref(), &env.cancel)?;
            Ok(json!({ "resumed": true, "reply": reply }))
        }
        other => Err(format!("unknown cua method: {other}")),
    }
}

pub(crate) async fn execute_repl(
    code: &str,
    reset: bool,
    timeout_ms: u64,
    ctx: &ToolContext,
    cancel: CancellationToken,
) -> AppResult<ToolExecutionOutput> {
    if code.trim().is_empty() {
        return Ok(ToolExecutionOutput::error(
            "cua_repl requires non-empty JavaScript code.",
        ));
    }
    let session_key = ctx
        .session_id
        .clone()
        .unwrap_or_else(|| "default".to_string());
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let env = CallEnv {
        deadline,
        intent: ctx.computer_intent.unwrap_or_else(Uuid::new_v4),
        input_mode: ctx.computer_input_mode,
        allow_screenshots: ctx.computer_allow_screenshots,
        supports_image: ctx.supports_image,
        cancel: cancel.clone(),
        handoff: ctx.computer_handoff.clone(),
        rt_handle: tokio::runtime::Handle::try_current().ok(),
        images: Vec::new(),
        last_screen: None,
        action_lease: Default::default(),
        emergency_hotkey: ctx.computer_emergency_hotkey.clone(),
        estop: None,
        pill: None,
    };
    let interrupt = Arc::new(AtomicBool::new(false));
    let (reply_tx, reply_rx) = mpsc::channel();

    let (send_tx, active_interrupt) = {
        let mut map = sessions().lock().unwrap_or_else(|p| p.into_inner());
        if reset {
            map.remove(&session_key);
        }
        if !map.contains_key(&session_key) {
            let worker = spawn_worker().map_err(AppError::Tool)?;
            map.insert(session_key.clone(), worker);
        }
        let worker = map.get(&session_key).expect("worker inserted above");
        (worker.tx.clone(), worker.active_interrupt.clone())
    };

    if send_tx
        .send(EvalRequest {
            code: code.to_string(),
            timeout_ms,
            env,
            interrupt: interrupt.clone(),
            reply: reply_tx,
        })
        .is_err()
    {
        // 工作线程意外退出时自动重建一次。
        let worker = spawn_worker().map_err(AppError::Tool)?;
        let tx = worker.tx.clone();
        sessions()
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(session_key.clone(), worker);
        let (retry_tx, retry_rx) = mpsc::channel();
        let env2 = CallEnv {
            deadline,
            intent: ctx.computer_intent.unwrap_or_else(Uuid::new_v4),
            input_mode: ctx.computer_input_mode,
            allow_screenshots: ctx.computer_allow_screenshots,
            supports_image: ctx.supports_image,
            cancel: cancel.clone(),
            handoff: ctx.computer_handoff.clone(),
            rt_handle: tokio::runtime::Handle::try_current().ok(),
            images: Vec::new(),
            last_screen: None,
            action_lease: Default::default(),
            emergency_hotkey: ctx.computer_emergency_hotkey.clone(),
            estop: None,
            pill: None,
        };
        tx.send(EvalRequest {
            code: code.to_string(),
            timeout_ms,
            env: env2,
            interrupt: interrupt.clone(),
            reply: retry_tx,
        })
        .map_err(|_| AppError::Tool("cua_repl worker failed to accept request".into()))?;
        return await_repl_response(retry_rx, interrupt, active_interrupt, cancel).await;
    }

    await_repl_response(reply_rx, interrupt, active_interrupt, cancel).await
}

async fn await_repl_response(
    reply_rx: Receiver<EvalResponse>,
    interrupt: Arc<AtomicBool>,
    _active_interrupt: ActiveInterrupt,
    cancel: CancellationToken,
) -> AppResult<ToolExecutionOutput> {
    let wait_task = tokio::task::spawn_blocking(move || reply_rx.recv());
    let resp = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            interrupt.store(true, Ordering::Release);
            return Err(AppError::Aborted);
        }
        res = wait_task => res
            .map_err(|e| AppError::Tool(format!("cua_repl join failed: {e}")))?
            .map_err(|_| AppError::Tool("cua_repl worker stopped unexpectedly".into()))?,
    };
    let mut parts = Vec::new();
    match resp.output {
        Ok(text) => {
            let mut body = text;
            if !resp.images.is_empty() {
                let last_idx = resp.images.len() - 1;
                let (last_label, _) = &resp.images[last_idx];
                if resp.images.len() == 1 {
                    body.push_str(&format!("\n\nAttached screenshot: #0 ({last_label})"));
                } else {
                    body.push_str(&format!(
                        "\n\nCaptured {} screenshots; only the latest (#{last_idx}: {last_label}) is forwarded to the model.",
                        resp.images.len()
                    ));
                }
            }
            parts.push(ToolResultContentPart::Text { text: body });
            for (_, data) in resp.images {
                parts.push(ToolResultContentPart::Image {
                    data,
                    mime_type: "image/jpeg".into(),
                });
            }
            Ok(ToolExecutionOutput {
                content: parts,
                is_error: false,
                details: None,
            })
        }
        Err(err) => {
            if cancel.is_cancelled() {
                return Err(AppError::Aborted);
            }
            parts.push(ToolResultContentPart::Text { text: err });
            for (_, data) in resp.images {
                parts.push(ToolResultContentPart::Image {
                    data,
                    mime_type: "image/jpeg".into(),
                });
            }
            Ok(ToolExecutionOutput {
                content: parts,
                is_error: true,
                details: None,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_ctx(session_id: &str) -> ToolContext {
        ToolContext {
            session_id: Some(session_id.into()),
            supports_image: true,
            computer_allow_screenshots: true,
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn repl_persists_state_supports_top_level_await_and_console_log() {
        let sid = format!("repl-test-{}", Uuid::new_v4());
        let ctx = test_ctx(&sid);
        let first = execute_repl(
            "const counter = 41; console.log('init', counter); await cua.sleep(5); counter + 1",
            true,
            10_000,
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert!(!first.is_error, "{first:?}");
        let ToolResultContentPart::Text { text } = &first.content[0] else {
            panic!("expected text");
        };
        assert!(text.contains("init 41"), "{text}");
        assert!(text.contains("42"), "{text}");

        let second = execute_repl(
            "counter + 10",
            false,
            10_000,
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert!(!second.is_error, "{second:?}");
        let ToolResultContentPart::Text { text: text2 } = &second.content[0] else {
            panic!("expected text");
        };
        assert!(text2.contains("51"), "{text2}");
    }

    #[tokio::test]
    async fn repl_cancels_infinite_loop_via_interrupt_handler() {
        let sid = format!("repl-loop-{}", Uuid::new_v4());
        let ctx = test_ctx(&sid);
        let out = execute_repl(
            "while (true) {}",
            true,
            1000,
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert!(out.is_error);
        let ToolResultContentPart::Text { text } = &out.content[0] else {
            panic!("expected error text");
        };
        assert!(
            text.to_lowercase().contains("interrupt") || text.to_lowercase().contains("timeout"),
            "{text}"
        );
    }

    #[test]
    fn format_ax_summary_compacts_controls_and_skips_secure_or_empty_groups() {
        let controls = vec![
            json!({ "index": 0, "role": "group", "name": "", "id": "" }),
            json!({ "index": 1, "role": "field", "name": "Password", "secure": true, "value": "secret" }),
            json!({
                "index": 2,
                "role": "button",
                "name": "New Chat",
                "enabled": true,
                "bounds": { "x": 10, "y": 20, "width": 80, "height": 30 }
            }),
            json!({
                "index": 3,
                "role": "field",
                "name": "Prompt",
                "editable": true,
                "value": "你好",
                "bounds": { "x": 100, "y": 400, "width": 300, "height": 40 }
            }),
        ];
        let summary = format_ax_summary(&controls);
        assert!(!summary.contains("secret"));
        assert!(!summary.contains("[0]"));
        assert!(summary.contains("[2] button \"New Chat\" (10,20,80x30)"));
        assert!(summary.contains("[3] field \"Prompt\" val=\"你好\" [editable] (100,400,300x40)"));
    }

    #[test]
    fn prepare_repl_code_rewrites_only_top_level_const_and_let() {
        let input = "const a = 1;\nlet b = 2;\nfunction f() {\n  const inner = 3;\n  return inner;\n}\nconst s = 'const nope';";
        let out = crate::tools::computer::prepare_repl_code(input);
        assert!(out.starts_with("var a = 1;\nvar b = 2;\n"));
        assert!(out.contains("const inner = 3;"));
        assert!(out.contains("'const nope'"));
    }

    #[tokio::test]
    #[ignore = "requires interactive Windows desktop"]
    async fn live_windows_desktop_smoke_test() {
        let sid = format!("repl-smoke-{}", Uuid::new_v4());
        let ctx = test_ctx(&sid);
        let tag = format!("pragent-smoke-{}", Uuid::new_v4());
        let tmp_path = std::env::temp_dir().join(format!("{tag}.txt"));
        std::fs::write(&tmp_path, "PRAgent Computer Use smoke test").unwrap();
        let path_json = serde_json::to_string(&tmp_path.to_string_lossy().to_string()).unwrap();
        let tag_json = serde_json::to_string(&tag).unwrap();

        let code = format!(
            r#"
const perms = await cua.checkPermissions();
const scr = await cua.getScreenScreenshot();
const launched = await cua.launchApp('notepad.exe', {{ args: {path_json}, waitMs: 5000 }});
const wins = await cua.listWindows({{ query: {tag_json} }});
let app = null;
if (wins.windows && wins.windows.length > 0) {{
  app = await cua.getApp(wins.windows[0].window);
}} else if (launched.windows && launched.windows.length > 0) {{
  app = await cua.getApp(launched.windows[0].window);
}} else {{
  app = await cua.getApp('notepad');
}}
const ax = await app.getAXState();
const shot = await app.getScreenshot();
const closed = await app.close();
({{
  perms,
  scr: {{ width: scr.width, height: scr.height, scaleX: scr.scaleX, scaleY: scr.scaleY, imageIndex: scr.imageIndex }},
  app: {{ title: app.title, process: app.process, pid: app.pid }},
  axCount: (ax.controls || []).length,
  shot: {{ width: shot.width, height: shot.height, captureEngine: shot.captureEngine, imageIndex: shot.imageIndex }},
  closed,
}});
"#
        );

        let res = execute_repl(&code, true, 25_000, &ctx, CancellationToken::new())
            .await
            .unwrap();
        let _ = std::fs::remove_file(&tmp_path);

        assert!(!res.is_error, "{res:?}");
        let mut text = String::new();
        let mut images = 0usize;
        for part in &res.content {
            match part {
                ToolResultContentPart::Text { text: t } => text.push_str(t),
                ToolResultContentPart::Image { data, mime_type } => {
                    assert_eq!(mime_type, "image/jpeg");
                    assert!(!data.is_empty());
                    images += 1;
                }
            }
        }
        println!("SMOKE OUTPUT:\n{text}\nIMAGES: {images}");
        assert!(
            images >= 2,
            "expected screen + window JPEG images, got {images}"
        );
        assert!(text.contains("\"granted\": true"), "{text}");
        assert!(text.contains("\"scaleX\""), "{text}");
        assert!(text.contains("\"captureEngine\""), "{text}");
    }
}
