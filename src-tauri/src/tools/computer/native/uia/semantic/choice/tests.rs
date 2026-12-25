use super::*;
use std::cell::Cell;
use tokio_util::sync::CancellationToken;

fn dispatch() -> InputDispatch {
    InputDispatch::new(CancellationToken::new(), None, None)
}

#[test]
fn labels_are_literal_and_uniqueness_precedes_enabled_state() {
    let mut choices = Options::new(" 桃 🌱");
    for name in ["桃 🌱", " 桃 🌱 ", " 桃 🌱新", " 桃 🌱\0"] {
        choices.add(BSTR::from(name), true).unwrap();
    }
    choices.add(BSTR::from(" 桃 🌱"), false).unwrap();
    assert_eq!(
        choices.add(BSTR::from(" 桃 🌱"), true).unwrap_err(),
        AMBIGUOUS
    );
    let mut choices = Options::new("A");
    choices.add(BSTR::from("a"), 0).unwrap();
    assert_eq!(choices.unique().unwrap_err(), ABSENT);
    let mut choices = Options::new("A");
    choices.add(BSTR::from("A"), 0).unwrap();
    for n in 1..MAX_LOCATOR_NODES {
        choices.add(BSTR::from("B"), n).unwrap();
    }
    assert_eq!(
        choices.add(BSTR::from("B"), MAX_LOCATOR_NODES).unwrap_err(),
        INCOMPLETE
    );
    assert!(agree(false, true).is_err());
    assert!(agree(true, false).is_err());
}

#[test]
fn selected_is_idempotent_and_late_readback_never_repeats_the_action() {
    let sends = Cell::new(0);
    let reads = Cell::new(0);
    for before in [false, true] {
        let d = dispatch();
        let result = choose(
            &d,
            before,
            || {
                sends.set(sends.get() + 1);
                Ok(())
            },
            || {
                reads.set(reads.get() + 1);
                Some(reads.get() == 2)
            },
        )
        .unwrap();
        let Attempt::Done(receipt) = result else {
            panic!("no coordinate fallback")
        };
        assert_eq!(
            receipt,
            json!({"ok":true,"via":"native-select-option","submitted":!before,"verified":true})
        );
    }
    assert_eq!((sends.get(), reads.get()), (1, 2));
}

#[test]
fn cancelled_or_uncertain_selection_never_falls_back() {
    let expired = dispatch().with_deadline(std::time::Instant::now());
    assert!(choose(&expired, false, || panic!(), || panic!()).is_err());
    assert!(expired.commit().is_err());
    for already in [true, false] {
        let d = dispatch();
        d.cancel.cancel();
        assert!(choose(&d, already, || panic!(), || panic!()).is_err());
    }
    for failure in ["send", "cancel", "read", "mismatch"] {
        let d = dispatch();
        let result = choose(
            &d,
            false,
            || {
                match failure {
                    "send" => return Err(windows::core::Error::empty()),
                    "cancel" => d.cancel.cancel(),
                    _ => (),
                }
                Ok(())
            },
            || match failure {
                "read" => None,
                "mismatch" => Some(false),
                _ => panic!("not expected to read"),
            },
        );
        let error = result.err().unwrap();
        let expected = if failure == "mismatch" {
            "READBACK_MISMATCH"
        } else {
            "OUTCOME_UNKNOWN"
        };
        assert!(error.starts_with(expected), "{failure}: {error}");
        assert!(!d.can_retry_input(&error));
    }
}
