//! 仅在交互式 Windows 桌面上串行运行。页面通过窗口标题回报 DOM 状态，不依赖输入 API 的成功返回值。
use super::tests::{call, observe, text, wait_for};
use super::*;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

const PAGE: &str = r#"<!doctype html><meta charset="utf-8">
<style>
body{margin:0;height:300vh;background:#fff}
button,input,#track{position:absolute;left:10vw;width:80vw;height:15vh;box-sizing:border-box}
button{top:5vh;background:#147bd1;color:white} #edit{top:25vh} #secret{top:45vh}
#track{top:62vh;background:#e5e5e5;overflow:hidden}
#thumb{position:absolute;top:0;left:0;width:15%;height:100%;background:#2a8f4c}
</style>
<button id="push">Fixture Push</button>
<input id="edit" aria-label="Fixture Edit">
<input id="secret" type="password" aria-label="Fixture Password" value="masked-fixture">
<div id="track"><div id="thumb"></div></div>
<script>
let clicks=0;
let dragDown=false,dragStartX=0,dragUpX=null,dragMoves=0;
const track=document.getElementById('track');
const thumb=document.getElementById('thumb');
function pctOf(x){
  const r=track.getBoundingClientRect();
  if(!r.width) return 0;
  return Math.round(Math.max(0,Math.min(100,(x-r.left)/r.width*100)));
}
function report(){
  const dragFrom=(dragDown||dragUpX!==null)?String(pctOf(dragStartX)):'';
  const dragTo=dragUpX!==null?String(pctOf(dragUpX)):'';
  document.title='@id@|clicks='+clicks+'|focus='+document.activeElement.id+
    '|value='+document.getElementById('edit').value+'|scroll='+(scrollY>0)+
    '|drag='+(dragDown?'down':'idle')+'|dragFrom='+dragFrom+
    '|dragTo='+dragTo+'|dragMoves='+dragMoves+'|';
}
document.getElementById('push').onclick=()=>{clicks++;report()};
track.addEventListener('mousedown',e=>{
  dragDown=true; dragStartX=e.clientX; dragUpX=null; dragMoves=0; report();
});
addEventListener('mousemove',e=>{
  if(!dragDown) return;
  dragMoves++; thumb.style.left=pctOf(e.clientX)+'%'; report();
});
addEventListener('mouseup',e=>{
  if(!dragDown) return;
  dragDown=false; dragUpX=e.clientX; report();
});
for(const name of ['input','focusin','scroll']) addEventListener(name,report);
requestAnimationFrame(()=>requestAnimationFrame(report));
</script>"#;

struct Page {
    id: String,
    dir: PathBuf,
}

impl Page {
    fn new() -> Self {
        let id = format!("PRAgent-{}", Uuid::new_v4());
        let dir = std::env::temp_dir().join(&id);
        std::fs::create_dir(&dir).unwrap();
        Self { id, dir }
    }

    fn html(&self) -> String {
        PAGE.replace("@id@", &self.id)
    }
}

impl Drop for Page {
    fn drop(&mut self) {
        // 两个浏览器都可能在窗口销毁后短暂持有 profile 文件。
        if !wait_for(
            || !self.dir.exists() || std::fs::remove_dir_all(&self.dir).is_ok(),
            3,
        ) {
            eprintln!("Profile not removed: {}", self.dir.display());
        }
    }
}

fn dom_field<'a>(title: &'a str, key: &str) -> Option<&'a str> {
    let prefix = format!("{key}=");
    title
        .split('|')
        .find_map(|part| part.strip_prefix(prefix.as_str()))
}

fn dom_number(title: &str, key: &str) -> Option<i32> {
    dom_field(title, key)?.parse().ok()
}

fn exercise(pid: u32, id: &str) {
    eprintln!("starting fixture {pid}");
    let mut token = None;
    assert!(
        wait_for(
            || {
                let listed = text(&call("computer_windows", json!({})).unwrap());
                token = listed["windows"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|w| {
                        w["pid"] == pid && w["title"].as_str().is_some_and(|t| t.starts_with(id))
                    })
                    .map(|w| w["window"].as_str().unwrap().to_owned());
                token.is_some()
            },
            15
        ),
        "test page not ready"
    );
    let token = token.unwrap();
    let args = json!({"window":token});
    let target = get_entry(&token).unwrap().target;
    let img = observe(&token);
    let (w, h) = img.dimensions();
    let blue = img.get_pixel(w / 4, h / 8).0;
    assert!(
        blue[2] > 140 && blue[0] < 80,
        "test button not visible: {blue:?}"
    );
    eprintln!("capture {w}x{h}");
    let mut failures = vec![];
    let mut tree = String::new();
    if !wait_for(
        || {
            tree = call("computer_inspect", args.clone())
                .map(|r| text(&r).to_string())
                .unwrap_or_else(|e| e);
            tree.contains("Fixture Push")
                && tree.contains("Fixture Edit")
                && tree.contains("\"secure\":true")
        },
        4,
    ) {
        eprintln!("inspect: {}", tree.chars().take(900).collect::<String>());
        failures.push("inspect");
    }
    assert!(!tree.contains("masked-fixture"));
    let mut step = |name: &'static str, mut params: Value, expected: &'static str| {
        params["window"] = json!(token);
        let result = call(name, params).map(|out| text(&out));
        let mut title = String::new();
        let matched = wait_for(
            || {
                title = window::enumerate()
                    .unwrap()
                    .into_iter()
                    .find(|w| same_window(w, &target))
                    .unwrap()
                    .title;
                title.contains(expected)
            },
            2,
        );
        eprintln!("{name} {expected}: {result:?} => {title}");
        if !matched || result.is_err() {
            failures.push(expected);
        }
    };
    step("computer_click", json!({"x":w/2,"y":h/8}), "|clicks=1|");
    step(
        "computer_click",
        json!({"x":w/2,"y":h*32/100}),
        "|focus=edit|",
    );
    step("computer_type", json!({"text":"PR中文"}), "|value=PR中文|");
    step("computer_key", json!({"key":"backspace"}), "|value=PR中|");

    let current_title = || {
        window::enumerate()
            .ok()
            .and_then(|windows| {
                windows
                    .into_iter()
                    .find(|w| same_window(w, &target))
                    .map(|w| w.title)
            })
            .unwrap_or_default()
    };
    let drag_x1 = w * 25 / 100;
    let drag_x2 = w * 3 / 4;
    let drag_y = h * 70 / 100;
    let mut drag_failures = Vec::new();
    // 越界目标在发消息前被拒绝，页面 DOM 不进入按下状态。
    let idle_before = current_title();
    let rejected_drag = call(
        "computer_drag",
        json!({"window":token,"x":drag_x1,"y":drag_y,"toX":w,"toY":drag_y}),
    );
    let rejected_ok = rejected_drag
        .as_ref()
        .err()
        .is_some_and(|e| e.contains("outside the last observed screenshot"));
    std::thread::sleep(Duration::from_millis(120));
    let rejected_clean = current_title() == idle_before;
    eprintln!("computer_drag rejected: {:?}", rejected_drag.err());
    if !(rejected_ok && rejected_clean) {
        drag_failures.push("drag-rejected");
    }
    // 正常拖放：DOM 记录真实起点/终点和移动事件，结果只说明消息已投递。
    let normal_drag = call(
        "computer_drag",
        json!({"window":token,"x":drag_x1,"y":drag_y,"toX":drag_x2,"toY":drag_y}),
    );
    let normal_meta_ok = normal_drag.as_ref().is_ok_and(|out| {
        let meta = text(out);
        meta["via"] == "window-message" && meta["moves"] == 8
    });
    let normal_dom_ok = normal_meta_ok
        && wait_for(
            || {
                let title = current_title();
                dom_field(&title, "drag") == Some("idle")
                    && dom_number(&title, "dragFrom").is_some_and(|v| (v - 19).abs() <= 3)
                    && dom_number(&title, "dragTo").is_some_and(|v| (v - 81).abs() <= 3)
                    && dom_number(&title, "dragMoves").is_some_and(|m| (1..=8).contains(&m))
            },
            2,
        );
    eprintln!(
        "computer_drag normal: {normal_drag:?} => {}",
        current_title()
    );
    if !normal_dom_ok {
        drag_failures.push("drag-dom");
    }
    // 浏览器密码字段复用 UIA 密码检查，不得触发 DOM mousedown/move/up。
    let title_before_secret = current_title();
    let secret_drag = call(
        "computer_drag",
        json!({"window":token,"x":w/4,"y":h*50/100,"toX":w*3/4,"toY":h*50/100}),
    );
    let secret_ok = secret_drag
        .as_ref()
        .err()
        .is_some_and(|e| e.contains("secure text field"));
    std::thread::sleep(Duration::from_millis(120));
    let secret_clean = current_title() == title_before_secret;
    eprintln!("computer_drag password: {:?}", secret_drag.err());
    if !(secret_ok && secret_clean) {
        drag_failures.push("drag-password");
    }
    // 中断释放：等待页面进入拖动状态后取消，DOM 必须回到 idle 且收到抬起。
    let cancel_token = CancellationToken::new();
    let cancel_worker = cancel_token.clone();
    let cancel_args = json!({
        "window":token,"x":w*30/100,"y":drag_y,"toX":drag_x2,"toY":drag_y
    });
    let drag_thread =
        thread::spawn(move || super::execute("computer_drag", &cancel_args, &cancel_worker));
    let mut saw_down = false;
    let deadline = Instant::now() + Duration::from_secs(3);
    while !drag_thread.is_finished() && !saw_down && Instant::now() < deadline {
        if current_title().contains("|drag=down|") {
            saw_down = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    if saw_down {
        cancel_token.cancel();
    }
    let cancelled_drag = drag_thread.join().unwrap();
    let cancelled_ok = saw_down
        && cancelled_drag
            .as_ref()
            .err()
            .is_some_and(|e| e.contains("cancelled"));
    let cancelled_released = wait_for(
        || {
            let title = current_title();
            dom_field(&title, "drag") == Some("idle")
                && dom_number(&title, "dragFrom").is_some_and(|v| (v - 25).abs() <= 1)
                && dom_number(&title, "dragTo").is_some()
                && dom_number(&title, "dragMoves").is_some_and(|m| m <= 8)
        },
        2,
    );
    eprintln!(
        "computer_drag cancel: saw_down={saw_down} result={:?} => {}",
        cancelled_drag.err(),
        current_title()
    );
    if !(cancelled_ok && cancelled_released) {
        drag_failures.push("drag-cancel");
    }
    let secure = call(
        "computer_click",
        json!({"window":token,"x":w/2,"y":h*52/100}),
    );
    let protected = secure
        .as_ref()
        .is_err_and(|e| e.contains("secure text field"));
    eprintln!("password click: {:?}", secure.err());
    step(
        "computer_scroll",
        json!({"x":w/2,"y":h*8/10,"delta":-3}),
        "|scroll=true|",
    );
    drop(step);
    failures.extend(drag_failures);
    if !protected {
        failures.push("password protection");
    }
    assert!(failures.is_empty(), "failed: {failures:?}");
}

#[test]
#[ignore = "requires Windows desktop and WebView2"]
fn webview2() {
    use tao::event::Event;
    use tao::event_loop::{ControlFlow, EventLoopBuilder};
    use tao::platform::{run_return::EventLoopExtRunReturn, windows::EventLoopBuilderExtWindows};
    use tao::window::WindowBuilder;
    let page = Page::new();
    eprintln!("WebView2 {}", wry::webview_version().unwrap());
    let mut events = EventLoopBuilder::<String>::with_user_event()
        .with_any_thread(true)
        .build();
    let window = WindowBuilder::new()
        .with_decorations(false)
        .with_inner_size(tao::dpi::LogicalSize::new(640, 480))
        .build(&events)
        .unwrap();
    let mut context = wry::WebContext::new(Some(page.dir.clone()));
    let proxy = events.create_proxy();
    let _view = wry::WebViewBuilder::new_with_web_context(&mut context)
        .with_document_title_changed_handler(move |s| {
            let _ = proxy.send_event(s);
        })
        .with_html(page.html())
        .build(&window)
        .unwrap();
    let id = page.id.clone();
    let done = events.create_proxy();
    let worker = thread::spawn(move || {
        let result = std::panic::catch_unwind(|| exercise(std::process::id(), &id));
        done.send_event("done".into()).unwrap();
        result
    });
    events.run_return(|event, _, control| {
        *control = ControlFlow::Wait;
        if let Event::UserEvent(title) = event {
            if title == "done" {
                *control = ControlFlow::Exit;
            } else {
                window.set_title(&title);
            }
        }
    });
    if let Err(panic) = worker.join().unwrap() {
        std::panic::resume_unwind(panic);
    }
}

#[test]
#[ignore = "requires Windows desktop and PRAGENT_TEST_ELECTRON"]
fn electron() {
    let exe = std::env::var_os("PRAGENT_TEST_ELECTRON")
        .expect("set PRAGENT_TEST_ELECTRON to electron.exe");
    let page = Page::new();
    std::fs::write(page.dir.join("index.html"), page.html()).unwrap();
    let script = page.dir.join("main.cjs");
    std::fs::write(
        &script,
        r#"
const {app,BrowserWindow}=require('electron');
app.setPath('userData', __dirname);
let win, cover;
app.whenReady().then(()=>{
  console.log('Electron', process.versions.electron);
  win=new BrowserWindow({width:640,height:480,frame:false});
  // 同进程的遮挡窗口只覆盖测试页中央，确保后台点击不能误发给上层窗口。
  win.webContents.once('did-finish-load',()=>{
    const bounds=win.getBounds();
    cover=new BrowserWindow({x:bounds.x+260,y:bounds.y,width:120,height:400,frame:false,show:false,focusable:false});
    cover.showInactive();
  });
  win.loadFile(require('path').join(__dirname,'index.html'));
});
app.on('window-all-closed',()=>app.quit());
"#,
    )
    .unwrap();
    let mut child = std::process::Command::new(Path::new(&exe))
        .env_remove("ELECTRON_RUN_AS_NODE")
        .arg(script)
        .spawn()
        .unwrap();
    let result = std::panic::catch_unwind(|| exercise(child.id(), &page.id));
    let _ = child.kill();
    child.wait().unwrap();
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}
