//! End-to-end checks for the built-in `bash` tool behaviours that the audit
//! flagged: stderr interleaving, long-line folding, partial output on timeout,
//! `cwd`, and background jobs.

use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use tokio_util::sync::CancellationToken;

use pragent_lib::tools::bash::BashTool;
use pragent_lib::tools::isolation::ShellIsolation;
use pragent_lib::tools::jobs::{JobContext, JobRegistry};
use pragent_lib::tools::{AgentTool, ToolContext};

fn ctx() -> ToolContext {
    let dir = std::env::temp_dir().join(format!("pragent-bash-e2e-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    ToolContext {
        jobs: Some(JobContext::new(
            Arc::new(JobRegistry::default()),
            "test".to_string(),
            dir.clone(),
            "test-run".to_string(),
            None,
        )),
        cwd: dir,
        ..ToolContext::default()
    }
}

fn text_of(out: &pragent_lib::tools::ToolExecutionOutput) -> String {
    out.content
        .iter()
        .filter_map(|p| match p {
            pragent_lib::llm::ToolResultContentPart::Text { text } => Some(text.clone()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Commands below are POSIX; the tool picks Git Bash on Windows by default.
fn posix(cmd: &str) -> String {
    cmd.to_string()
}

#[tokio::test]
async fn shell_isolation_never_runs_unisolated_after_configuration_or_backend_failure() {
    let context = ctx();
    assert_eq!(ShellIsolation::Off.status(), "off");
    let config: pragent_lib::config::settings::PiSettings =
        serde_json::from_value(json!({"shellIsolation": {"mode":"required"}})).unwrap();
    assert_eq!(config.shell_isolation, Some(ShellIsolation::Invalid));
    let global: pragent_lib::config::settings::PiSettings =
        serde_json::from_value(json!({"shellIsolation":"required"})).unwrap();
    let overriding = serde_json::from_value(json!({"shellIsolation":"off"})).unwrap();
    assert_eq!(
        pragent_lib::config::settings::merge_settings(&global, Some(&overriding)).shell_isolation,
        Some(ShellIsolation::Required)
    );
    for policy in [ShellIsolation::Invalid, ShellIsolation::Required] {
        if policy == ShellIsolation::Required && policy.status() == "required" {
            continue;
        }
        for background in [false, true] {
            let isolated = ToolContext {
                shell_isolation: policy,
                allow_outside_workspace: true,
                ..context.clone()
            };
            let output = BashTool.execute(json!({"command":"printf forbidden > sentinel", "run_in_background":background}), &isolated, CancellationToken::new()).await;
            assert!(output.is_err());
            assert!(!context.cwd.join("sentinel").exists());
        }
    }
    let _ = std::fs::remove_dir_all(context.cwd);
}

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
#[tokio::test]
async fn shell_isolation_linux_blocks_sibling_files_and_network_for_child_processes() {
    use std::os::unix::fs::symlink;

    if std::env::var_os("PRAGENT_TEST_SHELL_ISOLATION").is_none() {
        return;
    }
    assert_eq!(ShellIsolation::Required.status(), "required");
    let context = ctx();
    let root = context.cwd.clone();
    let workspace = root.join("workspace");
    let outside = root.join("outside");
    std::fs::create_dir(&workspace).unwrap();
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("private"), "external-sentinel").unwrap();
    symlink(outside.join("private"), workspace.join("linked")).unwrap();
    let unix_socket = std::os::unix::net::UnixListener::bind(workspace.join("local.sock")).unwrap();
    let isolated = ToolContext {
        cwd: workspace.clone(),
        shell_isolation: ShellIsolation::Required,
        shell_path_override: Some("/bin/bash".into()),
        allow_outside_workspace: true,
        ..context
    };
    let command = "set -eu; printf inside > ok; /bin/sh -c 'test ! -r ../outside/private && test ! -r linked'; if printf denied > ../outside/write; then exit 7; fi; /usr/bin/python3 -c 'import socket, errno;\nfor family in (socket.AF_INET, socket.AF_UNIX):\n try: socket.socket(family)\n except OSError as exc: assert exc.errno == errno.EPERM\n else: raise AssertionError(\"socket unexpectedly available\")'; printf sandbox-complete";
    let foreground = BashTool
        .execute(
            json!({"command":command, "timeout":20}),
            &isolated,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!foreground.is_error, "{}", text_of(&foreground));
    assert!(text_of(&foreground).contains("sandbox-complete"));
    assert_eq!(
        std::fs::read_to_string(workspace.join("ok")).unwrap(),
        "inside"
    );
    assert!(!outside.join("write").exists());
    let background = BashTool
        .execute(
            json!({"command":command, "run_in_background":true, "timeout":20}),
            &isolated,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    let details = background.details.unwrap();
    let job = BashTool
        .execute(
            json!({"job_id":details["jobId"],"wait_secs":20}),
            &isolated,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(
        text_of(&job).contains("sandbox-complete"),
        "{}",
        text_of(&job)
    );
    let rejected = BashTool
        .execute(
            json!({"command":"printf escaped > invalid", "cwd":outside}),
            &isolated,
            CancellationToken::new(),
        )
        .await;
    assert!(rejected.is_err());
    assert!(!outside.join("invalid").exists());
    drop(unix_socket);
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn background_jobs_isolate_tools_and_allow_desktop_management_of_child_jobs() {
    let root = ctx();
    let registry = Arc::new(JobRegistry::default());
    let child = ToolContext {
        jobs: Some(JobContext::new(
            Arc::clone(&registry),
            "child".into(),
            root.cwd.clone(),
            "run-a".into(),
            Some(("root", "build-worker")),
        )),
        ..root.clone()
    };
    let parent_token = CancellationToken::new();
    let out = BashTool
        .execute(
            json!({ "command": "echo child-only; sleep 30", "run_in_background": true }),
            &child,
            parent_token.clone(),
        )
        .await
        .unwrap();
    let details = out.details.unwrap();
    let id = details["jobId"].as_str().unwrap();
    assert_eq!(details["status"], "started");
    assert!(details.get("fullOutputPath").is_none());

    for (owner, cwd) in [
        ("root", root.cwd.clone()),
        ("other", root.cwd.clone()),
        ("child", root.cwd.join("another-worktree")),
    ] {
        let other = ToolContext {
            jobs: Some(JobContext::new(
                Arc::clone(&registry),
                owner.into(),
                cwd,
                "run-other".into(),
                None,
            )),
            ..root.clone()
        };
        for kill in [false, true] {
            let denied = BashTool
                .execute(
                    json!({ "job_id": id, "kill": kill }),
                    &other,
                    CancellationToken::new(),
                )
                .await
                .unwrap();
            assert!(denied.is_error);
            assert!(!text_of(&denied).contains("child-only"));
            assert!(!text_of(&denied).contains(id));
        }
    }
    assert!(registry.list("other").is_empty());
    assert!(registry.snapshot("other", id).is_err());
    assert!(registry.stop("other", id).is_err());
    assert!(registry
        .remove_sessions(&["root".to_string()], || Ok(()))
        .is_err());
    let snapshot = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let snapshot = serde_json::to_value(registry.snapshot("root", id).unwrap()).unwrap();
            if snapshot["output"].as_str().unwrap().contains("child-only") {
                break snapshot;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(snapshot["status"], "running");
    assert_eq!(snapshot["sessionId"], "child");
    assert_eq!(snapshot["runId"], "run-a");
    assert_eq!(snapshot["agentName"], "build-worker");
    registry.stop("root", id).unwrap();
    let result = BashTool
        .execute(
            json!({ "job_id": id, "wait_secs": 6 }),
            &child,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(result.details.unwrap()["status"], "cancelled");
    assert!(!parent_token.is_cancelled());
    registry
        .remove_sessions(&["root".to_string()], || Ok(()))
        .unwrap();
    assert!(registry.list("root").is_empty());
    assert!(registry.snapshot("root", id).is_err());
}

#[tokio::test]
async fn background_jobs_report_exit_and_timeout_and_cannot_reattach_after_restart() {
    let root = ctx();
    let registry = Arc::new(JobRegistry::default());
    let scope = ToolContext {
        jobs: Some(JobContext::new(
            Arc::clone(&registry),
            "root".into(),
            root.cwd.clone(),
            "run-a".into(),
            None,
        )),
        ..root
    };
    for (command, timeout, expected_status, expected_code) in [
        ("printf done", 10, "succeeded", json!(0)),
        ("printf failure; exit 7", 10, "failed", json!(7)),
        ("printf partial; sleep 30", 1, "timed_out", json!(null)),
    ] {
        let launch = BashTool
            .execute(
                json!({"command": command, "run_in_background": true, "timeout": timeout}),
                &scope,
                CancellationToken::new(),
            )
            .await
            .unwrap()
            .details
            .unwrap();
        let id = launch["jobId"].as_str().unwrap();
        BashTool
            .execute(
                json!({"job_id": id, "wait_secs": 8}),
                &scope,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        let summary = serde_json::to_value(registry.snapshot("root", id).unwrap()).unwrap();
        assert_eq!(summary["status"], expected_status);
        assert_eq!(summary["exitCode"], expected_code);
        assert!(!summary["output"].as_str().unwrap().is_empty());
        assert!(JobRegistry::default().snapshot("root", id).is_err());
    }
    let launch = BashTool
        .execute(
            json!({"command": "sleep 30", "run_in_background": true}),
            &scope,
            CancellationToken::new(),
        )
        .await
        .unwrap()
        .details
        .unwrap();
    let id = launch["jobId"].as_str().unwrap();
    registry.shutdown().await;
    assert_eq!(
        serde_json::to_value(registry.snapshot("root", id).unwrap()).unwrap()["status"],
        "cancelled"
    );
    assert!(BashTool
        .execute(
            json!({"command": "echo not started", "run_in_background": true}),
            &scope,
            CancellationToken::new()
        )
        .await
        .is_err());
}

#[tokio::test]
async fn stderr_is_interleaved_in_arrival_order() {
    let ctx = ctx();
    let out = BashTool
        .execute(
            json!({ "command": posix("echo out1; echo err1 1>&2; echo out2; echo err2 1>&2; echo out3") }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    let text = text_of(&out);
    let p = |s: &str| {
        text.find(s)
            .unwrap_or_else(|| panic!("missing {s:?} in:\n{text}"))
    };
    assert!(p("out1") < p("err1"), "{text}");
    assert!(p("err1") < p("out2"), "{text}");
    assert!(p("out2") < p("err2"), "{text}");
    assert!(p("err2") < p("out3"), "{text}");
    assert!(!out.is_error);
}

#[tokio::test]
async fn long_single_line_is_folded() {
    let ctx = ctx();
    let cmd = posix(r#"printf 'start\n'; printf 'x%.0s' $(seq 1 5000); printf '\nend\n'"#);
    let out = BashTool
        .execute(json!({ "command": cmd }), &ctx, CancellationToken::new())
        .await
        .unwrap();
    let text = text_of(&out);
    assert!(text.contains("chars folded]"), "{text}");
    assert!(text.starts_with("start"), "{text}");
    assert!(text.contains("\nend"), "{text}");
    assert!(
        text.len() < 4000,
        "folded output should be short, got {} bytes",
        text.len()
    );
}

#[tokio::test]
async fn timeout_keeps_partial_output() {
    let ctx = ctx();
    let out = BashTool
        .execute(
            json!({ "command": posix("echo before-sleep; sleep 3; echo after"), "timeout": 1 }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    let text = text_of(&out);
    assert!(out.is_error);
    assert!(
        text.contains("before-sleep"),
        "partial output lost:\n{text}"
    );
    assert!(text.contains("timed out after 1"), "{text}");
    assert!(
        !text.contains(
            "
after"
        ),
        "command kept running past timeout:
{text}"
    );
    let details = out.details.unwrap();
    assert_eq!(details["timedOut"], json!(true));
    assert!(details["durationMs"].as_u64().unwrap() >= 900);
}

#[tokio::test]
async fn details_report_exit_code_and_duration() {
    let ctx = ctx();
    let out = BashTool
        .execute(
            json!({ "command": posix("exit 7") }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(out.is_error);
    let details = out.details.unwrap();
    assert_eq!(details["exitCode"], json!(7));
    assert!(details["durationMs"].is_u64());
}

#[tokio::test]
async fn cwd_parameter_changes_working_directory() {
    let ctx = ctx();
    let sub = ctx.cwd.join("sub");
    std::fs::create_dir_all(&sub).unwrap();
    let out = BashTool
        .execute(
            json!({ "command": posix("pwd"), "cwd": "sub" }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!out.is_error, "{:?}", text_of(&out));
    let text = text_of(&out);
    // Compare on the final path component to be robust to /c/... vs C:\... spelling.
    assert!(text.replace('\\', "/").contains("/sub"), "{text}");

    let bad = BashTool
        .execute(
            json!({ "command": posix("pwd"), "cwd": "does-not-exist" }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(bad.is_error);
    assert!(
        text_of(&bad).contains("`cwd` does not exist"),
        "{}",
        text_of(&bad)
    );
}

#[tokio::test]
async fn background_job_lifecycle() {
    let ctx = ctx();
    let started = BashTool
        .execute(
            json!({ "command": posix("echo bg-start; sleep 2; echo bg-end"), "run_in_background": true }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!started.is_error);
    let details = started.details.unwrap();
    assert_eq!(details["background"], json!(true));
    let job_id = details["jobId"].as_str().unwrap().to_string();
    assert!(job_id.starts_with("bash-"), "{job_id}");

    // Immediate poll: still running, with partial output visible.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let running = BashTool
        .execute(json!({ "job_id": job_id }), &ctx, CancellationToken::new())
        .await
        .unwrap();
    let running_text = text_of(&running);
    assert!(running_text.contains("status=running"), "{running_text}");
    assert!(running_text.contains("bg-start"), "{running_text}");

    // Blocking poll waits for completion.
    let done = BashTool
        .execute(
            json!({ "command": null, "job_id": job_id, "wait_secs": 10 }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    let done_text = text_of(&done);
    assert!(done_text.contains("status=finished"), "{done_text}");
    assert!(done_text.contains("exit_code=0"), "{done_text}");
    assert!(done_text.contains("bg-end"), "{done_text}");
    assert!(!done.is_error);

    // Unknown job is rejected with a hint.
    let unknown = BashTool
        .execute(
            json!({ "job_id": "bash-424242" }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(unknown.is_error);
    assert!(
        text_of(&unknown).contains("Unknown background job"),
        "{}",
        text_of(&unknown)
    );
}

#[tokio::test]
async fn background_job_can_be_killed() {
    let ctx = ctx();
    let started = BashTool
        .execute(
            json!({ "command": posix("echo k; sleep 30"), "run_in_background": true }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    let job_id = started.details.unwrap()["jobId"]
        .as_str()
        .unwrap()
        .to_string();
    tokio::time::sleep(Duration::from_millis(200)).await;
    let kill = BashTool
        .execute(
            json!({ "job_id": job_id, "kill": true }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!kill.is_error);
    let done = BashTool
        .execute(
            json!({ "job_id": job_id, "wait_secs": 10 }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    let text = text_of(&done);
    assert!(text.contains("status=cancelled"), "{text}");
}

#[tokio::test]
async fn rejects_command_and_job_id_together() {
    let ctx = ctx();
    let out = BashTool
        .execute(
            json!({ "command": "echo hi", "job_id": "bash-1" }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(out.is_error);
    assert!(text_of(&out).contains("not both"));
}

#[tokio::test]
async fn ignores_empty_job_id_when_command_is_provided() {
    let ctx = ctx();
    let out = BashTool
        .execute(
            json!({ "command": posix("echo ok-empty-job-id"), "job_id": "  " }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!out.is_error, "{}", text_of(&out));
    assert!(text_of(&out).contains("ok-empty-job-id"));
}

#[tokio::test]
async fn ignores_empty_command_when_job_id_is_provided() {
    let ctx = ctx();
    let started = BashTool
        .execute(
            json!({ "command": posix("echo ok-empty-cmd"), "run_in_background": true }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    let job_id = started.details.unwrap()["jobId"]
        .as_str()
        .unwrap()
        .to_string();
    let polled = BashTool
        .execute(
            json!({ "command": "  ", "job_id": job_id, "wait_secs": 2 }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!polled.is_error, "{}", text_of(&polled));
    assert!(text_of(&polled).contains("ok-empty-cmd"));
}

#[tokio::test]
async fn background_job_releases_output_tx_shows_live_output_and_respects_wait_secs() {
    let (out_tx, mut out_rx) = tokio::sync::mpsc::unbounded_channel::<(String, String)>();
    let mut ctx = ctx();
    ctx.output_tx = Some(out_tx);

    let t0 = std::time::Instant::now();
    let started = BashTool
        .execute(
            json!({ "command": posix("echo live-alpha; sleep 20"), "run_in_background": true }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    let poll_context = ToolContext {
        output_tx: None,
        ..ctx.clone()
    };
    drop(ctx);

    // Must close `out_tx` immediately after start returns (otherwise runner blocks until exit).
    let closed = tokio::time::timeout(Duration::from_secs(2), async {
        while out_rx.recv().await.is_some() {}
    })
    .await;
    assert!(
        closed.is_ok(),
        "run_in_background kept output_tx open past return"
    );
    assert!(
        t0.elapsed() < Duration::from_secs(3),
        "start took too long: {:?}",
        t0.elapsed()
    );

    let job_id = started.details.unwrap()["jobId"]
        .as_str()
        .unwrap()
        .to_string();

    // `wait_secs=1` must return near 1s with live output visible even though sleep runs 20s.
    let poll_t0 = std::time::Instant::now();
    let polled = BashTool
        .execute(
            json!({ "job_id": job_id, "wait_secs": 1 }),
            &poll_context,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!polled.is_error);
    assert!(
        poll_t0.elapsed() < Duration::from_secs(4),
        "wait_secs=1 blocked too long: {:?}",
        poll_t0.elapsed()
    );
    let ptext = text_of(&polled);
    assert!(ptext.contains("status=running"), "{ptext}");
    let body = ptext.split("\n\n").nth(1).unwrap_or("");
    assert!(
        body.contains("live-alpha"),
        "expected live output in body, got:\n{ptext}"
    );

    // Clean up background process.
    let killed = BashTool
        .execute(
            json!({ "job_id": job_id, "kill": true }),
            &poll_context,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!killed.is_error);
}

#[tokio::test]
async fn kill_is_idempotent_on_finished_job_and_does_not_cancel_caller_token() {
    let ctx = ctx();
    let turn_cancel = CancellationToken::new();
    let started = BashTool
        .execute(
            json!({ "command": posix("echo tick; sleep 20"), "run_in_background": true }),
            &ctx,
            turn_cancel.clone(),
        )
        .await
        .unwrap();
    let job_id = started.details.unwrap()["jobId"]
        .as_str()
        .unwrap()
        .to_string();

    tokio::time::sleep(Duration::from_millis(200)).await;
    let first_kill = BashTool
        .execute(
            json!({ "job_id": job_id, "kill": true }),
            &ctx,
            turn_cancel.clone(),
        )
        .await
        .unwrap();
    assert!(!first_kill.is_error);
    assert!(
        !turn_cancel.is_cancelled(),
        "killing a background job must never cancel the caller turn token"
    );
    let d1 = first_kill.details.as_ref().unwrap();
    assert_eq!(d1["killed"], json!(true));
    assert_eq!(d1["alreadyFinished"], json!(false));
    assert_eq!(d1["status"], json!("cancelled"));

    // Second kill on already finished/cancelled job must report alreadyFinished cleanly.
    let second_kill = BashTool
        .execute(
            json!({ "job_id": job_id, "kill": true }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!second_kill.is_error);
    let t2 = text_of(&second_kill);
    assert!(t2.contains("already finished"), "{t2}");
    assert!(!t2.contains("Sent kill"), "{t2}");
    let d2 = second_kill.details.as_ref().unwrap();
    assert_eq!(d2["killed"], json!(false));
    assert_eq!(d2["alreadyFinished"], json!(true));
}

#[tokio::test]
async fn trailing_hash_comment_in_command_succeeds() {
    let ctx = ctx();
    let out = BashTool
        .execute(
            json!({ "command": posix("echo comment-ok # trailing comment") }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!out.is_error, "{}", text_of(&out));
    assert!(text_of(&out).contains("comment-ok"), "{}", text_of(&out));
}

#[tokio::test]
async fn sensitive_env_vars_are_stripped_from_bash_subprocess() {
    std::env::set_var("SSH_DSH_TOKEN", "secret-dsh-value-12345");
    std::env::set_var("PRAGENT_E2E_CUSTOM_API_KEY", "secret-api-value");
    let ctx = ctx();
    let out = BashTool
        .execute(
            json!({ "command": posix("printf 'TOK=%s|KEY=%s|PATHSET=%s\\n' \"$SSH_DSH_TOKEN\" \"$PRAGENT_E2E_CUSTOM_API_KEY\" \"${PATH:+yes}\"") }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    std::env::remove_var("SSH_DSH_TOKEN");
    std::env::remove_var("PRAGENT_E2E_CUSTOM_API_KEY");
    assert!(!out.is_error, "{}", text_of(&out));
    let txt = text_of(&out);
    assert!(txt.contains("TOK=|KEY=|PATHSET=yes"), "{txt}");
}

#[tokio::test]
async fn signal_exit_code_is_normalized_to_128_plus_signal() {
    let ctx = ctx();
    let out = BashTool
        .execute(
            json!({ "command": posix("echo before; kill -TERM $$; echo after") }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(out.is_error);
    let txt = text_of(&out);
    assert!(txt.contains("before"), "{txt}");
    assert!(!txt.contains("after"), "{txt}");
    assert!(txt.contains("143"), "expected 143 in:\n{txt}");
    assert!(txt.contains("SIGTERM"), "expected SIGTERM in:\n{txt}");
    assert!(!txt.contains("3840"), "raw N*256 leaked in:\n{txt}");
    let details = out.details.unwrap();
    assert_eq!(details["exitCode"], json!(143));
    assert_eq!(details["signal"], json!(15));
}

#[tokio::test]
async fn truncated_output_preserves_head_and_tail() {
    let ctx = ctx();
    let out = BashTool
        .execute(
            json!({ "command": posix("echo HEAD_ERROR_MARKER; for i in $(seq 1 2500); do echo line-$i; done; echo TAIL_END_MARKER") }),
            &ctx,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!out.is_error, "{}", text_of(&out));
    let txt = text_of(&out);
    assert!(txt.contains("HEAD_ERROR_MARKER"), "head lost:\n{txt}");
    assert!(txt.contains("TAIL_END_MARKER"), "tail lost:\n{txt}");
    assert!(txt.contains("truncated"), "{txt}");
}

#[tokio::test]
async fn auto_background_promotes_slow_command_and_wakes_inbox_on_completion() {
    let mut context = ctx();
    let registry = std::sync::Arc::new(pragent_lib::tools::jobs::JobRegistry::default());
    let notify = std::sync::Arc::new(tokio::sync::Notify::new());
    let wake_inbox =
        std::sync::Arc::new(pragent_lib::tools::jobs::JobWakeInbox::new(notify.clone()));
    let jobs_ctx = pragent_lib::tools::jobs::JobContext::new(
        std::sync::Arc::clone(&registry),
        "session-auto-bg".into(),
        context.cwd.clone(),
        "run-auto-bg".into(),
        None,
    )
    .with_wake_inbox(std::sync::Arc::clone(&wake_inbox))
    .with_auto_background_secs(1);

    context.jobs = Some(jobs_ctx);

    let started_at = std::time::Instant::now();
    let out = BashTool
        .execute(
            json!({ "command": posix("sleep 2; echo woke-result") }),
            &context,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(!out.is_error, "{}", text_of(&out));
    assert!(
        started_at.elapsed() < Duration::from_millis(2500),
        "auto-promoted command blocked too long: {:?}",
        started_at.elapsed()
    );
    let details = out.details.unwrap();
    assert_eq!(details["autoPromoted"], json!(true));
    assert_eq!(details["background"], json!(true));
    let job_id = details["jobId"].as_str().unwrap().to_string();
    assert!(registry.has_active_wake_jobs("session-auto-bg", "run-auto-bg"));

    tokio::time::timeout(Duration::from_secs(8), async {
        while wake_inbox.is_empty() {
            notify.notified().await;
        }
    })
    .await
    .expect("timed out waiting for auto-promoted job wake notice");

    let notices = wake_inbox.drain();
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0].job_id, job_id);
    assert_eq!(notices[0].exit_code, Some(0));
    assert!(notices[0].output_tail.contains("woke-result"));
    assert!(!registry.has_active_wake_jobs("session-auto-bg", "run-auto-bg"));
}
