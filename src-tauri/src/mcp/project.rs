use std::collections::BTreeMap;
use std::io::Read as _;
use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use reqwest::Url;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::config::paths::PiPaths;
use crate::config::project_trust::ProjectTrust;
use crate::config::write_file_atomic_private;
use crate::error::{AppError, AppResult};

use super::{load_mcp_config, McpConfig, McpServerConfig, McpToolExposure};

const MAX_BYTES: u64 = 32 * 1024;
const MAX_SERVERS: usize = 8;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    mcp_servers: BTreeMap<String, Server>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Server {
    url: String,
    #[serde(default)]
    allow_resources: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerPreview {
    id: String,
    url: String,
    allow_resources: bool,
    conflicts: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectMcpStatus {
    status: &'static str,
    path: String,
    revision: Option<String>,
    approved: bool,
    has_approval: bool,
    servers: Vec<ServerPreview>,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
struct Approval {
    revision: String,
    generation: String,
}

struct Candidate {
    revision: String,
    config: McpConfig,
}

pub(super) struct ProjectMcpScope {
    paths: PiPaths,
    cwd: PathBuf,
    approval: Approval,
}

pub(super) struct ProjectRequestGuard {
    pub scope: Arc<ProjectMcpScope>,
    pub global_path: PathBuf,
    pub id: String,
    pub config: McpServerConfig,
}

impl ProjectRequestGuard {
    pub fn check(&self) -> Result<(), String> {
        self.scope
            .load(&self.global_path)
            .ok()
            .and_then(|mut config| config.mcp_servers.remove(&self.id))
            .filter(|server| server == &self.config)
            .map(|_| ())
            .ok_or_else(|| unavailable().to_string())
    }
}

impl ProjectMcpScope {
    pub(super) fn open(paths: &PiPaths, cwd: &Path) -> Option<Self> {
        let trust = ProjectTrust::inspect(paths, cwd).ok()?;
        let root = trust.trusted_root()?;
        let candidate = candidate(&trust, root).ok()??;
        let approval =
            read_approval(paths, root).filter(|grant| grant.revision == candidate.revision)?;
        Some(Self {
            paths: paths.clone(),
            cwd: cwd.to_owned(),
            approval,
        })
    }

    pub(super) fn load(&self, global_path: &Path) -> AppResult<McpConfig> {
        let trust = ProjectTrust::inspect(&self.paths, &self.cwd)?;
        let root = trust.trusted_root().ok_or_else(unavailable)?;
        let candidate = candidate(&trust, root)?.ok_or_else(unavailable)?;
        if candidate.revision != self.approval.revision
            || read_approval(&self.paths, root).as_ref() != Some(&self.approval)
        {
            return Err(unavailable());
        }
        let global = load_mcp_config(global_path)?;
        let mut config = candidate.config;
        config
            .mcp_servers
            .retain(|id, _| !global.mcp_servers.contains_key(id));
        Ok(config)
    }
}

fn unavailable() -> AppError {
    AppError::Config("Project MCP approval changed or is unavailable. Review the current configuration and start a new run.".into())
}

fn manifest_path(root: &Path) -> PathBuf {
    root.join(".pi").join("mcp.json")
}

fn open_manifest(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt as _;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options.open(path)
}

fn regular_file(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt as _;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    metadata.is_file()
}

fn approval_path(paths: &PiPaths, root: &Path) -> PathBuf {
    let key = Sha256::digest(root.as_os_str().as_encoded_bytes());
    paths
        .agent_dir
        .join("project-mcp")
        .join(format!("{key:x}.json"))
}

fn read_approval(paths: &PiPaths, root: &Path) -> Option<Approval> {
    let mut bytes = Vec::new();
    std::fs::File::open(approval_path(paths, root))
        .ok()?
        .take(4096)
        .read_to_end(&mut bytes)
        .ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub(super) fn literal_loopback(url: &Url) -> bool {
    literal_ip(url).is_some_and(|address| address.is_loopback())
}

fn literal_ip(url: &Url) -> Option<IpAddr> {
    url.host_str()?.trim_matches(['[', ']']).parse().ok()
}

pub(super) struct PublicDns;

impl reqwest::dns::Resolve for PublicDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_owned();
        Box::pin(async move {
            let addrs: Vec<_> = tokio::net::lookup_host((host.as_str(), 0))
                .await?
                .filter(|address| public_ip(address.ip()))
                .collect();
            if addrs.is_empty() {
                return Err(std::io::Error::other(
                    "Project MCP hostname did not resolve to a public address.",
                )
                .into());
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [first, second, third, _] = ip.octets();
            !(ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_documentation()
                || first == 0
                || first >= 224
                || (first == 100 && (64..=127).contains(&second))
                || (first == 198 && (18..=19).contains(&second))
                || (first == 192 && second == 0 && third == 0)
                || ip == Ipv4Addr::BROADCAST)
        }
        IpAddr::V6(ip) => {
            let segments = ip.segments();
            segments[0] & 0xe000 == 0x2000
                && !(segments[0] == 0x2001 && (segments[1] < 0x0200 || segments[1] == 0x0db8))
                && segments[0] != 0x2002
        }
    }
}

fn candidate(trust: &ProjectTrust, root: &Path) -> AppResult<Option<Candidate>> {
    let path = manifest_path(root);
    let metadata = match std::fs::symlink_metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        other => other?,
    };
    let invalid = || {
        AppError::Config("Invalid project MCP configuration. Expected a small regular .pi/mcp.json file with credential-free HTTP server entries.".into())
    };
    if !regular_file(&metadata) || std::fs::canonicalize(&path)? != path {
        return Err(invalid());
    }
    let file = open_manifest(&path)?;
    if !regular_file(&file.metadata()?) || std::fs::canonicalize(&path)? != path {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES || std::fs::canonicalize(&path)? != path {
        return Err(invalid());
    }
    let manifest: Manifest = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    if manifest.mcp_servers.len() > MAX_SERVERS {
        return Err(invalid());
    }
    let mut config = McpConfig::default();
    for (id, server) in manifest.mcp_servers {
        if id.is_empty()
            || id.len() > 32
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        {
            return Err(invalid());
        }
        let url = Url::parse(&server.url).map_err(|_| invalid())?;
        let allowed_host =
            url.has_host() && literal_ip(&url).is_none_or(|ip| ip.is_loopback() || public_ip(ip));
        if !allowed_host
            || server.url.len() > 512
            || server
                .url
                .chars()
                .any(|ch| ch.is_control() || ch.is_whitespace())
            || !(url.scheme() == "https" || (url.scheme() == "http" && literal_loopback(&url)))
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(invalid());
        }
        config.mcp_servers.insert(
            format!("project-{id}"),
            McpServerConfig {
                transport: Some("http".into()),
                url: Some(url.to_string()),
                default_tool_exposure: McpToolExposure::Deferred,
                allow_resources: server.allow_resources,
                ..Default::default()
            },
        );
    }
    let mut digest = Sha256::new();
    digest.update(serde_json::to_vec(&trust.approval_binding())?);
    digest.update(bytes);
    Ok(Some(Candidate {
        revision: format!("{:x}", digest.finalize()),
        config,
    }))
}

pub(crate) fn status(paths: &PiPaths, cwd: &Path) -> AppResult<ProjectMcpStatus> {
    let trust = ProjectTrust::inspect(paths, cwd)?;
    let mut status = ProjectMcpStatus {
        status: "untrusted",
        path: format!("{}/.pi/mcp.json", trust.status().root),
        revision: None,
        approved: false,
        has_approval: false,
        servers: Vec::new(),
    };
    let Some(root) = trust.trusted_root() else {
        return Ok(status);
    };
    let approval = read_approval(paths, root);
    status.has_approval = approval.is_some();
    let candidate = match candidate(&trust, root) {
        Ok(Some(candidate)) => candidate,
        Ok(None) => {
            status.status = "missing";
            return Ok(status);
        }
        Err(_) => {
            status.status = "invalid";
            return Ok(status);
        }
    };
    let global = load_mcp_config(&paths.mcp_path())?;
    status.status = "review";
    status.approved = approval.is_some_and(|grant| grant.revision == candidate.revision);
    status.revision = Some(candidate.revision);
    status.servers = candidate
        .config
        .mcp_servers
        .into_iter()
        .map(|(id, server)| ServerPreview {
            conflicts: global.mcp_servers.contains_key(&id),
            id,
            url: server.url.unwrap_or_default(),
            allow_resources: server.allow_resources,
        })
        .collect();
    status.servers.sort_by(|left, right| left.id.cmp(&right.id));
    Ok(status)
}

pub(crate) fn set_approval(
    paths: &PiPaths,
    cwd: &Path,
    expected_revision: Option<&str>,
    approved: bool,
) -> AppResult<ProjectMcpStatus> {
    let trust = ProjectTrust::inspect(paths, cwd)?;
    let root = trust.trusted_root().ok_or_else(unavailable)?;
    let path = approval_path(paths, root);
    if approved {
        let candidate = candidate(&trust, root)?
            .filter(|entry| {
                Some(entry.revision.as_str()) == expected_revision
                    && !entry.config.mcp_servers.is_empty()
            })
            .ok_or_else(unavailable)?;
        let grant = Approval {
            revision: candidate.revision,
            generation: Uuid::new_v4().to_string(),
        };
        write_file_atomic_private(&path, &serde_json::to_vec(&grant)?)?;
    } else if let Err(error) = std::fs::remove_file(path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            return Err(error.into());
        }
    }
    status(paths, cwd)
}

#[cfg(test)]
mod tests;
