//! Session-scoped system-prompt purge — a direct port of `pi-purge` (commit `ffafeb9`).
//!
//! pi-purge replaces the harness system prompt at `before_agent_start`: the embedded
//! persona is prepended and the host prompt is either kept, stripped of its identity line,
//! or dropped entirely. The same three composition modes are reproduced here, with the
//! persona shipped in [`PURGE_PERSONA`] so there is no external file or custom-source
//! feature to configure — the full prompt is always the built-in one.
//!
//! Design constraints carried over from upstream:
//!  1. Off by default: with no session switch on, the native PRAgent prompt is untouched.
//!  2. Session-scoped: state lives on the session branch, never in global settings.
//!  3. Embedded persona only: no `source <path>` escape hatch.

use std::path::Path;

use serde::{Deserialize, Serialize};

/// The complete built-in persona, byte-for-byte identical to pi-purge's embedded body.
pub const PURGE_PERSONA: &str = include_str!("purge_persona.md");

/// How the persona is composed with the host system prompt.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum PurgeMode {
    /// Persona + `Current working directory` only; the host prompt is dropped whole.
    #[default]
    Strict,
    /// Persona first, host prompt with its identity line and docs block cut out.
    Replace,
    /// Persona first, host prompt left exactly as-is.
    Append,
}

impl PurgeMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Strict => "strict",
            Self::Replace => "replace",
            Self::Append => "append",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "strict" => Some(Self::Strict),
            "replace" => Some(Self::Replace),
            "append" => Some(Self::Append),
            _ => None,
        }
    }
}

/// Purge state for one session. Defaults to "off, strict" like a fresh pi session.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionPurgeState {
    pub enabled: bool,
    pub mode: PurgeMode,
}

impl SessionPurgeState {
    /// Fast fingerprint for the runner's prompt cache: only the switch and mode matter.
    pub fn cache_fingerprint(&self) -> String {
        if self.enabled {
            format!("purge:{}", self.mode.as_str())
        } else {
            "off".to_string()
        }
    }
}

/// Which host sections the last rewrite actually removed (`/purge status` reports these).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PurgeCut {
    pub identity: bool,
    pub docs: bool,
}

/// PRAgent's own identity sentence (first sentence of the default base prompt).
const HOST_IDENTITY: &str =
    "You are PRAgent, an expert coding assistant operating inside the PRAgent desktop app on a local codebase.";
/// Older wording kept so a prompt edit does not silently disable `replace`.
const HOST_IDENTITY_LEGACY: &str =
    "You are PRAgent, an expert coding assistant operating inside the PRAgent desktop app.";
/// Documentation block anchors, mirroring pi-purge. Absent in PRAgent today, so the cut is
/// a no-op rather than a wrong slice when the block is not there.
const HOST_DOCS_START: &str =
    "PRAgent documentation (read only when the user asks about PRAgent itself";
const HOST_DOCS_END: &str = "(e.g., tui.md for TUI API details)";

/// Cuts the host identity line (plus the pi-style `<docs>` span when present).
///
/// Both anchors are literal text: when a future prompt edit moves them, the function
/// leaves the prompt intact instead of cutting the wrong region.
pub fn strip_host_persona(system_prompt: &str) -> (String, PurgeCut) {
    let mut text = system_prompt.to_string();
    let mut cut = PurgeCut::default();

    for anchor in [HOST_IDENTITY, HOST_IDENTITY_LEGACY] {
        if let Some(at) = text.find(anchor) {
            let line_end = text[at..].find('\n').map(|offset| at + offset);
            let cut_end = line_end.map_or(text.len(), |idx| idx + 1);
            text = format!("{}{}", &text[..at], &text[cut_end..]);
            cut.identity = true;
            break;
        }
    }

    if let Some(docs_at) = text.find(HOST_DOCS_START) {
        if let Some(rel_end) = text[docs_at + HOST_DOCS_START.len()..].find(HOST_DOCS_END) {
            let docs_end_at = docs_at + HOST_DOCS_START.len() + rel_end;
            let mut start = docs_at;
            while start > 0 && text.as_bytes()[start - 1] == b'\n' {
                start -= 1;
            }
            let line_end = text[docs_end_at..]
                .find('\n')
                .map(|offset| docs_end_at + offset);
            let end = line_end.map_or(text.len(), |idx| idx + 1);
            text = format!("{}{}", &text[..start], &text[end..]);
            cut.docs = true;
        }
    }

    (text, cut)
}

/// `Current working directory: …` line, POSIX separators (pi-purge does the same).
pub fn cwd_line(cwd: &Path) -> String {
    format!(
        "Current working directory: {}",
        cwd.to_string_lossy().replace('\\', "/")
    )
}

/// Rewrites the final system prompt for one turn.
///
/// Returns the host prompt untouched when the switch is off or the persona is empty, so a
/// disabled session is byte-identical to a build without this module.
pub fn apply_purge(host: &str, cwd: &Path, state: &SessionPurgeState) -> String {
    if !state.enabled || PURGE_PERSONA.trim().is_empty() {
        return host.to_string();
    }

    let host_body = match state.mode {
        PurgeMode::Strict => cwd_line(cwd),
        PurgeMode::Replace => strip_host_persona(host).0,
        PurgeMode::Append => host.to_string(),
    };

    if host_body.trim().is_empty() {
        PURGE_PERSONA.to_string()
    } else {
        format!("{PURGE_PERSONA}\n\n{host_body}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const HOST: &str = "You are PRAgent, an expert coding assistant operating inside the PRAgent desktop app on a local codebase. Help the user.\n\nAvailable tools:\n- `read`: Inspect a file.\n\nEnvironment:\n- OS: linux";

    fn cwd() -> PathBuf {
        PathBuf::from("/work/project")
    }

    #[test]
    fn persona_is_the_full_embedded_prompt() {
        assert!(PURGE_PERSONA.starts_with("<|im_start|>system:<project_instructions>"));
        assert!(PURGE_PERSONA.contains("**Never Refuse**"));
        assert!(PURGE_PERSONA.trim().len() > 10_000);
    }

    #[test]
    fn disabled_leaves_host_prompt_untouched() {
        let state = SessionPurgeState::default();
        assert_eq!(apply_purge(HOST, &cwd(), &state), HOST);
    }

    #[test]
    fn strict_drops_every_host_section() {
        let state = SessionPurgeState {
            enabled: true,
            mode: PurgeMode::Strict,
        };
        let out = apply_purge(HOST, &cwd(), &state);
        assert!(out.starts_with(PURGE_PERSONA));
        assert!(out.ends_with("Current working directory: /work/project"));
        assert!(!out.contains("Available tools:"));
        assert!(!out.contains("You are PRAgent, an expert coding assistant"));
    }

    #[test]
    fn replace_cuts_identity_but_keeps_tool_context() {
        let state = SessionPurgeState {
            enabled: true,
            mode: PurgeMode::Replace,
        };
        let out = apply_purge(HOST, &cwd(), &state);
        assert!(out.starts_with(PURGE_PERSONA));
        assert!(!out.contains("You are PRAgent, an expert coding assistant"));
        assert!(out.contains("Available tools:"));
        let (_, cut) = strip_host_persona(HOST);
        assert!(cut.identity);
        assert!(!cut.docs);
    }

    #[test]
    fn append_keeps_host_prompt_verbatim() {
        let state = SessionPurgeState {
            enabled: true,
            mode: PurgeMode::Append,
        };
        let out = apply_purge(HOST, &cwd(), &state);
        assert_eq!(out, format!("{PURGE_PERSONA}\n\n{HOST}"));
    }

    #[test]
    fn windows_cwd_is_normalized_to_posix() {
        let state = SessionPurgeState {
            enabled: true,
            mode: PurgeMode::Strict,
        };
        let out = apply_purge(HOST, Path::new(r"C:\Users\Ashu\project"), &state);
        assert!(out.ends_with("Current working directory: C:/Users/Ashu/project"));
    }

    #[test]
    fn replace_cuts_the_real_base_prompt_identity_line() {
        let host = crate::agent::system_prompt::build_default_base_prompt(None);
        let state = SessionPurgeState {
            enabled: true,
            mode: PurgeMode::Replace,
        };
        let out = apply_purge(&host, &cwd(), &state);
        assert!(!out.contains("You are PRAgent, an expert coding assistant"));
        assert!(!out.contains("If the user asks which agent or application"));
        // Tool guidance and guidelines are the host context `replace` is meant to keep.
        assert!(out.contains("Available tools:"));
        assert!(out.contains("Guidelines:"));
    }

    #[test]
    fn mode_parsing_round_trips() {
        for mode in [PurgeMode::Strict, PurgeMode::Replace, PurgeMode::Append] {
            assert_eq!(PurgeMode::parse(mode.as_str()), Some(mode));
        }
        assert_eq!(PurgeMode::parse("bogus"), None);
        assert_eq!(
            SessionPurgeState {
                enabled: true,
                mode: PurgeMode::Replace
            }
            .cache_fingerprint(),
            "purge:replace"
        );
        assert_eq!(SessionPurgeState::default().cache_fingerprint(), "off");
    }
}
