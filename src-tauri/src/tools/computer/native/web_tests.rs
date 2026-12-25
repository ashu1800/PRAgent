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

/// 本地 WebView2 临时页。不激活窗口，不用页面脚本代替 UIA 输入；标题事件独立回报 DOM 最终状态。
#[test]
#[ignore = "requires Windows WebView2; only the test process's nonactivating WebView, no screenshots"]
fn webview2_background_semantic() {
    const FORM: &str = r#"<!DOCTYPE html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'">
        <div id="validation" hidden>Validation complete</div>
        <input id="draft" aria-label="Fixture Draft">
        <input type="password" aria-label="Fixture Guard" value="fixture-hidden">
        <button id="save">Fixture Save</button>
        <p id="status">Idle</p>
        <script>
        const draft = document.getElementById('draft'), save = document.getElementById('save');
        let inputs = 0, clicks = 0;
        draft.oninput = () => {
          inputs++;
          save.disabled = true;
          setTimeout(() => {
            document.getElementById('validation').hidden = false;
            save.disabled = false;
          }, 180);
        };
        save.onclick = () => {
          clicks++;
          save.disabled = true;
          document.getElementById('status').textContent = 'Processing';
          setTimeout(() => {
            document.getElementById('status').textContent = 'Fixture Complete';
            save.disabled = false;
            document.title = 'complete|inputs='+inputs+'|clicks='+clicks+'|match='+(draft.value === '临时表单 🌱');
          }, 250);
        };
        document.title = 'ready';
        </script>"#;
    const SCRIPT: &str = r#"
                const field = {role:'field', name:'Fixture Draft', exact:true};
                const button = {role:'button', name:'Fixture Save', exact:true, enabled:true};
                const [input, guard] = await app.waitForAll([
                    field, {role:'field', name:'Fixture Guard', exact:true}
                ],{timeoutMs:5000, intervalMs:100});
                if (!guard.secure || 'value' in guard) throw Error('password was exposed');
                const first = await app.setValue(input,'临时表单 🌱');
                if (!first.verified || !first.submitted) throw Error('first write was not confirmed');
                const [live, save] = await app.waitForAll([
                    field, button, {role:'text',name:'Validation complete',exact:true}
                ],{timeoutMs:5000,intervalMs:60});
                if (live.value !== '临时表单 🌱') throw Error('wrong draft after reflow');
                let stale = false;
                try { await app.setValue(input,'must not send'); }
                catch (e) { if (!e.message.startsWith('STALE_TARGET')) throw e; stale = true; }
                if (!stale) throw Error('old reference was accepted');
                const again = await app.setValue(live,'临时表单 🌱');
                if (!again.verified || again.submitted !== false) throw Error('duplicate write');
                const sent = await app.clickAndWait(save,'Fixture Complete',{timeoutMs:5000,intervalMs:60});
                if (sent.via !== 'uia-invoke' || !sent.statusObserved || sent.verified !== false || !sent.submitted) throw Error('unexpected invocation');
                await app.waitForAll([button, {role:'text',name:'Fixture Complete',exact:true}],{timeoutMs:5000,intervalMs:60});
            "#;
    run_webview_form(FORM, SCRIPT, "complete|inputs=1|clicks=1|match=true");
}

/// 单选列表与下拉框各有同名选项，页面用 change 回调独立记录选择和误操作。
#[test]
#[ignore = "requires Windows WebView2; nonactivating local choices, no screenshots or physical input"]
fn webview2_select_option() {
    const FORM: &str = r#"<!DOCTYPE html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'">
        <select id="city" aria-label="城市"><option>默认</option><option>苏州</option><option>苏州新区</option></select>
        <select id="area" size="4" aria-label="区域"><option selected>默认</option><option>苏州</option><option disabled>保留</option><option>重复</option><option disabled>重复</option></select>
        <select id="multi0" size="3" multiple aria-label="多选未选中"><option>默认</option><option>保留</option><option>苏州</option></select>
        <select id="multi1" size="3" multiple aria-label="多选已选一项"><option selected>默认</option><option>保留</option><option>苏州</option></select>
        <select id="multi2" size="3" multiple aria-label="多选已选两项"><option selected>默认</option><option selected>保留</option><option>苏州</option></select>
        <select id="trap" size="2" aria-label="干扰"><option selected>默认</option><option>苏州</option></select>
        <div role="combobox" id="district" aria-expanded="true" aria-label="辖区" aria-controls="districtList">
            <select size="2" id="districtList" aria-label="辖区列表"><option selected>默认</option><option>苏州</option></select>
        </div>
        <button id="report">核对选项</button><p id="status">未核对</p>
        <script>
        const city = document.getElementById('city'), area = document.getElementById('area'), trap = document.getElementById('trap');
        const districts=document.getElementById('districtList');
        let cities=0, areas=0, traps=0, changes=0;
        districts.onchange=()=>changes++;
        city.onchange = () => cities++;
        area.onchange = () => areas++;
        const multi = ['multi0','multi1','multi2'].map(id => document.getElementById(id));
        for (const list of multi) list.onchange = () => traps++;
        trap.onchange = () => traps++;
        document.getElementById('report').onclick = () => {
            const selected = multi.map(list => Array.from(list.selectedOptions, o => o.index).join(',')).join(';');
            document.title = 'choices|city='+city.selectedIndex+'|area='+area.selectedIndex+'|district='+districts.selectedIndex+'|changes='+cities+','+areas+','+changes+'|traps='+traps+'|other='+trap.selectedIndex+'|multi='+selected;
            document.getElementById('status').textContent = '已核对选项';
        };
        document.title = 'ready';
        </script>"#;
    const SCRIPT: &str = r#"
        const [city,area,district] = await app.waitForAll([{id:'city',exact:true},{id:'area',exact:true},{id:'district',exact:true}],{timeoutMs:5000,intervalMs:60});
        async function denied(p, code) {
            try {await p;} catch(e) {if (e.message.startsWith(code)) return; throw e;}
            throw Error('missing refusal: '+code);
        }
        if (district.role!=='combobox' || area.role!=='list') throw Error('unexpected choice roles');
        for (const id of ['multi0','multi1','multi2']) {
            try {await denied(app.selectOption({id,exact:true},'苏州'), 'MULTI_SELECT_TARGET');}
            catch(e) {throw Error(id+': '+e.message);}
        }
        await denied(app.selectOption(area,'重复'), 'AMBIGUOUS_TARGET');
        await denied(app.selectOption(area,'保留'), 'DISABLED_TARGET');
        await denied(app.selectOption(area,'苏州新区'), 'NO_MATCH');
        await denied(app.selectOption(city,'苏州'), 'UNSUPPORTED_PATTERN');
        for (const target of [area,district]) {
            const first = await app.selectOption(target,'苏州');
            const same = await app.selectOption(target,'苏州');
            if (!first.submitted || !first.verified || same.submitted!==false || !same.verified) throw Error('invalid selection receipt');
        }
        if ((await app.refresh()).foreground) throw Error('fixture was activated');
        await app.clickAndWait({id:'report',exact:true},'已核对选项');
    "#;
    run_webview_form(
        FORM,
        SCRIPT,
        "choices|city=0|area=1|district=1|changes=0,1,1|traps=0|other=0|multi=;0;0,1",
    );
}

/// 页面独立读回两层视口、旁边的滚动区及非滚动事件。
#[test]
#[ignore = "requires Windows WebView2; nonactivating nested viewports, no screenshots or physical input"]
fn webview2_scroll_into_view() {
    const FORM: &str = r#"<!DOCTYPE html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
        <style>
          body {margin: 8px;}
          .pane {overflow: auto; border: 1px solid;}
          #outer {width: 260px; height: 132px;}
          #inner {width: 210px; height: 110px;}
          #other {position: absolute; left: 290px; top: 36px; width: 170px; height: 120px;}
          .gap {height: 420px;}
        </style>
        <button id="near">附近按钮</button>
        <div class="pane" id="outer" role="region" aria-label="外层视口">
          <div class="gap"></div>
          <div class="pane" id="inner" role="region" aria-label="内层视口">
            <div class="gap"></div><button id="distant">核对明细</button><div class="gap"></div>
          </div>
          <div class="gap"></div>
        </div>
        <div class="pane" id="other" role="region" aria-label="旁边的列表">
          <div class="gap"></div><button id="decoy">核对明细</button>
        </div>
        <p><button id="report">读取视口</button><span id="status">待检查</span></p>
        <script>
        const el = id => document.getElementById(id);
        const target = el('distant');
        let actions = 0;
        for (const name of ['click','focusin','wheel','keydown']) {
            el('outer').addEventListener(name, () => actions++);
            el('other').addEventListener(name, () => actions++);
        }
        function inside(item, pane) {
            const a = item.getBoundingClientRect(), b = pane.getBoundingClientRect();
            return Math.min(a.right,b.left+pane.clientLeft+pane.clientWidth) > Math.max(a.left,b.left+pane.clientLeft)
                && Math.min(a.bottom,b.top+pane.clientTop+pane.clientHeight) > Math.max(a.top,b.top+pane.clientTop);
        }
        const startsOutside = !inside(target,el('outer')) && !inside(target,el('inner'));
        el('report').onclick = () => {
            const nested = el('outer').scrollTop > 0 && el('inner').scrollTop > 0
                && inside(target,el('outer')) && inside(target,el('inner'));
            el('status').textContent = '视口已核对';
            document.title = 'reveal|before='+startsOutside+'|nested='+nested+'|other='+el('other').scrollTop+'|actions='+actions;
        };
        document.title = 'ready';
        </script>"#;
    const SCRIPT: &str = r#"
        const near = {id:'near',exact:true};
        const distant = {id:'distant',exact:true};
        const before = await app.waitFor(distant,{timeoutMs:5000,intervalMs:60});
        try {
            await app.scrollIntoView({role:'button',name:'核对明细',exact:true});
            throw Error('duplicate label was accepted');
        } catch(e) {
            if (!e.message.startsWith('AMBIGUOUS_TARGET')) throw e;
        }
        const noOp = await app.scrollIntoView(near);
        const sent = await app.scrollIntoView(before);
        try {
            await app.scrollIntoView(before);
            throw Error('old position was accepted after scrolling');
        } catch(e) {
            if (!e.message.startsWith('STALE_TARGET')) throw e;
        }
        const after = await app.waitFor({control:before});
        const again = await app.scrollIntoView(after);
        if (noOp.submitted !== false || !noOp.verified || !sent.submitted || !sent.verified || again.submitted !== false || !again.verified) throw Error('invalid reveal receipt');
        if ((await app.refresh()).foreground) throw Error('fixture was activated');
        await app.clickAndWait({id:'report',exact:true},'视口已核对');
    "#;
    run_webview_form(
        FORM,
        SCRIPT,
        "reveal|before=true|nested=true|other=0|actions=0",
    );
}

/// 同名树节点与普通列表项共存；页面独立记录真实展开、折叠、重复调用和误操作。
#[test]
#[ignore = "requires Windows WebView2; nonactivating local tree, no screenshots or physical input"]
fn webview2_set_expanded() {
    const FORM: &str = r#"<!DOCTYPE html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'">
        <div role="tree" id="tree" aria-label="项目树">
          <div role="treeitem" id="branch" aria-label="同名节点" aria-expanded="false">同名节点
            <div role="group" id="branchChildren" hidden>
              <div role="treeitem" id="child" aria-label="子项">子项</div>
            </div>
          </div>
          <div role="treeitem" id="decoy" aria-label="旁路诱饵" aria-expanded="false">旁路诱饵
            <div role="group" id="decoyChildren" hidden>
              <div role="treeitem" id="decoyChild" aria-label="诱饵子项">诱饵子项</div>
            </div>
          </div>
          <div role="treeitem" id="leaf" aria-label="叶子节点">叶子节点</div>
        </div>
        <ul id="plainList" aria-label="普通列表">
          <li role="listitem" id="plain" aria-label="同名节点">同名节点</li>
        </ul>
        <button id="report">读取树状态</button><span id="status">待检查</span>
        <script>
        const el = id => document.getElementById(id);
        const branch = el('branch'), decoy = el('decoy'), leaf = el('leaf'), plain = el('plain');
        const branchGroup = el('branchChildren'), decoyGroup = el('decoyChildren');
        const triggers = {branch:0, decoy:0, leaf:0, plain:0};
        let sawExpanded = false, sawCollapsed = false, sawChild = false;
        const initialCollapsed = branch.getAttribute('aria-expanded') === 'false' && branchGroup.hidden;
        function setOpen(node, group, open) {
          if ((node.getAttribute('aria-expanded') === 'true') === open) return;
          node.setAttribute('aria-expanded', String(open));
          if (group) group.hidden = !open;
          if (node === branch) {
            if (open) {
              sawExpanded = !branchGroup.hidden;
              sawChild = !branchGroup.hidden && el('child').getClientRects().length > 0;
            } else if (sawExpanded) {
              sawCollapsed = true;
            }
          }
        }
        for (const [node, group] of [[branch, branchGroup], [decoy, decoyGroup]]) {
          node.addEventListener('keydown', event => {
            if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
            event.preventDefault();
            triggers[node.id]++;
            setOpen(node, group, event.key === 'ArrowRight');
          });
          node.addEventListener('click', () => {
            triggers[node.id]++;
            setOpen(node, group, node.getAttribute('aria-expanded') !== 'true');
          });
        }
        for (const [node, key] of [[leaf, 'leaf'], [plain, 'plain']]) {
          for (const name of ['keydown', 'click']) {
            node.addEventListener(name, event => {
              if (name === 'keydown' && event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
              triggers[key]++;
            });
          }
        }
        el('report').onclick = () => {
          el('status').textContent = '树状态已核对';
          document.title = 'tree|initial='+initialCollapsed+'|expanded='+sawExpanded+'|collapsed='+sawCollapsed
            +'|child='+sawChild+'|triggers='+triggers.branch+','+triggers.decoy+','+triggers.leaf+','+triggers.plain
            +'|decoy='+decoy.getAttribute('aria-expanded')+'|plain='+(plain.hasAttribute('aria-expanded') ? 1 : 0);
        };
        document.title = 'ready';
        </script>"#;
    const SCRIPT: &str = r#"
        async function denied(action, code) {
            try { await action; } catch (e) {
                if (e.message.startsWith(code)) return;
                throw e;
            }
            throw Error('missing refusal: ' + code);
        }
        const folder = {role:'treeitem', name:'同名节点', exact:true};
        const siblings = [{role:'treeitem', name:'叶子节点', exact:true}, {role:'treeitem', name:'旁路诱饵', exact:true}];
        const [branch, leaf, decoy] = await app.waitForAll([folder, ...siblings], {timeoutMs:5000, intervalMs:60});
        if (branch.role !== 'row' || branch.treeItem !== true || branch.expandState !== 'collapsed') throw Error('unexpected branch: ' + JSON.stringify(branch));
        if (leaf.role !== 'row' || leaf.treeItem !== true || leaf.expandState !== 'leaf') throw Error('unexpected leaf: ' + JSON.stringify(leaf));
        if (decoy.treeItem !== true || decoy.expandState !== 'collapsed') throw Error('unexpected decoy: ' + JSON.stringify(decoy));
        const [plain] = await app.query({role:'row', id:'plain', exact:true});
        if (!plain || plain.role !== 'row' || plain.treeItem === true || 'expandState' in plain) throw Error('unexpected plain list item: ' + JSON.stringify(plain));
        const rows = await app.query({role:'row', name:'同名节点', exact:true});
        if (rows.length !== 2 || rows.filter(c => c.treeItem === true).length !== 1) throw Error('tree item and list item were not distinguished: ' + JSON.stringify(rows));
        await denied(app.setExpanded(plain, true), 'INVALID_TARGET');
        await denied(app.setExpanded({role:'row', name:'同名节点', exact:true}, true), 'AMBIGUOUS_TARGET');
        await denied(app.setExpanded(leaf, true), 'UNSUPPORTED_PATTERN');
        await denied(app.setExpanded(leaf, false), 'UNSUPPORTED_PATTERN');
        await denied(app.setExpanded([1,2], true), 'INVALID_TARGET');
        const sent = await app.setExpanded(branch, true, {mode:'background'});
        if (sent.ok !== true || sent.via !== 'uia-expand-collapse' || sent.submitted !== true || sent.verified !== true || sent.expanded !== true) throw Error('invalid expand receipt: ' + JSON.stringify(sent));
        const [open] = await app.waitForAll([folder, {role:'treeitem', name:'子项', exact:true}], {timeoutMs:5000, intervalMs:60});
        if (open.expandState !== 'expanded') throw Error('branch did not expand: ' + JSON.stringify(open));
        const again = await app.setExpanded(open, true);
        if (again.ok !== true || again.via !== 'uia-expand-collapse' || again.submitted !== false || again.verified !== true || again.expanded !== true) throw Error('invalid repeated expand receipt: ' + JSON.stringify(again));
        const closed = await app.setExpanded(open, false, {mode:'background'});
        if (closed.ok !== true || closed.via !== 'uia-expand-collapse' || closed.submitted !== true || closed.verified !== true || closed.expanded !== false) throw Error('invalid collapse receipt: ' + JSON.stringify(closed));
        const shut = await app.waitFor(folder);
        if (shut.expandState !== 'collapsed') throw Error('branch did not collapse: ' + JSON.stringify(shut));
        const repeat = await app.setExpanded(shut, false);
        if (repeat.ok !== true || repeat.via !== 'uia-expand-collapse' || repeat.submitted !== false || repeat.verified !== true || repeat.expanded !== false) throw Error('invalid repeated collapse receipt: ' + JSON.stringify(repeat));
        const [afterLeaf, afterDecoy] = await app.waitForAll(siblings);
        if (afterDecoy.expandState !== 'collapsed' || afterLeaf.expandState !== 'leaf') throw Error('unexpected sibling state');
        if ((await app.refresh()).foreground) throw Error('fixture was activated');
        await app.clickAndWait({id:'report',exact:true},'树状态已核对');
    "#;
    run_webview_form(
        FORM,
        SCRIPT,
        "tree|initial=true|expanded=true|collapsed=true|child=true|triggers=2,0,0,0|decoy=false|plain=0",
    );
}

/// 同名可展开节点分处两个父分支；范围查询与动作不能越过所选父项。
#[test]
#[ignore = "requires Windows WebView2; nonactivating local tree, no screenshots or physical input"]
fn webview2_scoped_tree_actions() {
    const FORM: &str = r#"<!doctype html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'">
        <div role="tree" aria-label="工作区">
          <div role="treeitem" id="projectA" aria-expanded="false">项目甲
            <div role="group" hidden>
              <div role="treeitem" id="docsA" aria-expanded="false">文档
                <div role="group" hidden><div role="treeitem" id="leafA">说明甲</div></div>
              </div>
            </div>
          </div>
          <div role="treeitem" id="projectB" aria-expanded="false">项目乙
            <div role="group" hidden>
              <div role="treeitem" id="docsB" aria-expanded="false">文档
                <div role="group" hidden><div role="treeitem" id="leafB">说明乙</div></div>
              </div>
            </div>
          </div>
        </div>
        <button id="report">核对分支</button><span id="status">等待核对</span>
        <script>
        const ids=['projectA','projectB','docsA','docsB'];
        const count=Object.fromEntries(ids.map(id=>[id,0]));
        for(const id of ids){
          const node=document.getElementById(id);
          node.addEventListener('keydown',event=>{
            if(event.key!=='ArrowRight'&&event.key!=='ArrowLeft')return;
            event.preventDefault();count[id]++;
            const open=event.key==='ArrowRight';
            node.setAttribute('aria-expanded',String(open));
            node.querySelector(':scope > [role=group]').hidden=!open;
          });
        }
        document.getElementById('report').onclick=()=>{
          document.getElementById('status').textContent='核对分支';
          document.title='scoped|parents='+Number(document.getElementById('projectA').getAttribute('aria-expanded')==='true')
            +Number(document.getElementById('projectB').getAttribute('aria-expanded')==='true')
            +'|children='+Number(document.getElementById('leafA').getClientRects().length>0)
            +Number(document.getElementById('leafB').getClientRects().length>0)
            +'|opened='+document.getElementById('docsA').getAttribute('aria-expanded')
            +'|isolated='+document.getElementById('docsB').getAttribute('aria-expanded')
            +'|triggers='+ids.map(id=>count[id]).join(',');
        };
        document.title='ready';
        </script>"#;
    const SCRIPT: &str = r#"
        async function denied(action, code) {
          try { await action; } catch (error) {
            if (error.message.startsWith(code)) return;
            throw error;
          }
          throw Error('missing refusal: '+code);
        }
        const [projectA,projectB]=await app.waitForAll([
          {role:'treeitem',name:'项目甲',exact:true},
          {role:'treeitem',name:'项目乙',exact:true}
        ],{timeoutMs:5000,intervalMs:60});
        await app.setExpanded(projectA,true,{mode:'background'});
        const projectBAfterReflow=await app.waitFor({role:'treeitem',name:'项目乙',exact:true});
        await app.setExpanded(projectBAfterReflow,true,{mode:'background'});
        const projectAReady=await app.waitFor({role:'treeitem',name:'项目甲',exact:true});
        const projectBReady=await app.waitFor({role:'treeitem',name:'项目乙',exact:true});
        const doc={role:'treeitem',name:'文档',exact:true};
        const both=await app.query(doc);
        if(both.length!==2)throw Error('expected duplicate documents in separate projects: '+both.length);
        await denied(app.setExpanded(doc,true),'AMBIGUOUS_TARGET');
        const [docA]=await app.waitForAll([{...doc,within:projectAReady}],{timeoutMs:3000,intervalMs:60});
        const [docB]=await app.waitForAll([{...doc,within:projectBReady}],{timeoutMs:3000,intervalMs:60});
        if(docA.id!=='docsA'||docB.id!=='docsB')throw Error('within returned a control from the wrong branch');
        await app.setExpanded({...doc,within:projectAReady},true,{mode:'background'});
        const projectAAfterReflow=await app.waitFor({role:'treeitem',name:'项目甲',exact:true});
        const currentDocA=await app.waitFor({...doc,within:projectAAfterReflow});
        const [leafA]=await app.waitForAll([{role:'treeitem',name:'说明甲',exact:true,within:currentDocA}],{timeoutMs:3000,intervalMs:60});
        const projectBAfterSecondReflow=await app.waitFor({role:'treeitem',name:'项目乙',exact:true});
        const branchB=await app.waitFor({...doc,within:projectBAfterSecondReflow});
        if(leafA.id!=='leafA'||branchB.expandState!=='collapsed')throw Error('scoped action crossed into sibling branch');
        if((await app.refresh()).foreground)throw Error('fixture was activated');
        await app.clickAndWait({id:'report',exact:true},'核对分支');
    "#;
    run_webview_form(
        FORM,
        SCRIPT,
        "scoped|parents=11|children=10|opened=true|isolated=false|triggers=2,1,1,0",
    );
}

/// 验证校验期间的重排和短暂可用状态不会造成重复填写或抢先提交。
#[test]
#[ignore = "requires Windows WebView2; nonactivating test page, no screenshots or physical input"]
fn webview2_reflow_recovery() {
    const FORM: &str = r#"<!DOCTYPE html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'">
        <div id="notice" hidden>正在整理草稿</div>
        <input id="draft" aria-label="同步草稿" value="尚未输入">
        <button id="commit">确认草稿</button>
        <p id="status">就绪</p>
        <script>
        const draft = document.getElementById('draft'), save = document.getElementById('commit');
        const status = document.getElementById('status'), notice = document.getElementById('notice');
        let inputs = 0, clicks = 0, early = 0, settled = false;
        draft.oninput = () => {
            inputs++;
            notice.hidden = false;
            setTimeout(() => {
                save.disabled = true;
                notice.textContent = '正在校验';
                setTimeout(() => {
                    const label = document.createElement('p');
                    label.textContent = '校验完成';
                    notice.appendChild(label);
                    save.disabled = false;
                    settled = true;
                }, 140);
            }, 100);
        };
        save.onclick = () => {
            clicks++;
            if (!settled || draft.value !== '本地草稿 🌱') early++;
            status.textContent = '确认完成';
            document.title = 'done|inputs='+inputs+'|clicks='+clicks+'|early='+early;
        };
        document.title='ready';
        </script>"#;
    const SCRIPT: &str = r#"
        const field = {role:'field',name:'同步草稿',exact:true};
        const button = {role:'button',name:'确认草稿',exact:true};
        const [draft, save] = await app.waitForAll([field, button], {timeoutMs:5000,intervalMs:60});
        let timedOut = false;
        try { await app.waitFor({...field,valueEquals:field.name}, {timeoutMs:180,intervalMs:50}); }
        catch (e) { if (!e.message.startsWith('Timed out')) throw e; timedOut = true; }
        if (!timedOut) throw Error('field label passed as value; ids='+draft.id+','+save.id);
        const wanted = '本地草稿 🌱';
        const receipt = await app.setValue(draft, wanted);
        if (!receipt.submitted || !receipt.verified) throw Error('draft not confirmed');
        const [current, live] = await app.waitForAll([
            {control:draft, valueEquals:wanted}, {control:save, enabled:true}
        ], {stableMs:300, timeoutMs:4500, intervalMs:50});
        if (live === save || current.value !== wanted || live.index === save.index) throw Error('reference not refreshed');
        let stale = false;
        try { await app.click(save); }
        catch (e) { if (!e.message.startsWith('STALE_TARGET')) throw e; stale = true; }
        if (!stale) throw Error('old reference was silently reused');
        const sent = await app.clickAndWait(live, '确认完成', {timeoutMs:3000,intervalMs:50});
        if (!sent.submitted || !sent.statusObserved) throw Error('missing confirmation');
    "#;
    run_webview_form(FORM, SCRIPT, "done|inputs=1|clicks=1|early=0");
}

/// 在取回新引用后才插入同 ID 的禁用按钮。不移动原按钮，单靠位置复核无法识别这个变化。
#[test]
#[ignore = "requires Windows WebView2; nonactivating test page, no screenshots or physical input"]
fn webview2_reflow_ambiguity() {
    const FORM: &str = r#"<!DOCTYPE html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'">
        <input id="draft" aria-label="测试草稿">
        <button id="action">提交测试</button>
        <button id="renamed">原操作</button>
        <input id="guard" type="password" aria-label="受保护输入" value="private-fixture">
        <input id="long" aria-label="长文本">
        <button id="report">核对次数</button>
        <p id="status">尚未填写</p>
        <script>
        const field = document.getElementById('draft'), original = document.getElementById('action');
        const status = document.getElementById('status'), changed = document.getElementById('renamed');
        document.getElementById('long').value = '字'.repeat(200) + '尾部';
        let traps = 0, inputs = 0, reports = 0;
        original.onclick = changed.onclick = () => traps++;
        field.oninput = () => {
            inputs++;
            const duplicate = document.createElement('button');
            duplicate.id = original.id;
            duplicate.disabled = true;
            duplicate.textContent = '另一个按钮';
            duplicate.onclick = () => traps++;
            document.body.appendChild(duplicate);
            changed.textContent = '新操作';
            status.textContent = '重建完成';
        };
        document.getElementById('report').onclick = () => {
            reports++;
            status.textContent = '次数已核对';
            document.title = 'checked|inputs='+inputs+'|reports='+reports+'|traps='+traps;
        };
        document.title = 'ready';
        </script>"#;
    const SCRIPT: &str = r#"
        async function denied(promise, code) {
            try { await promise; }
            catch (e) { if (e.message.startsWith(code)) return; throw e; }
            throw Error('missing rejection: ' + code);
        }
        const [draft, original, changed, long] = await app.waitForAll([
            {role:'field',id:'draft',exact:true}, {role:'button',id:'action',exact:true},
            {role:'button',id:'renamed',exact:true}, {role:'field',id:'long',exact:true}
        ], {intervalMs:60,timeoutMs:5000});
        if (!original.canRelocate || !long.valueTruncated) throw Error('missing identity or clipping marker');
        const fresh = await app.waitFor({control:original,enabled:true});
        await denied(app.waitFor({role:'field',id:'guard',exact:true,valueEquals:''}), 'SECURE_TARGET');
        await denied(app.waitFor({control:long,valueEquals:'字'.repeat(200)}, {timeoutMs:180,intervalMs:50}), 'Timed out');
        await app.setValue(draft, '本地检查');
        await app.waitForAll([{role:'text',name:'重建完成',exact:true},{control:draft,valueEquals:'本地检查'}]);
        await denied(app.waitFor({control:original,enabled:true}), 'AMBIGUOUS_TARGET');
        await denied(app.waitFor({control:changed}), 'STALE_TARGET');
        const current = await app.waitFor({role:'button', name:'提交测试',exact:true});
        if (current.canRelocate || current.index !== fresh.index || JSON.stringify(current.bounds) !== JSON.stringify(fresh.bounds)) throw Error('unexpected identity or geometry');
        await denied(app.click(fresh), 'AMBIGUOUS_TARGET');
        await denied(app.clickAndWait(fresh,'不会出现'), 'AMBIGUOUS_TARGET');
        await app.clickAndWait({role:'button',id:'report',exact:true},'次数已核对');
    "#;
    run_webview_form(FORM, SCRIPT, "checked|inputs=1|reports=1|traps=0");
}

/// 同名项分处概览截断线两侧，真正的编辑框、密码框和状态均在尾部。
#[test]
#[ignore = "requires Windows WebView2; nonactivating local page, no screenshots or physical input"]
fn webview2_large_semantic() {
    const FORM: &str = r#"<!DOCTYPE html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
        <style>#rows{display:grid;grid-template-columns:repeat(26,12px)}#rows button{width:10px;height:10px;padding:0}</style>
        <button class="trap">同名操作</button><div id="rows"></div>
        <section aria-label="末尾"><div role="group" aria-label="详情">
          <button class="trap">同名操作</button>
          <input aria-label="尾部密码" type="password" value="masked-private">
          <input aria-label="尾部草稿" id="draft">
          <button id="apply">确认草稿</button><p id="status">原有提示</p>
        </div></section>
        <script>
        const rows = document.getElementById('rows');
        for(let i=0;i<260;i++) {
          const button = document.createElement('button');
          button.setAttribute('aria-label','选项 '+i);
          rows.appendChild(button);
        }
        let inputs=0, clicks=0, traps=0;
        for (const b of document.querySelectorAll('button')) b.onclick = () => traps++;
        const draft = document.getElementById('draft');
        draft.oninput = () => {
          inputs++;
          rows.firstElementChild.remove();
          document.getElementById('status').textContent='重排完成';
        };
        document.getElementById('apply').onclick = () => {
          clicks++;
          document.getElementById('status').textContent='尾部已确认';
          document.title='done|inputs='+inputs+'|clicks='+clicks+'|traps='+traps+'|match='+(draft.value==='跨页草稿 🌱');
        };
        document.title='ready';
        </script>"#;
    const SCRIPT: &str = r#"
        async function denied(p, expected) {
            try { await p; } catch (e) { if (e.message.startsWith(expected)) return; throw e; }
            throw Error('missing rejection: ' + expected);
        }
        const dup = {role:'button',name:'同名操作',exact:true};
        const field = {role:'field',name:'尾部草稿',exact:true};
        const button = {role:'button',name:'确认草稿',exact:true};
        let ax;
        for (let i=0;i<20;i++) {
            ax = await app.getAXState();
            if (ax.truncated) break;
            await cua.sleep(75);
        }
        if (!ax.truncated || ax.controls.length !== 220 || ax.controls.filter(c=>c.name==='同名操作').length !== 1 || ax.controls.some(c=>c.name==='尾部草稿')) throw Error('unexpected overview');
        const results = await app.query(field);
        if (results.length !== 1 || results[0].index < 220) throw Error('tail target missing: overview=' + ax.controls.length + ', hits=' + results.length);
        const matches = await app.query(dup);
        if (matches.length !== 2 || matches[0].index >= 220 || matches[1].index < 220) throw Error('duplicate lost');
        const first = ax.controls.find(c=>c.name===dup.name && c.role===dup.role);
        if (first.index !== matches[0].index || JSON.stringify(first.path) !== JSON.stringify(matches[0].path)) throw Error('query changed original path');
        await denied(app.click(results[0].index), 'STALE_TARGET');
        if ((await app.query({...dup,limit:1})).length !== 1) throw Error('limit failed');
        await denied(app.click({...dup,limit:1}), 'AMBIGUOUS_TARGET');
        await denied(app.waitForAll([field,dup]), 'AMBIGUOUS_TARGET');
        const [save, secret] = await app.waitForAll([button, {role:'field',name:'尾部密码',exact:true}], {timeoutMs:2000});
        if (!secret.secure || 'value' in secret) throw Error('password exposure');
        await denied(app.setValue(secret,'blocked'), 'SECURE_TARGET');
        await denied(app.clickAndWait(save,'原有提示'), 'STATUS_ALREADY_PRESENT');
        const write = await app.setValue(results[0],'跨页草稿 🌱');
        if (!write.submitted || !write.verified) throw Error('write not verified');
        await app.waitForAll([{role:'text',name:'重排完成',exact:true}, {role:'field',text:'跨页草稿 🌱',exact:true}],{timeoutMs:2500});
        await denied(app.click(save),'STALE_TARGET');
        const sent = await app.clickAndWait(button,'尾部已确认',{timeoutMs:3000,intervalMs:75});
        if (!sent.statusObserved || sent.verified || sent.via!=='uia-invoke') throw Error('unexpected receipt');
    "#;
    run_webview_form(FORM, SCRIPT, "done|inputs=1|clicks=1|traps=0|match=true");
}

/// 一项可见不代表唯一，零项也不代表不存在。仅显式选择的计数按钮可以被调用。
#[test]
#[ignore = "requires Windows WebView2; nonactivating local page, no screenshots or physical input"]
fn webview2_locator_budget() {
    const FORM: &str = r#"<!DOCTYPE html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
        <style>#rows{display:grid;grid-template-columns:repeat(100,5px)}#rows button{width:4px;height:4px;padding:0}</style>
        <button id="report">核对计数</button><button>跨界操作</button><div id="rows"></div>
        <button>跨界操作</button><button>末尾独有</button><p>末尾已有状态</p>
        <script>
        const rows = document.getElementById('rows');
        for (let i=0;i<4100;i++) {
          const button = document.createElement('button');
          button.setAttribute('aria-label','干扰项 '+i);
          rows.appendChild(button);
        }
        let reports=0, traps=0;
        document.addEventListener('click', event => {
          if (event.target.id !== 'report') { traps++; return; }
          document.title='checked|reports='+(++reports)+'|traps='+traps;
        });
        document.title='ready';
        </script>"#;
    const SCRIPT: &str = r#"
        async function incomplete(action, label) {
            try { await action; } catch (e) { if (e.message.startsWith('INCOMPLETE_SNAPSHOT')) return; throw e; }
            throw Error('incomplete scan accepted: ' + label);
        }
        const head = {role:'button', name:'核对计数', exact:true};
        const dup = {role:'button', name:'跨界操作', exact:true};
        const tail = {role:'button', name:'末尾独有', exact:true};
        let report;
        for (let i=0;i<20;i++) {
            const ax = await app.getAXState();
            report = ax.controls.find(c=>c.name===head.name && c.role===head.role);
            if (ax.truncated && report) break;
            await cua.sleep(75);
        }
        if (!report) throw Error('head missing');
        await incomplete(app.click(dup), 'hidden duplicate');
        await incomplete(app.clickAndWait(report,'末尾已有状态'), 'status precondition');
        await incomplete(app.query(tail), 'empty discovery');
        await incomplete(app.click(tail), 'zero matches');
        await incomplete(app.waitForAll([tail,head],{timeoutMs:500}), 'batch');
        const partial = await app.query(head);
        if (partial.length !== 1 || partial[0].snapshotTruncated !== true) throw Error('missing partial-result flag');
        const receipt = await app.click(partial[0]);
        if (!receipt.submitted || receipt.via !== 'uia-invoke') throw Error('counter was not invoked');
    "#;
    run_webview_form(FORM, SCRIPT, "checked|reports=1|traps=0");
}

fn run_webview_form(html: &'static str, script: &'static str, expected: &'static str) {
    use std::sync::mpsc;
    use tao::event::Event;
    use tao::event_loop::{ControlFlow, EventLoopBuilder};
    use tao::platform::{
        run_return::EventLoopExtRunReturn,
        windows::{EventLoopBuilderExtWindows, WindowExtWindows},
    };
    use tao::window::WindowBuilder;
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, HWND_BOTTOM, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW,
    };
    let page = Page::new();
    let mut events = EventLoopBuilder::<()>::with_user_event()
        .with_any_thread(true)
        .build();
    let host = WindowBuilder::new()
        .with_visible(false)
        .with_focusable(false)
        .with_focused(false)
        .with_decorations(false)
        .with_title(&page.id)
        .with_inner_size(tao::dpi::LogicalSize::new(640, 360))
        .build(&events)
        .unwrap();
    let handle = host.hwnd();
    let mut context = wry::WebContext::new(Some(page.dir.clone()));
    let (send, titles) = mpsc::channel();
    let _view = wry::WebViewBuilder::new_with_web_context(&mut context)
        .with_focused(false)
        .with_document_title_changed_handler(move |s| {
            let _ = send.send(s);
        })
        .with_html(html)
        .build(&host)
        .unwrap();
    // SAFETY: 本线程持有该测试窗口，显示时保持在底层，不置前、不改变输入焦点。
    unsafe {
        SetWindowPos(
            window::hwnd(handle),
            Some(HWND_BOTTOM),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | SWP_NOACTIVATE,
        )
        .unwrap();
    }
    let done = events.create_proxy();
    let worker = thread::spawn(move || {
        let result = std::panic::catch_unwind(move || {
            let timeout = Duration::from_secs(8);
            let start = Instant::now();
            loop {
                if titles
                    .recv_timeout(timeout.saturating_sub(start.elapsed()))
                    .unwrap()
                    == "ready"
                {
                    break;
                }
            }
            // 页面标题就绪早于隐藏宿主的子窗口稳定。只在两次连续确认同一身份后登记；
            // 这里仍只查询本进程自建的句柄，绝不重试已开始的动作。
            let mut previous = None;
            let targets = loop {
                assert!(
                    start.elapsed() < timeout,
                    "WebView2 fixture did not stabilize"
                );
                let targets = window::fixture_target(handle).unwrap();
                let identity = match targets.as_slice() {
                    [target] => {
                        assert!(!target.foreground, "fixture unexpectedly activated");
                        target
                            .webview
                            .filter(|_| window::validate_target(target).is_ok())
                    }
                    _ => None,
                };
                if identity.is_some() && identity == previous {
                    break targets;
                }
                previous = identity;
                thread::sleep(Duration::from_millis(40));
            };
            let token = register_matched_windows(targets)[0]["window"]
                .as_str()
                .unwrap()
                .to_string();
            let elapsed = super::fixture_tests::run_background_script(&token, script);
            let report = titles.recv_timeout(timeout).unwrap();
            assert_eq!(report, expected);
            eprintln!(
                "WebView2 {}: {report}, {elapsed:?}, captures=0",
                wry::webview_version().unwrap()
            );
        });
        done.send_event(()).unwrap();
        result
    });
    events.run_return(|event, _, control| {
        *control = if matches!(event, Event::UserEvent(())) {
            ControlFlow::Exit
        } else {
            ControlFlow::Wait
        };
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
