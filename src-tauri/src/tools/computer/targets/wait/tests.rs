use super::*;
use serde_json::json;
use std::cell::Cell;

fn request() -> Value {
    json!({"window":"w", "filters":[{"id":"save","enabled":true},{"id":"draft","valueEquals":"草稿"}],
        "wait":{"timeoutMs":600,"intervalMs":50,"stableMs":100}})
}

fn frame() -> Value {
    json!({"window":"w", "truncated":false,"controls":[
        {"role":"field","index":5,"id":"draft","value":"草稿"},
        {"role":"button","index":6,"id":"save","enabled":true,"path":[1,3],"bounds":{"x":0,"y":5,"width":10,"height":10}}]})
}

#[test]
fn stable_time_restarts_for_the_whole_group_and_only_returns_the_last_frame() {
    let clock = Cell::new(Duration::ZERO);
    let mut reads = 0;
    let result = poll(
        &request(),
        || false,
        |_| {
            reads += 1;
            let mut current = frame();
            let ms = clock.get().as_millis();
            if ms == 50 {
                current["controls"][1]["enabled"] = json!(false);
            }
            if ms == 150 {
                current["controls"][0]["value"] = json!("校验中");
            }
            if ms == 250 {
                current["controls"].as_array_mut().unwrap().pop();
            }
            if ms >= 350 {
                current["controls"][1]["path"] = json!([1, 4]);
            }
            if ms >= 400 {
                current["controls"][1]["bounds"]["x"] = json!(30);
            }
            Ok(current)
        },
        || clock.get(),
        |dt| clock.set(clock.get() + dt),
    )
    .unwrap();
    assert_eq!(clock.get().as_millis(), 500);
    assert_eq!(reads, 11);
    assert_eq!(result[0]["center"]["x"], 35);
    assert_eq!(result[0]["path"], json!([1, 4]));
    assert_eq!(result[1]["value"], "草稿");
}

#[test]
fn pending_wait_checks_cancellation_and_does_not_accept_late_results() {
    let clock = Cell::new(Duration::ZERO);
    for cancel in [true, false] {
        clock.set(Duration::ZERO);
        let mut reads = 0;
        let err = poll(
            &request(),
            || cancel && clock.get().as_millis() >= 55,
            |_| {
                reads += 1;
                if !cancel {
                    clock.set(Duration::from_millis(620));
                }
                Ok(frame())
            },
            || clock.get(),
            |dt| clock.set(clock.get() + dt),
        )
        .unwrap_err();
        if cancel {
            assert!(err.starts_with("cancelled"));
            assert_eq!(reads, 2);
            assert!(clock.get().as_millis() < 100);
        } else {
            assert_eq!(err, TIMEOUT);
            assert_eq!(reads, 1);
        }
    }
    let stopped = Cell::new(false);
    let mut args = request();
    args["wait"]["stableMs"] = json!(0);
    assert!(run_query(
        &args,
        || stopped.get(),
        |_| {
            stopped.set(true);
            Ok(frame())
        }
    )
    .unwrap_err()
    .starts_with("cancelled"));
}

#[test]
fn ambiguous_incomplete_or_other_window_aborts_without_further_polling() {
    let mut current = frame();
    current["controls"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"save","enabled":false}));
    let mut partial = frame();
    partial["truncated"] = json!(true);
    let mut wrong = frame();
    wrong["window"] = json!("other");
    for (bad, reason) in [
        (current, "AMBIGUOUS_TARGET"),
        (partial, "INCOMPLETE_SNAPSHOT"),
        (wrong, "STALE_TARGET"),
    ] {
        let clock = Cell::new(Duration::ZERO);
        let mut reads = 0;
        let err = poll(
            &request(),
            || false,
            |_| {
                reads += 1;
                Ok(if reads == 2 { bad.clone() } else { frame() })
            },
            || clock.get(),
            |dt| clock.set(clock.get() + dt),
        )
        .unwrap_err();
        assert!(err.starts_with(reason));
        assert_eq!(reads, 2);
    }
    for invalid in [json!(-1), json!(600), json!(1.5), json!("50")] {
        let mut args = request();
        args["wait"]["stableMs"] = invalid;
        assert!(
            run_query(&args, || false, |_| panic!("invalid wait must not scan"))
                .unwrap_err()
                .starts_with("INVALID_SELECTOR")
        );
    }
}
