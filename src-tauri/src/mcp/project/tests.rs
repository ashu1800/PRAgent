use super::*;
use crate::config::project_trust::set_project_trust;

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let base = std::env::temp_dir().join(format!("pragent-project-mcp-{}", Uuid::new_v4()));
        std::fs::create_dir_all(base.join("repo/.pi")).unwrap();
        std::fs::create_dir_all(base.join("repo/.git")).unwrap();
        Self(base)
    }

    fn paths(&self) -> PiPaths {
        PiPaths::resolve_with_dir(Some(&self.0.join("agent")))
    }

    fn cwd(&self) -> PathBuf {
        self.0.join("repo")
    }

    fn trust(&self, trusted: bool) {
        let paths = self.paths();
        let cwd = self.cwd();
        let current = ProjectTrust::inspect(&paths, &cwd).unwrap().status();
        set_project_trust(&paths, &cwd, &current.revision, trusted).unwrap();
    }

    fn write(&self, text: &str) {
        std::fs::write(self.cwd().join(".pi/mcp.json"), text).unwrap();
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if self.0.parent() == Some(std::env::temp_dir().as_path())
            && self
                .0
                .file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with("pragent-project-mcp-"))
        {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

#[test]
fn approval_binds_config_trust_workspace_and_run() {
    let fixture = Fixture::new();
    let paths = fixture.paths();
    let cwd = fixture.cwd();
    let manifest =
        r#"{"mcpServers":{"notes":{"url":"https://notes.example.com/mcp","allowResources":true}}}"#;
    fixture.write(manifest);
    assert_eq!(status(&paths, &cwd).unwrap().status, "untrusted");
    assert!(ProjectMcpScope::open(&paths, &cwd).is_none());
    fixture.trust(true);
    let preview = status(&paths, &cwd).unwrap();
    assert!(!preview.approved);
    assert_eq!(preview.servers[0].id, "project-notes");
    assert!(ProjectMcpScope::open(&paths, &cwd).is_none());
    fixture.write(&format!("{manifest}\n"));
    assert!(set_approval(&paths, &cwd, preview.revision.as_deref(), true).is_err());
    let current = status(&paths, &cwd).unwrap();
    assert!(
        set_approval(&paths, &cwd, current.revision.as_deref(), true)
            .unwrap()
            .approved
    );
    let scope = ProjectMcpScope::open(&paths, &cwd).unwrap();
    let configuration = scope.load(&paths.mcp_path()).unwrap();
    let server = &configuration.mcp_servers["project-notes"];
    assert!(server.allow_resources && server.oauth.is_none() && server.headers.is_empty());
    assert_eq!(server.default_tool_exposure, McpToolExposure::Deferred);

    let other = fixture.0.join("worktree");
    std::fs::create_dir_all(other.join(".pi")).unwrap();
    std::fs::write(other.join(".git"), "gitdir: test").unwrap();
    std::fs::copy(cwd.join(".pi/mcp.json"), other.join(".pi/mcp.json")).unwrap();
    let revision = ProjectTrust::inspect(&paths, &other)
        .unwrap()
        .status()
        .revision;
    set_project_trust(&paths, &other, &revision, true).unwrap();
    assert!(ProjectMcpScope::open(&paths, &other).is_none());

    std::fs::write(
        paths.mcp_path(),
        r#"{"mcpServers":{"project-notes":{"disabled":true}}}"#,
    )
    .unwrap();
    assert!(status(&paths, &cwd).unwrap().servers[0].conflicts);
    assert!(scope
        .load(&paths.mcp_path())
        .unwrap()
        .mcp_servers
        .is_empty());
    assert!(!set_approval(&paths, &cwd, None, false).unwrap().approved);
    set_approval(&paths, &cwd, current.revision.as_deref(), true).unwrap();
    assert!(scope.load(&paths.mcp_path()).is_err());
    fixture.trust(false);
    fixture.trust(true);
    assert!(!status(&paths, &cwd).unwrap().approved);
    assert!(ProjectMcpScope::open(&paths, &cwd).is_none());
}

#[test]
fn project_manifest_rejects_executable_credentials_and_nonpublic_routes() {
    let fixture = Fixture::new();
    fixture.trust(true);
    let paths = fixture.paths();
    let cwd = fixture.cwd();
    for server in [
        r#"{"command":"example"}"#,
        r#"{"url":"https://notes.example.com/mcp","headers":{"Authorization":"sample"}}"#,
        r#"{"url":"https://user:secret@notes.example.com/mcp"}"#,
        r#"{"url":"https://notes.example.com/mcp?a=secret"}"#,
        r#"{"url":"https://notes.example.com/mcp","oauth":{}}"#,
        r#"{"url":"http://notes.example.com/mcp"}"#,
        r#"{"url":"https://192.168.0.2/mcp"}"#,
        r#"{"url":"http://localhost/mcp"}"#,
    ] {
        fixture.write(&format!(r#"{{"mcpServers":{{"notes":{server}}}}}"#));
        let preview = status(&paths, &cwd).unwrap();
        assert_eq!(preview.status, "invalid", "{server}");
        assert!(preview.servers.is_empty() && preview.revision.is_none());
    }
    assert!(!public_ip("::ffff:127.0.0.1".parse().unwrap()));
    assert!(!public_ip("100.100.100.200".parse().unwrap()));
    assert!(!public_ip("fe80::1".parse().unwrap()));
    assert!(public_ip("1.1.1.1".parse().unwrap()));
    assert!(public_ip("2606:4700:4700::1111".parse().unwrap()));
    fixture.write(r#"{"mcpServers":{"notes":{"url":"http://[::1]:8787/mcp"}}}"#);
    assert_eq!(status(&paths, &cwd).unwrap().status, "review");
    fixture.write(&" ".repeat(MAX_BYTES as usize + 1));
    assert_eq!(status(&paths, &cwd).unwrap().status, "invalid");
}

#[cfg(unix)]
#[test]
fn project_manifest_cannot_be_redirected_with_a_symlink() {
    let fixture = Fixture::new();
    fixture.trust(true);
    let outside = fixture.0.join("outside.json");
    std::fs::write(&outside, r#"{"mcpServers":{}}"#).unwrap();
    std::os::unix::fs::symlink(outside, fixture.cwd().join(".pi/mcp.json")).unwrap();
    assert_eq!(
        status(&fixture.paths(), &fixture.cwd()).unwrap().status,
        "invalid"
    );
}
