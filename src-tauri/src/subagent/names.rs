use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

/// The root agent's fixed model-facing name; no child may claim it.
pub const ROOT_AGENT_NAME: &str = "lead";

/// Validates one child agent segment (`1..=32` lowercase letters, digits, or hyphens,
/// starting with a lowercase letter, and never equal to `lead`).
pub fn is_valid_agent_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 || value == ROOT_AGENT_NAME {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

pub fn join_agent_path(parent_path: Option<&str>, name: Option<&str>) -> Option<String> {
    let parent = parent_path?;
    let seg = name?;
    if parent.is_empty() {
        Some(seg.to_string())
    } else {
        Some(format!("{parent}/{seg}"))
    }
}

pub fn agent_address(path: Option<&str>, session_id: &str) -> String {
    match path {
        Some("") => ROOT_AGENT_NAME.to_string(),
        Some(p) => p.to_string(),
        None => session_id.to_string(),
    }
}

pub fn parent_agent_path(path: &str) -> &str {
    match path.rfind('/') {
        Some(idx) => &path[..idx],
        None => "",
    }
}

/// RAII reservation of a sibling name under a specific creator session.
#[derive(Debug)]
pub struct SiblingNameReservation {
    parent_id: String,
    name: String,
    pending: Arc<Mutex<HashMap<String, HashSet<String>>>>,
}

impl SiblingNameReservation {
    pub fn name(&self) -> &str {
        &self.name
    }
}

impl Drop for SiblingNameReservation {
    fn drop(&mut self) {
        let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(set) = guard.get_mut(&self.parent_id) {
            set.remove(&self.name);
            if set.is_empty() {
                guard.remove(&self.parent_id);
            }
        }
    }
}

/// Tracks in-flight sibling name reservations synchronously across parallel tool calls.
#[derive(Default)]
pub struct SiblingNameReservations {
    pending: Arc<Mutex<HashMap<String, HashSet<String>>>>,
}

impl SiblingNameReservations {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reserve(
        &self,
        parent_id: &str,
        committed: &HashSet<String>,
        requested: Option<&str>,
    ) -> Result<SiblingNameReservation, String> {
        let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        let pending_set = guard.entry(parent_id.to_string()).or_default();
        let is_taken =
            |candidate: &str| committed.contains(candidate) || pending_set.contains(candidate);

        let chosen = match requested.map(str::trim).filter(|s| !s.is_empty()) {
            Some(req) => {
                if !is_valid_agent_name(req) {
                    return Err(format!(
                        "INVALID_AGENT_NAME: agent name {req:?} is invalid; use 1-32 lower-case letters, digits, or hyphens starting with a letter, other than \"{ROOT_AGENT_NAME}\""
                    ));
                }
                if is_taken(req) {
                    return Err(format!(
                        "DUPLICATE_AGENT_NAME: agent name {req:?} is already used by another subagent you created; choose another name"
                    ));
                }
                req.to_string()
            }
            None => {
                let mut ordinal = 1usize;
                loop {
                    let candidate = format!("agent-{ordinal}");
                    if !is_taken(&candidate) {
                        break candidate;
                    }
                    ordinal += 1;
                }
            }
        };

        pending_set.insert(chosen.clone());
        Ok(SiblingNameReservation {
            parent_id: parent_id.to_string(),
            name: chosen,
            pending: Arc::clone(&self.pending),
        })
    }
}
