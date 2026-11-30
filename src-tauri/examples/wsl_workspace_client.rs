use pragent_lib::workspace::remote::{WorkspaceQuery, WslWorkspace};
use serde_json::json;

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
    let second = target.connect().await?;
    assert_eq!(second.identity()?.cwd, identity.cwd);
    println!("Desktop WSL client: validated identity, read-only routes and explicit reconnect");
    Ok(())
}
