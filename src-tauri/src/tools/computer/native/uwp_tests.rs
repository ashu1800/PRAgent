//! 只对测试新启动的 Windows 计算器实例操作，控制台输出区分消息投递和界面生效。
use super::tests::{call, observe, text, wait_for};
use super::*;
use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{LPARAM, WPARAM};
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_LOCAL_SERVER};
use windows::Win32::UI::Shell::{
    ApplicationActivationManager, IApplicationActivationManager, AO_NONE,
};
use windows::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_CLOSE};

struct Calculator(Target);

impl Drop for Calculator {
    fn drop(&mut self) {
        if window::validate_target(&self.0).is_ok() {
            // 仅向本次激活且身份未变的窗口发关闭消息。
            unsafe {
                let _ = PostMessageW(
                    Some(window::hwnd(self.0.hwnd)),
                    WM_CLOSE,
                    WPARAM(0),
                    LPARAM(0),
                );
            }
        }
    }
}

fn control<'a>(tree: &'a Value, id: &str) -> Option<&'a Value> {
    if tree["id"] == id {
        return Some(tree);
    }
    tree.get("nodes")
        .or_else(|| tree.get("children"))?
        .as_array()?
        .iter()
        .find_map(|node| control(node, id))
}

fn display(tree: &Value) -> String {
    let node = control(tree, "CalculatorResults").expect("CalculatorResults");
    let label = node["value"]
        .as_str()
        .or_else(|| node["name"].as_str())
        .unwrap();
    label
        .trim_end_matches('.')
        .split_whitespace()
        .next_back()
        .unwrap()
        .to_string()
}

#[test]
#[ignore = "requires Windows Calculator in standard mode and an interactive desktop"]
fn calculator() {
    let exe = "CalculatorApp.exe";
    assert!(
        !window::enumerate()
            .unwrap()
            .iter()
            .any(|t| t.process.eq_ignore_ascii_case(exe)),
        "已有计算器窗口，取消测试"
    );
    let launched = std::time::SystemTime::now();
    let pid = with_com(|| unsafe {
        let manager: IApplicationActivationManager =
            CoCreateInstance(&ApplicationActivationManager, None, CLSCTX_LOCAL_SERVER)
                .map_err(|e| e.to_string())?;
        manager
            .ActivateApplication(
                w!("Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"),
                PCWSTR::null(),
                AO_NONE,
            )
            .map_err(|e| e.to_string())
    })
    .unwrap();
    let mut token = None;
    assert!(
        wait_for(
            || {
                let listed = text(&call("computer_windows", json!({})).unwrap());
                token = listed["windows"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|w| w["pid"] == pid && w["process"] == exe)
                    .map(|w| w["window"].as_str().unwrap().to_owned());
                token.is_some()
            },
            15
        ),
        "未找到刚激活的计算器"
    );
    let token = token.unwrap();
    let target = get_entry(&token).unwrap().target;
    let ticks = launched
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos()
        / 100
        + 116444736000000000;
    assert!(
        u128::from(target.start_time) >= ticks,
        "计算器复用了原有进程，取消测试"
    );
    let guard = Calculator(target);
    eprintln!(
        "Calculator pid={pid}, class={}, core={}",
        guard.0.class, guard.0.root_hwnd
    );
    assert_eq!(guard.0.class, "ApplicationFrameWindow");
    assert_ne!(guard.0.hwnd, guard.0.root_hwnd);
    assert!(window_label(&token).unwrap().contains(exe));
    let args = json!({"window":token});
    let inspect = || {
        call("computer_inspect", args.clone())
            .map(|out| text(&out))
            .unwrap()
    };
    assert!(
        wait_for(|| control(&inspect(), "num1Button").is_some(), 12),
        "需使用标准计算器"
    );
    let img = observe(&token);
    assert!(img.pixels().any(|p| p.0 != [0; 3]));
    eprintln!("UWP screenshot {:?}", img.dimensions());
    let tree = inspect();
    assert_eq!(tree["coordinateSpace"], "screenshot");
    assert_eq!(display(&tree), "0");
    let click = |id: &str, expected: &str| {
        let tree = inspect();
        let b = &control(&tree, id).unwrap_or_else(|| panic!("no {id}"))["bounds"];
        let x = b["x"].as_i64().unwrap() + b["width"].as_i64().unwrap() / 2;
        let y = b["y"].as_i64().unwrap() + b["height"].as_i64().unwrap() / 2;
        let via = text(&call("computer_click", json!({"window":token,"x":x,"y":y})).unwrap());
        assert!(
            wait_for(|| display(&inspect()) == expected, 3),
            "{id}: via={via}, actual={}",
            display(&inspect())
        );
        eprintln!("{id} via {} => {expected}", via["via"]);
    };
    click("num1Button", "1");
    click("plusButton", "1");
    click("num2Button", "2");
    click("equalButton", "3");
    call("computer_type", json!({"window":token,"text":"5"})).unwrap();
    assert!(
        wait_for(|| display(&inspect()) == "5", 2),
        "number input was ignored"
    );
    call("computer_key", json!({"window":token,"key":"backspace"})).unwrap();
    let handled = wait_for(|| display(&inspect()) == "0", 1);
    eprintln!("direct Backspace handled={handled}");
    if !handled {
        assert_eq!(display(&inspect()), "5");
        click("backSpaceButton", "0");
    }
    eprintln!("scroll: N/A (standard keypad)");
    drop(guard);
    assert!(wait_for(
        || window::validate_target(&get_entry(&token).unwrap().target).is_err(),
        5
    ));
    assert!(call("computer_observe", args).is_err());
}
