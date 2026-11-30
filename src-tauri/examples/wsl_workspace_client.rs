use std::io::{Read, Write};
use std::time::Duration;

use portable_pty::{native_pty_system, PtySize};
use pragent_lib::workspace::remote::{
    WorkspaceAgentEvent, WorkspaceAgentStatus, WorkspaceQuery, WslWorkspace,
};
use serde_json::json;
use tokio_util::sync::CancellationToken;

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let [distribution, executable, cwd, file] = args.as_slice() else {
        return Err("Expected WSL distribution, CLI path, workspace path and fixture file".into());
    };
    let target: WslWorkspace = serde_json::from_value(json!({
        "distribution": distribution,
        "cwd": cwd,
        "executable": executable,
    }))?;
    let mut connection = target.connect().await?;
    let identity = connection.identity()?.clone();
    assert_eq!(identity.cwd, *cwd);
    assert_eq!(identity.os, "linux");
    let tree = connection
        .query(WorkspaceQuery::Tree { path: None })
        .await?;
    assert!(tree["files"]
        .as_array()
        .is_some_and(|files| { files.iter().any(|candidate| candidate["relPath"] == *file) }));
    let preview = connection
        .query(WorkspaceQuery::Preview { path: file.clone() })
        .await?;
    assert_eq!(preview["content"], "WSL runtime canary\r\n工作区\r\n");
    assert!(connection
        .query(WorkspaceQuery::Preview {
            path: "../profile/settings.json".into()
        })
        .await
        .is_err());
    let git = connection.query(WorkspaceQuery::GitStatus).await?;
    assert_eq!(git["branch"], "wsl-fixture");
    let mut answer = String::new();
    let mut read = false;
    let status = connection
        .prompt(
            "Read the workspace fixture",
            &CancellationToken::new(),
            |event| {
                match event {
                    WorkspaceAgentEvent::Text { delta } => answer.push_str(&delta),
                    WorkspaceAgentEvent::Inspect { tool } => read |= tool == "read",
                }
                Ok(())
            },
        )
        .await?;
    assert_eq!(status, WorkspaceAgentStatus::Completed);
    assert_eq!(answer, "Read confirmed inside WSL2");
    assert!(read);
    let second = target.connect().await?;
    assert_eq!(second.identity()?.cwd, identity.cwd);
    let pair = native_pty_system().openpty(PtySize {
        rows: 24,
        cols: 100,
        pixel_width: 0,
        pixel_height: 0,
    })?;
    let mut reader = pair.master.try_clone_reader()?;
    let mut writer = pair.master.take_writer()?;
    let mut child = pair.slave.spawn_command(target.terminal()?)?;
    drop(pair.slave);
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut chunk = [0; 1024];
        while let Ok(size) = reader.read(&mut chunk) {
            if size == 0 || send.send(chunk[..size].to_vec()).is_err() {
                break;
            }
        }
    });
    writer.write_all(
        b"printf 'PRAGENT_%s=%s:%s\\n' PTY \"$(pwd -P)\" \"$(git branch --show-current)\"; exit\r",
    )?;
    writer.flush()?;
    let expected = format!("PRAGENT_PTY={cwd}:wsl-fixture");
    let deadline = std::time::Instant::now() + Duration::from_secs(12);
    let mut output = Vec::new();
    while let Ok(chunk) =
        receive.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()))
    {
        output.extend_from_slice(&chunk);
        if output.len() > 64 * 1024 || String::from_utf8_lossy(&output).contains(&expected) {
            break;
        }
    }
    let verified = String::from_utf8_lossy(&output).contains(&expected);
    let _ = child.kill();
    let _ = child.wait();
    assert!(
        verified,
        "WSL PTY did not confirm the same workspace and Git branch"
    );
    println!("Desktop WSL client: verified files, Git, same-directory read-only Agent, reconnect and PTY");
    Ok(())
}
