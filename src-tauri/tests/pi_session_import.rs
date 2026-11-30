use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use pragent_lib::config::settings::PiSettings;
use pragent_lib::llm::{AgentMessage, UserContentPart};
use pragent_lib::session::manager::SessionManager;
use pragent_lib::session::schema::SessionPayload;
use serde_json::{json, Value};

const FIXTURE: &str = include_str!("fixtures/pi-session-v3.jsonl");

struct TestDir(PathBuf);

impl TestDir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("pragent-pi-import-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_pragent-cli"))
            .args(args)
            .env("PRAGENT_AGENT_DIR", self.0.join("agent"))
            .current_dir(&self.0)
            .output()
            .unwrap()
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn output_json(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.stderr.is_empty());
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn pi_preflight_and_import_follow_the_same_branch_and_compaction() {
    let temp = TestDir::new();
    fs::create_dir(temp.0.join("workspace")).unwrap();
    let source = temp.0.join("source.jsonl");
    let fixture = format!("\u{feff}{}", FIXTURE.replace('\n', "\r\n"));
    fs::write(&source, &fixture).unwrap();
    let sidecar = temp.0.join("source.queue.json");
    fs::write(&sidecar, "private-sidecar").unwrap();
    let report = output_json(temp.run(&["session", "preflight", "source.jsonl"]));
    assert_eq!(
        report,
        json!({
            "sourceVersion": 3, "activeRecords": 10, "otherBranchRecords": 2, "otherBranches": 1,
            "canImport": true, "blockingReasons": [],
            "recoverable": {"userMessages": 2, "assistantMessages": 1, "toolResults": 1, "compactions": 1},
            "unavailable": {"systemCheckpoint": 1, "extensionState": 1, "recordMetadata": 3, "extensionMessages": 1, "virtualModelState": 1, "standaloneUsage": 1}
        })
    );
    assert!(!temp.0.join("agent").exists());
    assert_eq!(fs::read_dir(&temp.0).unwrap().count(), 3);

    let output = output_json(temp.run(&[
        "session",
        "import",
        "source.jsonl",
        "--cwd",
        "workspace",
        "--session-dir",
        "imported",
    ]));
    let path = temp.0.join(output["sessionPath"].as_str().unwrap());
    let imported = fs::read_to_string(&path).unwrap();
    let session = SessionManager::open(&path).unwrap();
    assert_eq!(session.header.version, 3);
    assert_ne!(session.header.id, "external-example");
    assert_eq!(
        Path::new(&session.header.cwd).canonicalize().unwrap(),
        temp.0.join("workspace").canonicalize().unwrap()
    );
    assert_eq!(
        session
            .entries
            .iter()
            .map(|entry| entry.id.as_str())
            .collect::<Vec<_>>(),
        ["first", "call", "result", "compact", "followup"]
    );
    assert!(matches!(&session.entries[0].payload,
        SessionPayload::Message {message: AgentMessage::User {content, ..}}
            if matches!(&content[..], [UserContentPart::Text {text}] if text == "private-original-prompt")));
    assert!(
        matches!(&session.entries[3].payload, SessionPayload::Compaction { first_kept_entry_id, .. } if first_kept_entry_id == "call")
    );
    let context = session.build_context(&PiSettings::default()).llm_messages;
    assert!(
        matches!(&context[..], [AgentMessage::User { .. }, AgentMessage::Assistant { .. }, AgentMessage::ToolResult { tool_call_id, details: None, .. }, AgentMessage::User { .. }] if tool_call_id == "call_1")
    );
    for removed in [
        "private-source/workspace",
        "private-system",
        "private-signature",
        "private-compaction-checkpoint",
        "private-tool-details",
        "private-other-branch",
        "private-injected-context",
        "private-extension-secret",
    ] {
        assert!(
            !imported.contains(removed),
            "unexpected retained field: {removed}"
        );
    }
    assert_eq!(fs::read(&source).unwrap(), fixture.as_bytes());
    assert_eq!(fs::read_to_string(&sidecar).unwrap(), "private-sidecar");
    assert!(!temp.0.join("agent").exists());
}

#[test]
fn pi_import_refuses_active_context_edits_and_unsupported_versions() {
    let temp = TestDir::new();
    let edit = "{\"type\":\"context_edit\",\"id\":\"active_edit\",\"parentId\":\"usage\",\"timestamp\":\"2026-11-30T00:00:12.000Z\",\"targetId\":\"followup\",\"replacement\":null}";
    for (fixture, version, reason) in [
        (format!("{FIXTURE}{edit}\n"), 3, "activeContextEdits"),
        (
            FIXTURE.replacen("\"version\":3", "\"version\":2", 1),
            2,
            "unsupportedVersion",
        ),
        (
            FIXTURE.replacen("\"version\":3", "\"version\":999", 1),
            999,
            "unsupportedVersion",
        ),
        (
            FIXTURE.replace(
                "\"firstKeptEntryId\":\"extension\"",
                "\"firstKeptEntryId\":\"other\"",
            ),
            3,
            "invalidCompaction",
        ),
        (
            FIXTURE.replace("openai-completions", "private-unrecognized-api"),
            3,
            "unsupportedMessage",
        ),
    ] {
        fs::write(temp.0.join("source.jsonl"), &fixture).unwrap();
        let report = output_json(temp.run(&["session", "preflight", "source.jsonl"]));
        assert_eq!(report["sourceVersion"], version);
        assert_eq!(report["canImport"], false);
        assert_eq!(report["blockingReasons"], json!([reason]));
        let output = temp.run(&[
            "session",
            "import",
            "source.jsonl",
            "--cwd",
            ".",
            "--session-dir",
            "imported",
        ]);
        assert!(!output.status.success());
        assert!(!temp.0.join("imported").exists());
        assert!(!String::from_utf8_lossy(&output.stderr).contains("private-"));
        assert_eq!(
            fs::read_to_string(temp.0.join("source.jsonl")).unwrap(),
            fixture
        );
    }
}

#[test]
fn pi_preflight_enforces_file_and_tree_guards_without_echoing_input() {
    let temp = TestDir::new();
    let source = temp.0.join("source.jsonl");
    fs::write(&source, format!("{FIXTURE}{{\"id\":\"private-duplicate\",\"parentId\":\"private-parent\",\"type\":\"custom\",\"timestamp\":\"2026-11-30T00:00:12.000Z\"}}")).unwrap();
    let output = temp.run(&["session", "preflight", "source.jsonl"]);
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("line 14"));
    assert!(!stderr.contains("private-"));

    let file = fs::File::create(&source).unwrap();
    file.set_len(32 * 1024 * 1024 + 1).unwrap();
    drop(file);
    let output = temp.run(&["session", "preflight", "source.jsonl"]);
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("32 MiB"));
    assert!(!temp.run(&["session", "preflight", "."]).status.success());
}

#[test]
fn pi_compaction_can_retain_zero_preceding_entries() {
    let temp = TestDir::new();
    let fixture = FIXTURE.replace(
        "\"firstKeptEntryId\":\"extension\"",
        "\"firstKeptEntryId\":\"compact\"",
    );
    fs::write(temp.0.join("source.jsonl"), fixture).unwrap();
    let output = output_json(temp.run(&[
        "session",
        "import",
        "source.jsonl",
        "--cwd",
        ".",
        "--session-dir",
        "imported",
    ]));
    let session =
        SessionManager::open(&temp.0.join(output["sessionPath"].as_str().unwrap())).unwrap();
    assert_eq!(session.entries.len(), 5);
    let context = session.build_context(&PiSettings::default()).llm_messages;
    assert!(matches!(
        &context[..],
        [AgentMessage::User { .. }, AgentMessage::User { .. }]
    ));
}
