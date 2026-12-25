use super::*;
use crate::config::settings::ComputerUseInputMode::{Auto, Background};
use windows::Win32::Foundation::POINT;

#[test]
fn input_space_never_uses_another_tasks_scale_or_a_moved_frame() {
    let intent = Uuid::new_v4();
    let obs = Observation {
        id: "fixture".into(),
        intent,
        controls: Vec::new(),
        tiles: Default::default(),
        width: 200,
        height: 100,
        bounds: [-400, 20, 400, 200],
    };
    let own = WindowInputSpace::new(obs.bounds, Some(&obs), Some(intent));
    assert_eq!(own.point(90, 40).unwrap(), POINT { x: -219, y: 101 });
    assert!(own.point(200, 40).is_err());
    for other in [None, Some(Uuid::new_v4())] {
        let fresh = WindowInputSpace::new(obs.bounds, Some(&obs), other);
        assert!(fresh.observation.is_none());
        assert_eq!(fresh.point(90, 40).unwrap(), POINT { x: -310, y: 60 });
        assert!(fresh.point(400, 40).is_err());
        assert!(fresh.point(90, -1).is_err());
    }
    let moved = WindowInputSpace::new([10, 20, 400, 200], Some(&obs), Some(intent));
    assert!(moved.observation.is_none());
    assert_eq!(moved.point(90, 40).unwrap(), POINT { x: 100, y: 60 });
}

#[test]
fn never_resubmit_successful_or_possibly_delivered_input() {
    for external in [None, Some(Arc::new(AtomicBool::new(false)))] {
        let dispatch = InputDispatch::new(CancellationToken::new(), external.clone(), None);
        let missed = || Err::<(), String>("not delivered".into());
        assert!(dispatch
            .background_result(missed(), Auto)
            .unwrap()
            .is_none());
        assert!(dispatch.background_result(missed(), Background).is_err());
        assert!(!dispatch.can_retry_input("secure text"));
        dispatch.commit().unwrap();
        assert_eq!(
            dispatch
                .background_result(Ok("window-message"), Auto)
                .unwrap(),
            Some("window-message")
        );
        assert!(dispatch.background_result(missed(), Auto).is_err());
        assert!(!dispatch.can_retry_input("unknown outcome"));
        if let Some(flag) = external {
            assert!(flag.load(Ordering::Acquire));
        }
    }
    let stop = CancellationToken::new();
    let dispatch = InputDispatch::new(stop.clone(), None, None);
    stop.cancel();
    assert!(dispatch.commit().is_err());
    assert!(!dispatch.can_retry_input("no receipt"));
}

#[test]
fn detects_chromium_and_webview2_windows_for_foreground_click_routing() {
    let base = Target {
        hwnd: 1,
        root_hwnd: 1,
        webview: None,
        pid: 1,
        start_time: 1,
        class: "Edit".into(),
        title: "Notepad".into(),
        process: "notepad.exe".into(),
        bounds: [0, 0, 100, 100],
        minimized: false,
        foreground: false,
    };
    assert!(!is_chromium_window(&base));
    let mut electron = base.clone();
    electron.class = "Chrome_WidgetWin_1".into();
    assert!(is_chromium_window(&electron));
    let mut webview = base;
    webview.webview = Some((2, 3, 4));
    assert!(is_chromium_window(&webview));
}
