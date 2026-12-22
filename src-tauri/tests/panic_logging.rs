#[test]
fn test_panic_hook_logs_backtrace_without_payload_even_when_rust_log_off() {
    let dir = std::env::temp_dir().join(format!("pragent-panic-log-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();

    let prev_agent_dir = std::env::var_os("PRAGENT_AGENT_DIR");
    let prev_rust_log = std::env::var_os("RUST_LOG");
    std::env::set_var("PRAGENT_AGENT_DIR", &dir);
    std::env::set_var("RUST_LOG", "off");

    pragent_lib::config::logging::init_logging();

    let secret = "sk-panic-secret-should-not-be-logged";
    let panicked = std::thread::Builder::new()
        .name("panic-test-worker".to_string())
        .spawn(move || panic!("{secret}"))
        .unwrap()
        .join()
        .is_err();
    assert!(panicked, "worker thread should panic");
    let worker = std::thread::Builder::new()
        .name("Bearer private-worker-name".into())
        .spawn(|| panic!("ignored"))
        .unwrap();
    assert!(worker.join().is_err());

    let log_path = std::fs::read_dir(dir.join("logs"))
        .unwrap()
        .flatten()
        .map(|entry| entry.path())
        .find(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("pragent-") && name.ends_with(".log"))
        })
        .expect("panic should create a daily log file");
    let text = std::fs::read_to_string(&log_path).unwrap();
    assert!(text.contains("[panic]"));
    assert!(text.contains("thread 'panic-test-worker' panicked at"));
    assert!(text.contains("stack backtrace:"));
    assert!(!text.contains(secret));
    assert!(!text.contains("should-not-be-logged"));
    assert!(text.contains("Bearer [REDACTED]"));
    assert!(!text.contains("private-worker-name"));

    if let Some(value) = prev_agent_dir {
        std::env::set_var("PRAGENT_AGENT_DIR", value);
    } else {
        std::env::remove_var("PRAGENT_AGENT_DIR");
    }
    if let Some(value) = prev_rust_log {
        std::env::set_var("RUST_LOG", value);
    } else {
        std::env::remove_var("RUST_LOG");
    }
    let _ = std::fs::remove_dir_all(&dir);
}
