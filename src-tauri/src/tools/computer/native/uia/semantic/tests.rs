use super::*;
use std::cell::Cell;

fn dispatch() -> InputDispatch {
    InputDispatch::new(CancellationToken::new(), None, Some(Uuid::new_v4()))
}

#[test]
fn only_semantic_targets_take_the_native_route() {
    use ComputerUseInputMode::{Auto, Background, Foreground};
    let args = json!({"target":{"selector":{"name":"确定"}}});
    for mode in [Auto, Background] {
        assert!(eligible("click", &args, mode));
        assert!(eligible("set_value", &args, mode));
        assert!(eligible("select_option", &args, mode));
        assert!(!eligible("drag", &args, mode));
        assert!(!eligible("click", &json!({"x":4,"y":8}), mode));
        assert!(!eligible("click", &json!({"target":{},"count":2}), mode));
        assert!(!eligible(
            "click",
            &json!({"target":{},"button":"right"}),
            mode
        ));
    }
    assert!(!eligible("click", &args, Foreground));
    assert!(!eligible("select_option", &args, Foreground));
    assert_eq!(operation("click", "checkbox"), Some(Operation::Toggle));
    assert_eq!(operation("click", "button"), Some(Operation::Invoke));
    assert_eq!(operation("click", "radio"), Some(Operation::Select));
    assert_eq!(operation("set_value", "field"), Some(Operation::Write));
    assert_eq!(operation("set_value", "button"), None);
    assert_eq!(
        operation("select_option", "combobox"),
        Some(Operation::Choose)
    );
    assert_eq!(operation("select_option", "list"), Some(Operation::Choose));
    for role in ["row", "menuitem", "button", "field", "group"] {
        assert_eq!(operation("select_option", role), None);
    }
    assert_eq!(operation("click", "field"), None);
}

#[test]
fn set_expanded_requires_semantic_target_and_boolean() {
    use ComputerUseInputMode::{Auto, Background, Foreground};
    let args = json!({"target":{"selector":{"role":"treeitem"}},"expanded":true});
    for mode in [Auto, Background] {
        assert!(eligible("set_expanded", &args, mode));
    }
    assert_eq!(
        operation("set_expanded", "row"),
        Some(Operation::ExpandCollapse)
    );
    for kind in ["window", "combobox", "list", "button", "menuitem"] {
        assert_eq!(operation("set_expanded", kind), None);
    }
    for (mode, params) in [
        (Foreground, args),
        (Auto, json!({"x":1,"y":2,"expanded":true})),
        (Auto, json!({"target":[1,2],"expanded":true})),
        (Background, json!({"target":{},"expanded":"true"})),
        (Background, json!({"target":{}})),
    ] {
        let result = attempt(
            "set_expanded",
            &params,
            mode,
            Uuid::new_v4(),
            &CancellationToken::new(),
            Instant::now(),
        );
        assert!(matches!(result, Err(ref e) if e.starts_with("INVALID_TARGET")));
    }
}

#[test]
fn set_expanded_only_retries_reads_and_never_falls_back() {
    let op = Operation::ExpandCollapse;
    let d = dispatch();
    let result = set_binary(
        &d,
        op,
        false,
        true,
        || Ok(()),
        || {
            d.cancel.cancel();
            Some(true)
        },
    );
    assert!(matches!(result, Err(ref e) if e.starts_with("OUTCOME_UNKNOWN")));
    for wanted in [true, false] {
        for before in [true, false] {
            let mut sends = 0;
            let mut reads = 0;
            let result = set_binary(
                &dispatch(),
                op,
                before,
                wanted,
                || {
                    sends += 1;
                    Ok(())
                },
                || {
                    reads += 1;
                    Some(if reads == 1 { before } else { wanted })
                },
            )
            .unwrap();
            let Attempt::Done(receipt) = result else {
                panic!("unexpected fallback")
            };
            assert_eq!(
                receipt,
                json!({"ok":true,"via":"uia-expand-collapse","verified":true,"submitted":before!=wanted,"expanded":wanted})
            );
            assert_eq!(
                (sends, reads),
                if before == wanted { (0, 0) } else { (1, 2) }
            );
        }
        let d = dispatch();
        d.cancel.cancel();
        assert!(set_binary(&d, op, false, wanted, || panic!(), || panic!()).is_err());
        let d = dispatch();
        let error = set_binary(&d, op, !wanted, wanted, || Ok(()), || None)
            .err()
            .unwrap();
        assert!(error.starts_with("OUTCOME_UNKNOWN"));
        assert!(!d.can_retry_input(&error));
    }
}

#[test]
fn scroll_into_view_requires_a_control_and_never_falls_back() {
    use ComputerUseInputMode::{Auto, Background, Foreground};
    let args = json!({"target":{"selector":{"role":"row"}}});
    for mode in [Auto, Background] {
        assert!(eligible("scroll_into_view", &args, mode));
    }
    assert_eq!(
        operation("scroll_into_view", "row"),
        Some(Operation::Reveal)
    );
    assert_eq!(operation("scroll_into_view", "window"), None);
    for (mode, params) in [
        (Foreground, args),
        (Auto, json!({"x":2,"y":3})),
        (Background, json!({"target":[1,2]})),
    ] {
        let result = attempt(
            "scroll_into_view",
            &params,
            mode,
            Uuid::new_v4(),
            &CancellationToken::new(),
            Instant::now(),
        );
        assert!(matches!(result, Err(ref e) if e.starts_with("INVALID_TARGET")));
    }
}

#[test]
fn scroll_into_view_only_retries_readback_and_stops_on_cancellation() {
    let d = dispatch();
    let sent = Cell::new(0);
    let mut reads = 0;
    let result = perform(
        &d,
        Operation::Reveal,
        || {
            sent.set(sent.get() + 1);
            Ok(())
        },
        || {
            reads += 1;
            Some(reads == 2)
        },
    )
    .unwrap();
    let Attempt::Done(receipt) = result else {
        panic!("unexpected fallback")
    };
    assert_eq!(
        receipt,
        json!({"ok":true,"via":"uia-scroll-item","submitted":true,"verified":true})
    );
    assert_eq!((sent.get(), reads), (1, 2));
    let d = dispatch();
    d.cancel.cancel();
    assert!(perform(&d, Operation::Reveal, || panic!(), || panic!()).is_err());
    let d = dispatch();
    let error = perform(
        &d,
        Operation::Reveal,
        || {
            d.cancel.cancel();
            Ok(())
        },
        || panic!(),
    )
    .err()
    .unwrap();
    assert!(error.starts_with("OUTCOME_UNKNOWN"));
    assert!(!d.can_retry_input(&error));
}

#[test]
fn select_option_has_no_coordinate_or_foreground_fallback() {
    use ComputerUseInputMode::{Auto, Background, Foreground};
    for (mode, params, code) in [
        (
            Foreground,
            json!({"target":{"selector":{"role":"list"}},"label":"选项"}),
            "INVALID_TARGET",
        ),
        (Auto, json!({"x":2,"y":3,"label":"选项"}), "INVALID_TARGET"),
        (
            Background,
            json!({"target":{},"label":true}),
            "INVALID_SELECTOR",
        ),
        (
            Background,
            json!({"target":{},"label":" \n"}),
            "INVALID_SELECTOR",
        ),
        (
            Auto,
            json!({"target":{},"label":"x\0y"}),
            "INVALID_SELECTOR",
        ),
        (
            Auto,
            json!({"target":{},"label":"🌱".repeat(201)}),
            "INVALID_SELECTOR",
        ),
    ] {
        assert!(
            matches!(attempt("select_option", &params, mode, Uuid::new_v4(), &CancellationToken::new(), Instant::now()),Err(ref e) if e.starts_with(code)),
            "{code}"
        );
    }
    let label = "🌱".repeat(200);
    assert_eq!(choice::label(&json!(label)).unwrap(), label);
}

#[test]
fn new_status_requires_a_complete_unambiguous_precondition() {
    let mut snapshot = json!({"truncated":false,"controls":[
        {"role":"text","name":"已保存副本"}, {"role":"button","name":"已保存"}
    ]});
    assert!(check_new_status(&snapshot, &json!("已保存")).is_ok());
    assert!(check_new_status(&snapshot, &json!("已保存副本"))
        .unwrap_err()
        .starts_with("STATUS_ALREADY_PRESENT"));
    for invalid in [json!(" "), json!(false), json!("x".repeat(201))] {
        assert!(check_new_status(&snapshot, &invalid)
            .unwrap_err()
            .starts_with("INVALID_SELECTOR"));
    }
    snapshot["truncated"] = json!(true);
    assert!(check_new_status(&snapshot, &json!("已保存"))
        .unwrap_err()
        .starts_with("INCOMPLETE_SNAPSHOT"));
    snapshot["truncated"] = json!(false);
    snapshot["controls"][1] = snapshot["controls"][0].clone();
    assert!(check_new_status(&snapshot, &json!("已保存副本"))
        .unwrap_err()
        .starts_with("AMBIGUOUS_TARGET"));
    let args = json!({"target":{"selector":{"role":"button"}},"status":"已保存"});
    assert!(
        matches!(attempt("invoke_for_status", &args, ComputerUseInputMode::Foreground, Uuid::new_v4(), &CancellationToken::new(), Instant::now()),Err(ref e) if e.starts_with("INVALID_TARGET"))
    );
    assert_eq!(operation("invoke_for_status", "checkbox"), None);
}

#[test]
fn invoke_only_proves_submission() {
    let Attempt::Done(receipt) = perform(
        &dispatch(),
        Operation::Invoke,
        || Ok(()),
        || panic!("no readback"),
    )
    .unwrap() else {
        panic!()
    };
    assert_eq!(
        receipt,
        json!({"ok":true,"via":"uia-invoke","submitted":true,"verified":false})
    );
}

#[test]
fn delayed_control_readback_sends_once_and_never_echoes_text() {
    let sent = Cell::new(0);
    let reads = Cell::new(0);
    let result = perform(
        &dispatch(),
        Operation::Write,
        || {
            sent.set(sent.get() + 1);
            Ok(())
        },
        || {
            reads.set(reads.get() + 1);
            Some(reads.get() == 2)
        },
    )
    .unwrap();
    let Attempt::Done(receipt) = result else {
        panic!()
    };
    assert_eq!(
        receipt,
        json!({"ok":true,"via":"uia-set-value","submitted":true,"verified":true})
    );
    assert_eq!((sent.get(), reads.get()), (1, 2));
}

#[test]
fn cancellation_and_unconfirmed_results_never_fall_back() {
    let d = dispatch();
    d.cancel.cancel();
    assert!(perform(&d, Operation::Toggle, || panic!(), || panic!()).is_err());
    let d = dispatch();
    let error = perform(&d, Operation::Toggle, || Ok(()), || None)
        .err()
        .unwrap();
    assert!(error.starts_with("OUTCOME_UNKNOWN"));
    assert!(!d.can_retry_input(&error));
    let d = dispatch();
    let error = perform(&d, Operation::Select, || Ok(()), || Some(false))
        .err()
        .unwrap();
    assert!(error.starts_with("READBACK_MISMATCH"));
    assert!(!d.can_retry_input(&error));
    let d = dispatch();
    let error = perform(
        &d,
        Operation::Invoke,
        || Err(windows::core::Error::empty()),
        || panic!(),
    )
    .err()
    .unwrap();
    assert!(error.starts_with("OUTCOME_UNKNOWN"));
    assert!(!d.can_retry_input(&error));
}

#[test]
fn checkbox_requests_are_idempotent_and_never_guess_indeterminate_states() {
    let sent = Cell::new(0);
    for (before, desired, submits) in [
        (false, true, true),
        (true, true, false),
        (true, false, true),
        (false, false, false),
    ] {
        let d = dispatch();
        let result = set_checked(
            &d,
            Some(before),
            desired,
            || {
                sent.set(sent.get() + 1);
                Ok(())
            },
            || Some(desired),
        )
        .unwrap();
        let Attempt::Done(receipt) = result else {
            panic!("must not fall back to coordinates")
        };
        assert_eq!(receipt["submitted"], submits);
        assert_eq!(receipt["verified"], true);
        assert_eq!(receipt["checked"], desired);
    }
    assert_eq!(sent.get(), 2);
    assert!(set_checked(&dispatch(), None, true, || panic!(), || panic!()).is_err());
    let cancelled = dispatch();
    cancelled.cancel.cancel();
    assert!(set_checked(&cancelled, Some(true), true, || panic!(), || panic!()).is_err());
    let result = set_checked(&dispatch(), Some(false), true, || Ok(()), || None);
    assert!(matches!(result, Err(ref e) if e.starts_with("OUTCOME_UNKNOWN")));
    assert_eq!(
        operation("set_checked", "checkbox"),
        Some(Operation::Toggle)
    );
    assert_eq!(operation("set_checked", "button"), None);
    for invalid in [
        json!({"checked":true, "x":0, "y":0}),
        json!({"target":{},"checked":"true"}),
    ] {
        assert!(
            matches!(attempt("set_checked", &invalid, ComputerUseInputMode::Auto, Uuid::new_v4(), &CancellationToken::new(), Instant::now()), Err(ref e) if e.starts_with("INVALID_TARGET"))
        );
    }
}
