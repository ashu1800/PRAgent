use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::agent::runner::{
    start_agent_run_with_sink, AgentRunOptions, AgentStreamEvent, EventSink, SubagentRunMeta,
};
use crate::agent::state::{ActiveRunHandle, AppRuntimeState, PendingSubagentInput};
use crate::config::models::{
    build_resolved_providers, find_resolved_model, is_model_enabled, load_models_config,
    ResolvedModel,
};
use crate::config::paths::PiPaths;
use crate::config::settings::{load_settings, merge_settings, PiSettings, ThinkingLevel};
use crate::error::AppResult;
use crate::llm::{AgentMessage, AssistantContentPart, UserContentPart};
use crate::session::manager::SessionManager;
use crate::session::path::session_dir_for_cwd;
use crate::session::schema::{MessageSource, SessionPayload};
use crate::session::team::TeamActor;

use super::messages::{
    create_settlement_notice, format_agent_message_text, with_result_delivery_guidance,
};
use super::names::{
    agent_address, join_agent_path, parent_agent_path, SiblingNameReservations, ROOT_AGENT_NAME,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SubagentMode {
    Spawn,
    Fork,
}

impl SubagentMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            SubagentMode::Spawn => "spawn",
            SubagentMode::Fork => "fork",
        }
    }
}

/// How a `wait_agent` call ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitAgentOutcome {
    /// New input (subagent result, background job notice, or user steering) is ready.
    InputReady,
    /// Nothing arrived before the timeout elapsed.
    TimedOut,
    /// Nothing was running that could ever wake the caller, so no wait happened.
    NothingToWaitFor,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentInfo {
    pub child_id: String,
    pub parent_session_id: String,
    pub root_session_id: String,
    pub name: String,
    pub label: String,
    pub mode: String,
    pub provider: String,
    pub model_id: String,
    pub status: String, // "running" | "completed" | "error" | "aborted" | "inactive"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    pub delegation_depth: u32,
    pub created_at: i64,
    /// Start of the current epoch (reset on resume), epoch millis.
    #[serde(default)]
    pub started_at: i64,
    /// End of the last epoch; None while running or when unknown (durable catalog).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
    pub session_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentTreeSnapshot {
    pub root_session_id: String,
    pub running: usize,
    pub limit: usize,
    pub subagents: Vec<SubagentInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentListEntry {
    pub name: String,
    pub status: String, // "running" | "inactive" | "unavailable"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentListAgentsResult {
    pub running: usize,
    pub limit: usize,
    pub agents: Vec<SubagentListEntry>,
}

#[derive(Clone)]
pub struct RootSessionSpec {
    pub session_id: String,
    pub session_arc: Arc<tokio::sync::Mutex<SessionManager>>,
    pub handle: ActiveRunHandle,
    pub provider: String,
    pub model_id: String,
    pub session_path: String,
    pub agent_dir_override: Option<PathBuf>,
    pub scope: RunScope,
}

#[derive(Clone)]
pub struct SubagentStartSpec {
    pub parent_session_id: String,
    pub mode: SubagentMode,
    pub description: String,
    pub name: Option<String>,
    pub prompt: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub state: Arc<AppRuntimeState>,
    pub parent_run_options: AgentRunOptions,
}

#[derive(Clone)]
pub struct LiveAgentEntry {
    pub session_id: String,
    pub root_id: String,
    pub ancestors: Vec<String>,
    pub path: String, // "" for root, "reviewer" or "reviewer/checker" for descendants
    pub session_arc: Arc<tokio::sync::Mutex<SessionManager>>,
    pub handle: ActiveRunHandle,
    pub omit_closing_text: Arc<AtomicBool>,
    pub is_root: bool,
    pub delegation_depth: u32,
    pub label: String,
    pub mode: String,
    pub provider: String,
    pub model_id: String,
    pub created_at: i64,
    pub session_path: String,
    pub agent_dir_override: Option<PathBuf>,
    pub scope: RunScope,
    /// Run id of the parent run this agent reports to ("" for roots).
    pub parent_run_id: String,
}

/// Capability scope an agent runs under. Children inherit it, and a cold resume
/// re-derives it from the live root so it can never exceed the tree's current limits.
#[derive(Clone, Default)]
pub struct RunScope {
    pub tools_override: Option<Vec<String>>,
    pub api_key_override: Option<String>,
    pub api_key_override_provider: Option<String>,
    pub mcp_manager: Option<Arc<crate::mcp::McpManager>>,
    pub permission_mode_override: Option<String>,
}

impl RunScope {
    pub fn of(opts: &AgentRunOptions) -> Self {
        Self {
            tools_override: opts.tools_override.clone(),
            api_key_override: opts.api_key_override.clone(),
            api_key_override_provider: opts.api_key_override_provider.clone(),
            mcp_manager: opts.mcp_manager.clone(),
            permission_mode_override: opts.permission_mode_override.clone(),
        }
    }
}

/// Most restrictive of the given permission modes (readOnly > confirm > full).
/// Absent/unknown values count as `full`, matching the runner's tool gate.
pub fn strictest_permission<'a>(modes: impl IntoIterator<Item = Option<&'a str>>) -> String {
    let rank = |m: &str| match m.trim().to_ascii_lowercase().as_str() {
        "readonly" | "read_only" | "read-only" => 2,
        "confirm" => 1,
        _ => 0,
    };
    match modes.into_iter().flatten().map(rank).max().unwrap_or(0) {
        2 => "readOnly",
        1 => "confirm",
        _ => "full",
    }
    .to_string()
}

#[derive(Default)]
struct ActivationPool {
    slots: Mutex<HashSet<String>>,
}

impl ActivationPool {
    fn len(&self) -> usize {
        self.slots.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    fn reserve(self: &Arc<Self>, limit: usize) -> Result<SlotReservation, String> {
        let slot_id = uuid::Uuid::new_v4().to_string();
        let mut guard = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= limit {
            return Err(format!(
                "ACTIVATION_LIMIT_REACHED: subagent limit reached (active child limit: {limit}); wait for an existing child to finish or complete this work with the current agents"
            ));
        }
        guard.insert(slot_id.clone());
        Ok(SlotReservation {
            pool: Arc::clone(self),
            slot_id,
        })
    }
}

struct SlotReservation {
    pool: Arc<ActivationPool>,
    slot_id: String,
}

impl Drop for SlotReservation {
    fn drop(&mut self) {
        self.pool
            .slots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.slot_id);
    }
}

#[derive(Clone)]
struct SettledChildMeta {
    info: SubagentInfo,
    ancestors: Vec<String>,
    path: String,
}

pub struct SubagentRuntime {
    live_agents: DashMap<String, Arc<LiveAgentEntry>>,
    root_pools: DashMap<String, Arc<ActivationPool>>,
    closing_roots: DashMap<String, ()>,
    /// 跟踪正在准入（spawn/fork/冷恢复）的子代理数量，避免关闭根会话时的 TOCTOU 竞态。
    root_admissions: DashMap<String, Arc<AtomicUsize>>,
    settled_children: DashMap<String, SettledChildMeta>,
    name_reservations: SiblingNameReservations,
    child_locks: DashMap<String, Arc<tokio::sync::Mutex<()>>>,
    /// Children that left `live_agents` but have not yet delivered their settlement
    /// notice. Parents must keep waiting for these, or the final result is lost.
    settling: DashMap<String, Arc<LiveAgentEntry>>,
}

struct AdmissionGuard {
    counter: Arc<AtomicUsize>,
}

impl Drop for AdmissionGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::AcqRel);
    }
}

impl Default for SubagentRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl SubagentRuntime {
    pub fn new() -> Self {
        Self {
            live_agents: DashMap::new(),
            root_pools: DashMap::new(),
            closing_roots: DashMap::new(),
            root_admissions: DashMap::new(),
            settled_children: DashMap::new(),
            name_reservations: SiblingNameReservations::new(),
            child_locks: DashMap::new(),
            settling: DashMap::new(),
        }
    }

    fn begin_admission(&self, root_id: &str) -> AdmissionGuard {
        let counter = self
            .root_admissions
            .entry(root_id.to_string())
            .or_insert_with(|| Arc::new(AtomicUsize::new(0)))
            .clone();
        counter.fetch_add(1, Ordering::AcqRel);
        AdmissionGuard { counter }
    }

    fn has_in_flight_admissions(&self, root_id: &str) -> bool {
        self.root_admissions
            .get(root_id)
            .is_some_and(|c| c.load(Ordering::Acquire) > 0)
    }

    fn root_pool(&self, root_id: &str) -> Arc<ActivationPool> {
        self.root_pools
            .entry(root_id.to_string())
            .or_insert_with(|| Arc::new(ActivationPool::default()))
            .clone()
    }

    fn child_lock(&self, child_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.child_locks
            .entry(child_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    pub fn register_root(&self, spec: RootSessionSpec) {
        self.closing_roots.remove(&spec.session_id);
        let session_id = spec.session_id.clone();
        let entry = Arc::new(LiveAgentEntry {
            session_id: spec.session_id,
            root_id: session_id.clone(),
            ancestors: Vec::new(),
            path: String::new(),
            session_arc: spec.session_arc,
            handle: spec.handle,
            omit_closing_text: Arc::new(AtomicBool::new(false)),
            is_root: true,
            delegation_depth: 0,
            label: "root agent".to_string(),
            mode: "root".to_string(),
            provider: spec.provider,
            model_id: spec.model_id,
            created_at: Utc::now().timestamp_millis(),
            session_path: spec.session_path,
            agent_dir_override: spec.agent_dir_override,
            scope: spec.scope,
            parent_run_id: String::new(),
        });
        self.live_agents.insert(session_id, entry);
    }

    /// Unregisters a root after its run and releases idle per-tree runtime state.
    /// Returns ids of settled children whose in-memory sessions may be dropped
    /// (a later cold resume reopens them from disk).
    pub fn unregister_root(&self, session_id: &str) -> Vec<String> {
        self.live_agents.remove(session_id);
        self.release_root(session_id)
    }

    /// Removes the root only when it still belongs to `run_id`, then releases its state.
    /// Used by a straggler reaper so it cannot evict a newer run that took over.
    pub fn unregister_root_if(&self, session_id: &str, run_id: &str) -> Option<Vec<String>> {
        self.live_agents
            .remove_if(session_id, |_, entry| entry.handle.run_id == run_id)
            .map(|_| self.release_root(session_id))
    }

    /// Releases settled state only when no run currently owns the session.
    pub fn release_root_if_absent(&self, session_id: &str) -> Vec<String> {
        if self.live_agents.contains_key(session_id) {
            return Vec::new();
        }
        self.release_root(session_id)
    }

    fn release_root(&self, session_id: &str) -> Vec<String> {
        self.closing_roots.remove(session_id);
        self.root_pools.remove_if(session_id, |_, p| p.len() == 0);
        let idle: Vec<String> = self
            .settled_children
            .iter()
            .filter(|m| {
                m.info.root_session_id == session_id
                    && !self.live_agents.contains_key(m.key())
                    && !self.settling.contains_key(m.key())
            })
            .map(|m| m.key().clone())
            .collect();
        for id in &idle {
            self.child_locks
                .remove_if(id, |_, lock| Arc::strong_count(lock) == 1);
        }
        idle
    }

    pub fn live_entry(&self, session_id: &str) -> Option<Arc<LiveAgentEntry>> {
        self.live_agents
            .get(session_id)
            .map(|e| Arc::clone(e.value()))
    }

    pub fn names_of(&self, agent_id: &str) -> Option<(String, Option<String>)> {
        let entry = self
            .live_agents
            .get(agent_id)
            .map(|e| Arc::clone(e.value()))?;
        if entry.is_root {
            return Some((ROOT_AGENT_NAME.to_string(), None));
        }
        let self_name = agent_address(Some(entry.path.as_str()), &entry.session_id);
        let parent_name = entry.ancestors.last().map(|pid| {
            if pid == &entry.root_id {
                ROOT_AGENT_NAME.to_string()
            } else {
                let p_path = parent_agent_path(&entry.path);
                if p_path.is_empty() {
                    self.live_agents
                        .get(pid)
                        .map(|p| agent_address(Some(p.path.as_str()), pid))
                        .unwrap_or_else(|| pid.clone())
                } else {
                    p_path.to_string()
                }
            }
        });
        Some((self_name, parent_name))
    }

    pub fn has_active_children(&self, parent_or_root_id: &str) -> bool {
        let is_descendant = |v: &LiveAgentEntry| {
            !v.is_root
                && (v.root_id == parent_or_root_id
                    || v.ancestors.iter().any(|a| a == parent_or_root_id))
        };
        self.live_agents
            .iter()
            .any(|item| is_descendant(item.value()))
            || self.settling.iter().any(|item| is_descendant(item.value()))
    }

    /// Cancels all live children in `root_id`'s subagent tree and waits briefly for cleanup.
    /// Re-scans every tick so descendants spawned mid-drain are cancelled too.
    pub async fn drain_descendants_of(&self, root_id: &str) {
        self.closing_roots.insert(root_id.to_string(), ());
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let mut still_live = false;
            for item in self.live_agents.iter() {
                let v = item.value();
                if !v.is_root && v.root_id == root_id {
                    v.handle.cancel.cancel();
                    still_live = true;
                }
            }
            if !still_live && !self.has_in_flight_admissions(root_id)
                || tokio::time::Instant::now() >= deadline
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// Cancels every live descendant of `agent_id` (its whole subtree).
    fn cancel_subtree(&self, agent_id: &str) {
        for item in self.live_agents.iter() {
            if item.value().ancestors.iter().any(|a| a == agent_id) {
                item.value().handle.cancel.cancel();
            }
        }
    }

    pub fn active_count(&self, root_id: &str) -> usize {
        self.root_pools.get(root_id).map(|p| p.len()).unwrap_or(0)
    }

    /// Starts a new in-process child subagent (`spawn` or `fork`), returning `(child_id, full_name)`.
    pub async fn start_activation(
        self: &Arc<Self>,
        spec: SubagentStartSpec,
    ) -> Result<(String, String), String> {
        let parent_entry = self
            .live_agents
            .get(&spec.parent_session_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| {
                "UNAUTHORIZED: subagent tool requires an active live parent session".to_string()
            })?;
        let root_id = parent_entry.root_id.clone();

        let _admission = self.begin_admission(&root_id);
        if self.closing_roots.contains_key(&root_id) {
            return Err(format!(
                "DRAINING: subagent tree \"{root_id}\" is closing and cannot admit new children"
            ));
        }
        if parent_entry.handle.cancel.is_cancelled() {
            return Err("CANCELLED: parent agent run has been cancelled".to_string());
        }

        let desc = spec.description.trim();
        if desc.is_empty() {
            return Err("description must not be empty".to_string());
        }
        let prompt_text = spec.prompt.trim();
        if prompt_text.is_empty() {
            return Err("prompt must not be empty".to_string());
        }

        let paths =
            PiPaths::resolve_with_dir(spec.parent_run_options.agent_dir_override.as_deref());
        let global_settings =
            load_settings(&paths.global_settings_path()).map_err(|e| e.to_string())?;
        let (
            cwd,
            worktree,
            parent_provider,
            parent_model,
            parent_thinking,
            parent_plan_mode,
            committed_names,
            seed_entries,
            persist,
            settings,
        ) = {
            let mgr = parent_entry.session_arc.lock().await;
            mgr.header
                .ensure_workspace_available()
                .map_err(|err| err.to_string())?;
            let cwd = PathBuf::from(&mgr.header.cwd);
            let proj_settings = crate::config::settings::load_project_settings(&paths, &cwd)
                .ok()
                .flatten();
            let settings = merge_settings(&global_settings, proj_settings.as_ref());
            let built = mgr.build_context(&settings);
            let committed: HashSet<String> = mgr
                .own_subagent_catalog()
                .into_iter()
                .map(|c| c.name)
                .collect();
            let seed = if spec.mode == SubagentMode::Fork {
                mgr.completed_turn_prefix()
            } else {
                Vec::new()
            };
            (
                cwd,
                mgr.header.worktree.clone(),
                built.active_provider,
                built.active_model_id,
                built.thinking_level,
                built.plan_mode,
                committed,
                seed,
                mgr.persist,
                settings,
            )
        };
        let sub_cfg = settings.subagent.clone().unwrap_or_default();
        if !sub_cfg.is_enabled() {
            return Err("SUBAGENT_DISABLED: subagents are disabled in settings".to_string());
        }

        let max_depth = sub_cfg.effective_max_depth();
        let child_depth = parent_entry
            .delegation_depth
            .checked_add(1)
            .ok_or_else(|| "INVALID_DEPTH: subagent child depth overflow".to_string())?;
        if child_depth > max_depth {
            return Err(format!(
                "DEPTH_EXCEEDED: subagent depth {child_depth} exceeds maxDepth {max_depth}"
            ));
        }

        let max_active = sub_cfg.effective_max_active();
        let (child_provider, child_model, child_thinking) = self.resolve_child_route(
            &paths,
            &settings,
            &sub_cfg,
            &parent_provider,
            &parent_model,
            parent_thinking,
            spec.provider.as_deref(),
            spec.model.as_deref(),
            spec.reasoning_effort.as_deref(),
        )?;

        let name_guard = self.name_reservations.reserve(
            &spec.parent_session_id,
            &committed_names,
            spec.name.as_deref(),
        )?;
        let segment_name = name_guard.name().to_string();
        let full_path = join_agent_path(Some(parent_entry.path.as_str()), Some(&segment_name))
            .unwrap_or_else(|| segment_name.clone());

        let pool = self.root_pool(&root_id);
        let slot_guard = pool.reserve(max_active)?;

        // Capture permission scope at delegation boundary (pinned non-interactive for confirm).
        // A child is never wider than its parent's own effective mode.
        let effective_perm = strictest_permission([
            spec.parent_run_options.permission_mode_override.as_deref(),
            settings.permission_mode.as_deref(),
            parent_plan_mode.then_some("readOnly"),
        ]);

        let descriptor = SessionPayload::SubagentDescriptor {
            mode: spec.mode.as_str().to_string(),
            label: desc.to_string(),
            agent_provider: child_provider.clone(),
            agent_model: child_model.clone(),
            thinking_level: child_thinking,
            inherited_entry_count: seed_entries.len(),
            permission_mode: Some(effective_perm.clone()),
        };

        let session_dir = if persist {
            parent_entry
                .session_arc
                .lock()
                .await
                .file_path
                .parent()
                .map(Path::to_path_buf)
        } else {
            None
        };

        let child_mgr = SessionManager::create_subagent_child(
            &cwd,
            persist,
            session_dir.as_deref(),
            &spec.parent_session_id,
            child_depth,
            &child_provider,
            &child_model,
            child_thinking,
            &seed_entries,
            descriptor,
            worktree,
        )
        .map_err(|e| format!("Failed to create child session: {e}"))?;

        let child_id = child_mgr.header.id.clone();
        let child_path = child_mgr.file_path.to_string_lossy().to_string();
        let created_at = Utc::now().timestamp_millis();
        let child_arc = Arc::new(tokio::sync::Mutex::new(child_mgr));

        // Past this point any early return leaves a durable child session that no catalog
        // references, so drop the file first.
        if self.closing_roots.contains_key(&root_id) || parent_entry.handle.cancel.is_cancelled() {
            if persist {
                let _ = std::fs::remove_file(&child_path);
            }
            return Err("CANCELLED: parent cancelled during subagent startup".to_string());
        }

        // Commit catalog entry on parent before releasing name reservation guard.
        {
            let mut parent_mgr = parent_entry.session_arc.lock().await;
            if let Err(e) = parent_mgr.append_payload(SessionPayload::SubagentCatalog {
                child_id: child_id.clone(),
                name: segment_name.clone(),
                label: desc.to_string(),
                mode: spec.mode.as_str().to_string(),
                provider: child_provider.clone(),
                model_id: child_model.clone(),
                created_at,
            }) {
                if persist {
                    let _ = std::fs::remove_file(&child_path);
                }
                return Err(format!("Failed to append subagent catalog: {e}"));
            }
        }

        let mut ancestors = parent_entry.ancestors.clone();
        ancestors.push(spec.parent_session_id.clone());

        let child_handle = ActiveRunHandle::new(uuid::Uuid::new_v4().to_string());
        let child_entry = Arc::new(LiveAgentEntry {
            session_id: child_id.clone(),
            root_id: root_id.clone(),
            ancestors,
            path: full_path.clone(),
            session_arc: Arc::clone(&child_arc),
            handle: child_handle.clone(),
            omit_closing_text: Arc::new(AtomicBool::new(false)),
            is_root: false,
            delegation_depth: child_depth,
            label: desc.to_string(),
            mode: spec.mode.as_str().to_string(),
            provider: child_provider.clone(),
            model_id: child_model.clone(),
            created_at,
            session_path: child_path.clone(),
            agent_dir_override: spec.parent_run_options.agent_dir_override.clone(),
            parent_run_id: parent_entry.handle.run_id.clone(),
            scope: RunScope {
                permission_mode_override: Some(effective_perm.clone()),
                ..RunScope::of(&spec.parent_run_options)
            },
        });

        let info = SubagentInfo {
            child_id: child_id.clone(),
            parent_session_id: spec.parent_session_id.clone(),
            root_session_id: root_id.clone(),
            name: full_path.clone(),
            label: desc.to_string(),
            mode: spec.mode.as_str().to_string(),
            provider: child_provider,
            model_id: child_model,
            status: "running".to_string(),
            stop_reason: None,
            delegation_depth: child_depth,
            created_at,
            started_at: created_at,
            finished_at: None,
            session_path: child_path.clone(),
        };
        if self.closing_roots.contains_key(&root_id) || parent_entry.handle.cancel.is_cancelled() {
            if persist {
                let _ = std::fs::remove_file(&child_path);
            }
            return Err("CANCELLED: parent cancelled during subagent startup".to_string());
        }
        self.settled_children.insert(
            child_id.clone(),
            SettledChildMeta {
                info,
                ancestors: child_entry.ancestors.clone(),
                path: full_path.clone(),
            },
        );
        self.live_agents
            .insert(child_id.clone(), Arc::clone(&child_entry));
        spec.state
            .sessions
            .insert(child_id.clone(), Arc::clone(&child_arc));
        spec.state
            .active_runs
            .insert(child_id.clone(), child_handle.clone());
        drop(name_guard);

        let parent_name = agent_address(Some(parent_entry.path.as_str()), &spec.parent_session_id);
        let initial_text =
            with_result_delivery_guidance(&format_agent_message_text(&parent_name, prompt_text));
        let initial_msg = AgentMessage::User {
            content: vec![UserContentPart::Text { text: initial_text }],
            timestamp: created_at,
        };
        let initial_source = MessageSource::AgentMessage {
            sender_session_id: spec.parent_session_id.clone(),
            sender_name: parent_name.clone(),
        };

        self.emit_tree_update(&root_id).await;

        let child_opts = AgentRunOptions {
            workspace_read_only: false,
            tools_override: spec.parent_run_options.tools_override.clone(),
            custom_system_prompt: None,
            append_system_prompt: None,
            api_key_override: spec.parent_run_options.api_key_override.clone(),
            api_key_override_provider: spec.parent_run_options.api_key_override_provider.clone(),
            non_interactive: true,
            agent_dir_override: spec.parent_run_options.agent_dir_override.clone(),
            mcp_manager: spec.parent_run_options.mcp_manager.clone(),
            permission_mode_override: Some(effective_perm),
            include_goal_tools: false,
            include_timeline_tools: false,
            auto_title: false,
            subagent_meta: Some(SubagentRunMeta {
                root_session_id: root_id.clone(),
                parent_session_id: spec.parent_session_id.clone(),
                parent_name,
                self_name: full_path.clone(),
                delegation_depth: child_depth,
            }),
            initial_message_source: Some(initial_source),
        };

        let runtime = Arc::clone(self);
        let state_run = Arc::clone(&spec.state);
        tokio::spawn(async move {
            runtime
                .run_child_epoch(state_run, child_entry, initial_msg, child_opts, slot_guard)
                .await;
        });

        Ok((child_id, full_path))
    }

    #[allow(clippy::too_many_arguments)]
    fn resolve_child_route(
        &self,
        paths: &PiPaths,
        settings: &PiSettings,
        sub_cfg: &crate::config::settings::SubagentSettings,
        parent_provider: &str,
        parent_model: &str,
        parent_thinking: ThinkingLevel,
        req_provider: Option<&str>,
        req_model: Option<&str>,
        req_effort: Option<&str>,
    ) -> Result<(String, String, ThinkingLevel), String> {
        let p_opt = req_provider.map(str::trim).filter(|s| !s.is_empty());
        let m_opt = req_model.map(str::trim).filter(|s| !s.is_empty());
        let e_opt = req_effort.map(str::trim).filter(|s| !s.is_empty());

        if p_opt.is_some() != m_opt.is_some() {
            return Err(
                "ToolArgsError: `provider` and `model` must be supplied together".to_string(),
            );
        }

        let has_model_override = p_opt.is_some();
        if has_model_override && !sub_cfg.allows_model_selection() {
            return Err(
                "MODEL_SELECTION_DISABLED: model selection is disabled for this delegation tool"
                    .to_string(),
            );
        }
        if e_opt.is_some() && !sub_cfg.allows_model_selection() {
            return Err(
                "MODEL_SELECTION_DISABLED: reasoning effort selection is disabled when model selection is off"
                    .to_string(),
            );
        }

        let configured_model = sub_cfg.configured_model();
        let needs_route_validation = has_model_override || configured_model.is_some();

        let (chosen_provider, chosen_model) = match (p_opt, m_opt) {
            (Some(p), Some(m)) => (p.to_string(), m.to_string()),
            _ => match configured_model {
                Some((p, m)) => (p.to_string(), m.to_string()),
                None => (parent_provider.to_string(), parent_model.to_string()),
            },
        };

        let models_cfg = load_models_config(&paths.models_path()).map_err(|e| e.to_string())?;
        let resolved = build_resolved_providers(&models_cfg);
        if needs_route_validation {
            if !is_model_enabled(
                settings.enabled_models.as_deref(),
                &chosen_provider,
                &chosen_model,
            ) {
                return Err(format!(
                    "MODEL_ROUTE_NOT_ALLOWED: child LLM route \"{chosen_provider}/{chosen_model}\" is not allowed by enabledModels; call `list_subagent_models` to inspect authorized routes"
                ));
            }
            if find_resolved_model(&resolved, &chosen_provider, &chosen_model).is_none() {
                return Err(format!(
                    "LLM_PROVIDER_NOT_FOUND: model \"{chosen_provider}/{chosen_model}\" is not configured; call `list_subagent_models` to inspect available routes"
                ));
            }
        }

        let chosen_thinking = if let Some(effort_str) = e_opt {
            crate::cli::parse_thinking_level(effort_str).map_err(|_| {
                format!(
                    "INVALID_REASONING_EFFORT: unknown reasoning_effort {effort_str:?}; expected one of off, minimal, low, medium, high, xhigh, max"
                )
            })?
        } else if let Some(default_effort) = sub_cfg.default_thinking_level {
            default_effort
        } else if chosen_provider != parent_provider || chosen_model != parent_model {
            let route_key = format!("{chosen_provider}/{chosen_model}");
            settings
                .model_thinking_levels
                .get(&route_key)
                .copied()
                .or(settings.default_thinking_level)
                .unwrap_or(ThinkingLevel::Medium)
        } else {
            parent_thinking
        };

        Ok((chosen_provider, chosen_model, chosen_thinking))
    }

    fn run_child_epoch(
        self: Arc<Self>,
        state: Arc<AppRuntimeState>,
        child_entry: Arc<LiveAgentEntry>,
        initial_msg: AgentMessage,
        opts: AgentRunOptions,
        slot_guard: SlotReservation,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'static>> {
        Box::pin(async move {
            let child_id = child_entry.session_id.clone();
            let root_id = child_entry.root_id.clone();
            let start_entry_len = {
                let mgr = child_entry.session_arc.lock().await;
                mgr.entries.len()
            };

            let tracks_active_run = state
                .active_runs
                .get(&child_id)
                .is_some_and(|h| h.run_id == child_entry.handle.run_id);
            let mut next_msg = initial_msg;
            let mut epoch_opts = opts;
            let ((run_status, run_error), settle_guard) = loop {
                let (tx, mut rx) = mpsc::unbounded_channel::<AgentStreamEvent>();
                let forward_task = tokio::spawn(async move {
                    let mut last_status = "completed".to_string();
                    let mut last_err: Option<String> = None;
                    while let Some(ev) = rx.recv().await {
                        if let AgentStreamEvent::RunFinished { status, error, .. } = ev {
                            last_status = status;
                            last_err = error;
                            break;
                        }
                    }
                    (last_status, last_err)
                });

                let panicked = futures::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(
                    start_agent_run_with_sink(
                        Arc::clone(&state),
                        Arc::clone(&child_entry.session_arc),
                        child_id.clone(),
                        child_entry.handle.run_id.clone(),
                        next_msg,
                        child_entry.handle.clone(),
                        epoch_opts.clone(),
                        EventSink::Channel(tx),
                    ),
                ))
                .await
                .is_err();
                child_entry.handle.clear_sink();

                let mut outcome = forward_task.await.unwrap_or_else(|_| {
                    (
                        "error".to_string(),
                        Some("Subagent task panicked".to_string()),
                    )
                });
                if panicked {
                    // Without this the live entry leaks and the parent waits forever.
                    tracing::error!("Subagent {child_id} run panicked");
                    outcome = (
                        "error".to_string(),
                        Some("Subagent run panicked".to_string()),
                    );
                    state
                        .active_runs
                        .remove_if(&child_id, |_, h| h.run_id == child_entry.handle.run_id);
                }

                // Leave the live map under the same per-child lock `send_message` takes:
                // a message either lands before this check (and is answered by another
                // epoch) or finds the child inactive and cold-resumes it. Never a dead inbox.
                let child_guard = self.child_lock(&child_id).lock_owned().await;
                let mut leftover = child_entry.handle.drain_subagent_inbox();
                let stopping = child_entry.handle.cancel.is_cancelled()
                    || self.closing_roots.contains_key(&root_id);
                if leftover.is_empty() || stopping {
                    crate::agent::runner::persist_subagent_inbox_items(
                        &child_entry.session_arc,
                        leftover,
                    )
                    .await;
                    // Remove from live map and release capacity slot BEFORE notifying parent
                    // (DSH invariant), but stay visible to `has_active_children` until the
                    // settlement notice is delivered.
                    self.settling
                        .insert(child_id.clone(), Arc::clone(&child_entry));
                    self.live_agents.remove(&child_id);
                    break (outcome, child_guard);
                }
                let first = leftover.remove(0);
                for rest in leftover {
                    child_entry.handle.push_subagent_input(rest);
                }
                next_msg = first.message;
                epoch_opts.initial_message_source = Some(first.source);
                if tracks_active_run {
                    state
                        .active_runs
                        .insert(child_id.clone(), child_entry.handle.clone());
                }
            };
            // A settled agent's descendants have nobody left to report to.
            self.cancel_subtree(&child_id);

            // Capture final assistant output produced in this epoch and check if any unread message remains.
            let finished_at = Utc::now().timestamp_millis();
            let epoch_started_at = self
                .settled_children
                .get(&child_id)
                .map(|m| m.info.started_at)
                .unwrap_or(child_entry.created_at);
            let (closing_text, stop_reason_str) = {
                let mut mgr = child_entry.session_arc.lock().await;
                let text = extract_epoch_closing_text(&mgr, start_entry_len);
                let sr = match run_status.as_str() {
                    "aborted" => "aborted",
                    "error" => "error",
                    _ => "completed",
                }
                .to_string();
                // Durable status/duration for history after a restart; failure only loses display data.
                if let Err(e) = mgr.append_payload(SessionPayload::SubagentSettled {
                    status: sr.clone(),
                    started_at: epoch_started_at,
                    finished_at,
                }) {
                    tracing::warn!(child = %child_id, "failed to persist subagent settlement: {e}");
                }
                (text, sr)
            };

            let omit_closing = child_entry.omit_closing_text.load(Ordering::Acquire);

            let settled_status = match stop_reason_str.as_str() {
                "aborted" => "aborted",
                "error" => "error",
                _ => "completed",
            }
            .to_string();
            if let Some(mut meta) = self.settled_children.get_mut(&child_id) {
                meta.info.status = settled_status.clone();
                meta.info.stop_reason = Some(stop_reason_str.clone());
                meta.info.finished_at = Some(finished_at);
            }
            drop(slot_guard);
            // Status is final; a concurrent cold resume may now mark the child running.
            drop(settle_guard);

            let parent_id = child_entry.ancestors.last().cloned();
            if let Some(pid) = parent_id {
                if !self.closing_roots.contains_key(&root_id) {
                    if let Some(parent_live) =
                        self.live_agents.get(&pid).map(|e| Arc::clone(e.value()))
                    {
                        let (notice_text, notice_source) = create_settlement_notice(
                            &child_id,
                            &child_entry.path,
                            &stop_reason_str,
                            closing_text.as_deref(),
                            run_error.as_deref(),
                            true,
                            omit_closing,
                        );
                        let notice_msg = AgentMessage::User {
                            content: vec![UserContentPart::Text { text: notice_text }],
                            timestamp: Utc::now().timestamp_millis(),
                        };
                        let notice = PendingSubagentInput {
                            message: notice_msg,
                            source: notice_source,
                        };
                        if parent_live.handle.run_id != child_entry.parent_run_id
                            || parent_live.handle.closed.load(Ordering::Acquire)
                        {
                            // 原发起运行已结束：若同一会话上有新运行正在执行，等新运行结束
                            // 再落盘，避免把旧子代理通知插进新运行的 tool_call/tool_result 之间。
                            let target_arc = Arc::clone(&parent_live.session_arc);
                            let active_handle = parent_live.handle.clone();
                            if active_handle.closed.load(Ordering::Acquire) {
                                crate::agent::runner::persist_subagent_inbox_items(
                                    &target_arc,
                                    vec![notice],
                                )
                                .await;
                            } else {
                                tokio::spawn(async move {
                                    while !active_handle.closed.load(Ordering::Acquire) {
                                        tokio::time::sleep(Duration::from_millis(200)).await;
                                    }
                                    crate::agent::runner::persist_subagent_inbox_items(
                                        &target_arc,
                                        vec![notice],
                                    )
                                    .await;
                                });
                            }
                        } else {
                            parent_live.handle.push_subagent_input(notice);
                        }
                    }
                }
            }

            // Settlement delivered (or intentionally dropped while closing): stop counting
            // this child as active, then wake the parent and root wait loops to re-check.
            self.settling
                .remove_if(&child_id, |_, e| Arc::ptr_eq(e, &child_entry));
            if let Some(parent_live) = child_entry
                .ancestors
                .last()
                .and_then(|pid| self.live_agents.get(pid))
            {
                parent_live.handle.bump_inbox_signal();
            }
            // Also wake the root wait loop in case root is waiting for remaining children to finish.
            if let Some(root_live) = self.live_agents.get(&root_id) {
                root_live.handle.bump_inbox_signal();
            }
            self.emit_tree_update(&root_id).await;
        })
    }

    pub fn resolve_name(&self, caller_id: &str, name_or_id: &str) -> Result<String, String> {
        let trimmed = name_or_id.trim();
        if trimmed.is_empty() {
            return Err("AGENT_NAME_NOT_FOUND: agent name must not be empty".to_string());
        }
        let caller = self
            .live_agents
            .get(caller_id)
            .ok_or_else(|| "UNAUTHORIZED: caller is not an active agent".to_string())?;
        let root_id = caller.root_id.clone();
        drop(caller);

        if trimmed == ROOT_AGENT_NAME {
            return Ok(root_id);
        }

        if let Some(found) = self.live_agents.iter().find(|item| {
            let v = item.value();
            v.root_id == root_id && (v.path == trimmed || v.session_id == trimmed)
        }) {
            return Ok(found.value().session_id.clone());
        }

        if let Some(found) = self.settled_children.iter().find(|item| {
            let v = item.value();
            v.info.root_session_id == root_id && (v.path == trimmed || v.info.child_id == trimmed)
        }) {
            return Ok(found.value().info.child_id.clone());
        }

        if trimmed.contains('/') {
            return Err(format!(
                "AGENT_NAME_NOT_FOUND: no subagent named {trimmed:?} exists in this tree"
            ));
        }

        // Single-token fallback: return as session ID candidate (mirrors DSH `resolveName`).
        Ok(trimmed.to_string())
    }

    /// Resolves caller identity, root session lock, and root live handle for shared Team task mutations.
    #[allow(clippy::type_complexity)]
    pub fn resolve_team_context(
        &self,
        caller_id: &str,
    ) -> Result<
        (
            String,
            TeamActor,
            Arc<tokio::sync::Mutex<SessionManager>>,
            Option<ActiveRunHandle>,
        ),
        String,
    > {
        let caller = self
            .live_agents
            .get(caller_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| "UNAUTHORIZED: caller is not an active agent".to_string())?;
        let root_id = caller.root_id.clone();
        let actor = TeamActor {
            session_id: caller_id.to_string(),
            name: agent_address(Some(caller.path.as_str()), caller_id),
            is_lead: caller.is_root,
        };
        let root_live = self
            .live_agents
            .get(&root_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| "TEAM_ROOT_UNAVAILABLE: team root session is not active".to_string())?;
        Ok((
            root_id,
            actor,
            Arc::clone(&root_live.session_arc),
            Some(root_live.handle.clone()),
        ))
    }

    /// Checks whether Team mode is effectively enabled on the caller's root session tree.
    pub async fn is_team_enabled_for_caller(
        &self,
        caller_id: &str,
        default_enabled: bool,
    ) -> Option<bool> {
        let root_id = self
            .live_agents
            .get(caller_id)
            .map(|e| e.value().root_id.clone())?;
        let root_arc = self
            .live_agents
            .get(&root_id)
            .map(|e| Arc::clone(&e.value().session_arc))?;
        let mgr = root_arc.lock().await;
        Some(mgr.rebuild_team_state(default_enabled).is_enabled())
    }

    /// Resolves a `reassign` target to `(session_id, display_name)` verified within `root_id`'s tree.
    pub async fn resolve_team_assignee(
        &self,
        root_id: &str,
        target_ref: &str,
    ) -> Result<(String, String), String> {
        let trimmed = target_ref.trim();
        if trimmed.is_empty() {
            return Err("TEAM_INVALID_ARGUMENT: assignee name must not be empty".to_string());
        }
        if trimmed == ROOT_AGENT_NAME || trimmed == root_id {
            return Ok((root_id.to_string(), ROOT_AGENT_NAME.to_string()));
        }

        let target_id = self.resolve_name(root_id, trimmed)?;
        if target_id == root_id {
            return Ok((root_id.to_string(), ROOT_AGENT_NAME.to_string()));
        }

        if let Some(found) = self
            .live_agents
            .get(&target_id)
            .filter(|e| e.value().root_id == root_id)
        {
            let name = agent_address(Some(found.value().path.as_str()), &target_id);
            return Ok((target_id, name));
        }

        if let Some(found) = self
            .settled_children
            .get(&target_id)
            .filter(|e| e.value().info.root_session_id == root_id)
        {
            let name = agent_address(Some(found.value().path.as_str()), &target_id);
            return Ok((target_id, name));
        }

        if let Some(root_live) = self.live_agents.get(root_id).map(|e| Arc::clone(e.value())) {
            let snap = self
                .build_tree_snapshot(root_id, root_live.agent_dir_override.as_deref())
                .await;
            if let Some(info) = snap
                .subagents
                .into_iter()
                .find(|s| s.name == trimmed || s.child_id == target_id)
            {
                return Ok((info.child_id, info.name));
            }
        }

        Err(format!(
            "TEAM_MEMBER_NOT_FOUND: agent {target_ref:?} is not a reachable member of this team"
        ))
    }

    /// Sends a message to another agent in the same tree (steers if running, cold-resumes if inactive).
    pub async fn send_message(
        self: &Arc<Self>,
        state: &Arc<AppRuntimeState>,
        sender_id: &str,
        target_ref: &str,
        message_body: &str,
    ) -> Result<String, String> {
        // ponytail: fixed cap, not configurable — this is a defensive upper bound on
        // inter-agent messages, not a user-facing limit worth exposing as a setting.
        const MAX_MESSAGE_BODY_BYTES: usize = 64 * 1024;
        let body = message_body.trim();
        if body.is_empty() {
            return Err("message must not be empty".to_string());
        }
        if body.len() > MAX_MESSAGE_BODY_BYTES {
            return Err(format!(
                "message exceeds maximum length of {MAX_MESSAGE_BODY_BYTES} bytes"
            ));
        }
        let sender = self
            .live_agents
            .get(sender_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| "UNAUTHORIZED: sender is not an active agent".to_string())?;

        let root_id = sender.root_id.clone();
        let _admission = self.begin_admission(&root_id);
        if self.closing_roots.contains_key(&root_id) {
            return Err(format!("DRAINING: subagent tree \"{root_id}\" is closing"));
        }
        let mut target_id = self.resolve_name(sender_id, target_ref)?;
        if !self.live_agents.contains_key(&target_id)
            && !self.settled_children.contains_key(&target_id)
        {
            if let Some(root_live) = self
                .live_agents
                .get(&root_id)
                .map(|e| Arc::clone(e.value()))
            {
                let _ = self
                    .build_tree_snapshot(&root_id, root_live.agent_dir_override.as_deref())
                    .await;
                target_id = self.resolve_name(sender_id, target_ref)?;
            }
        }
        if target_id == sender_id {
            return Err(
                "UNAUTHORIZED: send_message requires another agent in the subagent tree"
                    .to_string(),
            );
        }

        let sender_name = agent_address(Some(sender.path.as_str()), sender_id);
        let formatted = format_agent_message_text(&sender_name, body);
        let msg = AgentMessage::User {
            content: vec![UserContentPart::Text { text: formatted }],
            timestamp: Utc::now().timestamp_millis(),
        };
        let source = MessageSource::AgentMessage {
            sender_session_id: sender_id.to_string(),
            sender_name,
        };

        // 仅在消息成功投递或冷恢复启动后才更新 omit_closing_text，避免投递失败时吞掉收尾消息。
        let next_omit_closing =
            (!sender.is_root).then(|| sender.ancestors.last() == Some(&target_id));

        let msg_id = uuid::Uuid::new_v4().to_string()[..8].to_string();

        // Serialize target delivery / cold resume per child ID.
        let lock = self.child_lock(&target_id);
        let _guard = lock.lock().await;

        if let Some(target_live) = self
            .live_agents
            .get(&target_id)
            .map(|e| Arc::clone(e.value()))
        {
            if target_live.root_id != root_id {
                return Err("UNAUTHORIZED: target belongs to another subagent tree".to_string());
            }
            target_live
                .handle
                .push_subagent_input(PendingSubagentInput {
                    message: msg,
                    source,
                });
            if let Some(omit) = next_omit_closing {
                sender.omit_closing_text.store(omit, Ordering::Release);
            }
            return Ok(msg_id);
        }

        // Cold resume of an inactive subagent under the live root.
        let settled = self
            .settled_children
            .get(&target_id)
            .map(|e| e.value().clone())
            .filter(|m| m.info.root_session_id == root_id)
            .ok_or_else(|| {
                format!("AGENT_NAME_NOT_FOUND: target agent {target_ref:?} was not found or cannot be resumed")
            })?;

        let root_live = self
            .live_agents
            .get(&root_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| {
                "CONTINUATION_UNAVAILABLE: subagent tree root is not active".to_string()
            })?;

        let paths = PiPaths::resolve_with_dir(root_live.agent_dir_override.as_deref());
        let global_settings =
            load_settings(&paths.global_settings_path()).map_err(|e| e.to_string())?;
        let child_arc = if let Some(existing) = state.sessions.get(&target_id) {
            Arc::clone(existing.value())
        } else {
            let mgr = SessionManager::open(Path::new(&settled.info.session_path))
                .map_err(|e| format!("NOT_RESUMABLE: failed to open child session: {e}"))?;
            let arc = Arc::new(tokio::sync::Mutex::new(mgr));
            state.sessions.insert(target_id.clone(), Arc::clone(&arc));
            arc
        };

        let (project, descriptor_perm) = {
            let mgr = child_arc.lock().await;
            mgr.header
                .ensure_workspace_available()
                .map_err(|err| err.to_string())?;
            let project = PathBuf::from(&mgr.header.cwd);
            let perm = mgr
                .own_subagent_descriptor()
                .and_then(|d| d.permission_mode);
            (project, perm)
        };
        let proj_settings = crate::config::settings::load_project_settings(&paths, &project)
            .ok()
            .flatten();
        let settings = merge_settings(&global_settings, proj_settings.as_ref());
        if settings.subagent.as_ref().is_some_and(|s| !s.is_enabled()) {
            return Err("SUBAGENT_DISABLED: subagents are disabled in settings".to_string());
        }
        let root_plan_mode = {
            let mgr = root_live.session_arc.lock().await;
            mgr.build_context(&settings).plan_mode
        };
        // Resume under the tree's *current* scope: never wider than when the child was
        // created, nor than what the sender or root may do right now.
        let resume_scope = RunScope {
            permission_mode_override: Some(strictest_permission([
                descriptor_perm.as_deref(),
                settings.permission_mode.as_deref(),
                sender.scope.permission_mode_override.as_deref(),
                root_live.scope.permission_mode_override.as_deref(),
                root_plan_mode.then_some("readOnly"),
            ])),
            ..root_live.scope.clone()
        };
        let max_active = settings
            .subagent
            .as_ref()
            .map_or(8, |s| s.effective_max_active());
        let pool = self.root_pool(&root_id);
        let slot_guard = pool.reserve(max_active)?;

        let resume_parent_id = settled
            .ancestors
            .last()
            .cloned()
            .unwrap_or_else(|| root_id.clone());
        let parent_run_id = self
            .live_agents
            .get(&resume_parent_id)
            .map(|p| p.handle.run_id.clone())
            .unwrap_or_default();
        let new_handle = ActiveRunHandle::new(uuid::Uuid::new_v4().to_string());
        let resumed_entry = Arc::new(LiveAgentEntry {
            session_id: target_id.clone(),
            root_id: root_id.clone(),
            ancestors: settled.ancestors.clone(),
            path: settled.path.clone(),
            session_arc: Arc::clone(&child_arc),
            handle: new_handle.clone(),
            omit_closing_text: Arc::new(AtomicBool::new(false)),
            is_root: false,
            delegation_depth: settled.info.delegation_depth,
            label: settled.info.label.clone(),
            mode: settled.info.mode.clone(),
            provider: settled.info.provider.clone(),
            model_id: settled.info.model_id.clone(),
            created_at: settled.info.created_at,
            session_path: settled.info.session_path.clone(),
            agent_dir_override: root_live.agent_dir_override.clone(),
            scope: resume_scope.clone(),
            parent_run_id,
        });
        if self.closing_roots.contains_key(&root_id) {
            return Err(format!("DRAINING: subagent tree \"{root_id}\" is closing"));
        }
        if let Some(mut meta) = self.settled_children.get_mut(&target_id) {
            meta.info.status = "running".to_string();
            meta.info.stop_reason = None;
            meta.info.started_at = Utc::now().timestamp_millis();
            meta.info.finished_at = None;
        }
        self.live_agents
            .insert(target_id.clone(), Arc::clone(&resumed_entry));
        state.active_runs.insert(target_id.clone(), new_handle);
        if let Some(omit) = next_omit_closing {
            sender.omit_closing_text.store(omit, Ordering::Release);
        }

        let parent_id = resumed_entry
            .ancestors
            .last()
            .cloned()
            .unwrap_or_else(|| root_id.clone());
        let parent_name = if parent_id == root_id {
            ROOT_AGENT_NAME.to_string()
        } else {
            parent_agent_path(&resumed_entry.path).to_string()
        };

        let child_opts = AgentRunOptions {
            workspace_read_only: false,
            tools_override: resume_scope.tools_override,
            custom_system_prompt: None,
            append_system_prompt: None,
            api_key_override: resume_scope.api_key_override,
            api_key_override_provider: resume_scope.api_key_override_provider,
            non_interactive: true,
            agent_dir_override: root_live.agent_dir_override.clone(),
            mcp_manager: resume_scope.mcp_manager,
            permission_mode_override: resume_scope.permission_mode_override,
            include_goal_tools: false,
            include_timeline_tools: false,
            auto_title: false,
            subagent_meta: Some(SubagentRunMeta {
                root_session_id: root_id.clone(),
                parent_session_id: parent_id,
                parent_name,
                self_name: resumed_entry.path.clone(),
                delegation_depth: resumed_entry.delegation_depth,
            }),
            initial_message_source: Some(source),
        };

        self.emit_tree_update(&root_id).await;

        let runtime = Arc::clone(self);
        let state_run = Arc::clone(state);
        tokio::spawn(async move {
            runtime
                .run_child_epoch(state_run, resumed_entry, msg, child_opts, slot_guard)
                .await;
        });

        Ok(msg_id)
    }

    /// Requests interruption of a live descendant under strict creation-ancestry authorization.
    pub fn interrupt_agent(&self, caller_id: &str, target_ref: &str) -> Result<(), String> {
        let caller = self
            .live_agents
            .get(caller_id)
            .ok_or_else(|| "UNAUTHORIZED: caller is not an active agent".to_string())?;
        let root_id = caller.root_id.clone();
        drop(caller);

        let target_id = self.resolve_name(caller_id, target_ref)?;
        if target_id == caller_id {
            return Err("UNAUTHORIZED: agent cannot interrupt itself".to_string());
        }

        if let Some(target_live) = self.live_agents.get(&target_id) {
            if target_live.root_id != root_id
                || !target_live.ancestors.contains(&caller_id.to_string())
            {
                return Err(format!(
                    "UNAUTHORIZED: subagent {target_ref:?} is not a live descendant of caller"
                ));
            }
            target_live.handle.cancel.cancel();
            return Ok(());
        }

        // Verify ownership if already settled; settled descendants are an accepted no-op.
        if let Some(settled) = self.settled_children.get(&target_id) {
            if settled.info.root_session_id != root_id
                || !settled.ancestors.contains(&caller_id.to_string())
            {
                return Err(format!(
                    "UNAUTHORIZED: subagent {target_ref:?} is not a descendant of caller"
                ));
            }
            return Ok(());
        }
        // `resolve_name` passes unknown single-token names through as ID candidates; without
        // this the caller would believe a mistyped target was interrupted (cf. interrupt_from_ui).
        Err(format!(
            "AGENT_NAME_NOT_FOUND: no subagent {target_ref:?} exists in this tree"
        ))
    }

    /// UI/host interrupt authorized by the owning root session.
    pub fn interrupt_from_ui(
        &self,
        root_session_id: &str,
        target_id: &str,
    ) -> Result<bool, String> {
        if let Some(target_live) = self.live_agents.get(target_id) {
            if target_live.root_id != root_session_id {
                return Err("UNAUTHORIZED: target belongs to another root session".to_string());
            }
            target_live.handle.cancel.cancel();
            return Ok(true);
        }
        // Already finished: an accepted no-op, but still verify ownership so callers
        // cannot use this to probe for settled agents outside their own tree.
        if let Some(settled) = self.settled_children.get(target_id) {
            if settled.info.root_session_id != root_session_id {
                return Err("UNAUTHORIZED: target belongs to another root session".to_string());
            }
            return Ok(false);
        }
        Err(format!(
            "AGENT_NAME_NOT_FOUND: no subagent {target_id:?} exists in this tree"
        ))
    }

    pub async fn list_agents(&self, caller_id: &str) -> Result<SubagentListAgentsResult, String> {
        let caller = self
            .live_agents
            .get(caller_id)
            .ok_or_else(|| "UNAUTHORIZED: caller is not an active agent".to_string())?;
        let root_id = caller.root_id.clone();
        let agent_dir = caller.agent_dir_override.clone();
        drop(caller);

        let snapshot = self
            .build_tree_snapshot(&root_id, agent_dir.as_deref())
            .await;
        let root_status = if self.live_agents.contains_key(&root_id) {
            "running"
        } else {
            "inactive"
        };
        let mut agents = vec![SubagentListEntry {
            name: ROOT_AGENT_NAME.to_string(),
            status: root_status.to_string(),
            description: Some("root agent".to_string()),
        }];
        for child in snapshot.subagents {
            let status = if self.live_agents.contains_key(&child.child_id) {
                "running"
            } else {
                "inactive"
            };
            agents.push(SubagentListEntry {
                name: child.name,
                status: status.to_string(),
                description: Some(child.label),
            });
        }

        Ok(SubagentListAgentsResult {
            running: snapshot.running,
            limit: snapshot.limit,
            agents,
        })
    }

    pub async fn list_subagent_models(
        &self,
        caller_id: &str,
        req_provider: Option<&str>,
        req_model: Option<&str>,
    ) -> Result<String, String> {
        let p_opt = req_provider.map(str::trim).filter(|s| !s.is_empty());
        let m_opt = req_model.map(str::trim).filter(|s| !s.is_empty());
        if m_opt.is_some() && p_opt.is_none() {
            return Err("ToolArgsError: `model` requires `provider`".to_string());
        }

        let caller = self
            .live_agents
            .get(caller_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| "UNAUTHORIZED: caller is not an active agent".to_string())?;
        let agent_dir = caller.agent_dir_override.clone();
        let cwd = {
            let mgr = caller.session_arc.lock().await;
            PathBuf::from(&mgr.header.cwd)
        };
        drop(caller);

        let paths = PiPaths::resolve_with_dir(agent_dir.as_deref());
        let global_settings =
            load_settings(&paths.global_settings_path()).map_err(|e| e.to_string())?;
        let proj_settings = crate::config::settings::load_project_settings(&paths, &cwd)
            .ok()
            .flatten();
        let settings = merge_settings(&global_settings, proj_settings.as_ref());
        let models_cfg = load_models_config(&paths.models_path()).map_err(|e| e.to_string())?;
        let providers = build_resolved_providers(&models_cfg);
        let scope = settings.enabled_models.as_deref();

        let authorized_models = |pid: &str| -> Vec<ResolvedModel> {
            providers
                .iter()
                .find(|p| p.id == pid)
                .map(|p| {
                    p.models
                        .iter()
                        .filter(|m| is_model_enabled(scope, &m.provider, &m.id))
                        .cloned()
                        .collect()
                })
                .unwrap_or_default()
        };

        let Some(pid) = p_opt else {
            let lines: Vec<String> = providers
                .iter()
                .filter(|p| !authorized_models(&p.id).is_empty())
                .map(|p| format!("{} — {}", p.id, p.name))
                .collect();
            return Ok(if lines.is_empty() {
                "(no authorized LLM providers)".to_string()
            } else {
                lines.join("\n")
            });
        };

        if !providers.iter().any(|p| p.id == pid) {
            let avail = providers
                .iter()
                .filter(|p| !authorized_models(&p.id).is_empty())
                .map(|p| p.id.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            return Err(format!(
                "LLM_PROVIDER_NOT_FOUND: LLM provider \"{pid}\" is not registered; available providers: {}",
                if avail.is_empty() { "(none)" } else { &avail }
            ));
        }

        let allowed = authorized_models(pid);
        if allowed.is_empty() {
            return Err(format!(
                "MODEL_ROUTE_NOT_ALLOWED: LLM provider \"{pid}\" has no authorized models"
            ));
        }

        let Some(mid) = m_opt else {
            let lines: Vec<String> = allowed
                .iter()
                .map(|m| format!("{}/{} — {}", pid, m.id, m.name))
                .collect();
            return Ok(lines.join("\n"));
        };

        let Some(model) = allowed.iter().find(|m| m.id == mid) else {
            return Err(format!(
                "MODEL_ROUTE_NOT_ALLOWED: child LLM route \"{pid}/{mid}\" is not authorized"
            ));
        };

        let efforts = if !model.reasoning {
            "(reasoning disabled; use `off`)".to_string()
        } else if !model.reasoning_levels.is_empty() {
            model
                .reasoning_levels
                .iter()
                .map(|opt| format!("{} ({})", opt.level, opt.api_value))
                .collect::<Vec<_>>()
                .join("\n")
        } else {
            "off\nminimal\nlow\nmedium (default)\nhigh\nxhigh".to_string()
        };
        Ok(format!(
            "{}/{} — {}\nReasoning efforts:\n{}",
            pid, model.id, model.name, efforts
        ))
    }

    /// Waits until the caller has new input, the timeout elapses, or nothing can wake it.
    ///
    /// `may_be_woken` says whether anything is running that could notify the caller (live
    /// subagents or background jobs that report back). When it is `false` the call returns
    /// `NothingToWaitFor` at once instead of sleeping to the timeout. Pending input is ruled
    /// out first, so input that is already ready is never reported as "nothing to wait for".
    pub async fn wait_agent(
        &self,
        caller_id: &str,
        timeout_ms: u64,
        cancel: CancellationToken,
        may_be_woken: bool,
    ) -> Result<WaitAgentOutcome, String> {
        if !(10_000..=3_600_000).contains(&timeout_ms) {
            return Err(
                "WAIT_INVALID_TIMEOUT: timeout_ms must be an integer from 10000 through 3600000"
                    .to_string(),
            );
        }
        let caller = self
            .live_agents
            .get(caller_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| "WAIT_UNAVAILABLE: wait_agent requires a calling agent".to_string())?;

        if caller.handle.has_pending_subagent_or_steer() {
            return Ok(WaitAgentOutcome::InputReady);
        }

        if !may_be_woken {
            return Ok(WaitAgentOutcome::NothingToWaitFor);
        }

        let notified = caller.handle.inbox_notify.notified();
        tokio::pin!(notified);
        // 必须先向 Notify 注册等待者再二次检查条件，否则 notify_waiters() 可能丢失唤醒。
        notified.as_mut().enable();
        if caller.handle.has_pending_subagent_or_steer() {
            return Ok(WaitAgentOutcome::InputReady);
        }

        let sleep = tokio::time::sleep(Duration::from_millis(timeout_ms));
        tokio::pin!(sleep);

        tokio::select! {
            _ = cancel.cancelled() => Err("CANCELLED: wait_agent cancelled".to_string()),
            _ = &mut notified => Ok(WaitAgentOutcome::InputReady),
            _ = &mut sleep => Ok(WaitAgentOutcome::TimedOut),
        }
    }

    pub async fn build_tree_snapshot(
        &self,
        root_session_id: &str,
        agent_dir_override: Option<&Path>,
    ) -> SubagentTreeSnapshot {
        self.build_tree_snapshot_with_sessions(root_session_id, None, agent_dir_override)
            .await
    }

    async fn build_tree_snapshot_with_sessions(
        &self,
        root_session_id: &str,
        sessions: Option<&DashMap<String, Arc<tokio::sync::Mutex<SessionManager>>>>,
        agent_dir_override: Option<&Path>,
    ) -> SubagentTreeSnapshot {
        let effective_agent_dir = agent_dir_override.map(Path::to_path_buf).or_else(|| {
            self.live_agents
                .get(root_session_id)
                .and_then(|e| e.agent_dir_override.clone())
        });
        let paths = PiPaths::resolve_with_dir(effective_agent_dir.as_deref());
        let settings = load_settings(&paths.global_settings_path()).unwrap_or_default();
        let limit = settings
            .subagent
            .as_ref()
            .map_or(8, |s| s.effective_max_active());
        let running = self.active_count(root_session_id);

        // Clone settled entries first so no DashMap iterator guard outlives the loop.
        let cached_metas: Vec<SettledChildMeta> = self
            .settled_children
            .iter()
            .filter_map(|entry| {
                let meta = entry.value();
                if meta.info.root_session_id == root_session_id {
                    Some(meta.clone())
                } else {
                    None
                }
            })
            .collect();

        let mut list: Vec<SubagentInfo> = Vec::new();
        let mut seen = HashSet::new();
        for meta in cached_metas {
            if seen.insert(meta.info.child_id.clone()) {
                let mut info = meta.info;
                if self.live_agents.contains_key(&info.child_id) {
                    info.status = "running".to_string();
                    info.finished_at = None;
                }
                list.push(info);
            }
        }

        // Scan durable catalog if root session is loaded, cloning Arc before awaiting mutex lock.
        let root_arc = self
            .live_agents
            .get(root_session_id)
            .map(|e| Arc::clone(&e.session_arc))
            .or_else(|| {
                sessions.and_then(|m| m.get(root_session_id).map(|e| Arc::clone(e.value())))
            });
        if let Some(arc) = root_arc {
            let (cwd, records) = {
                let mgr = arc.lock().await;
                (
                    PathBuf::from(mgr.header.project_cwd()),
                    mgr.own_subagent_catalog(),
                )
            };
            // One directory scan for the whole tree instead of one read_dir per record.
            let index = index_child_session_files(&session_dir_for_cwd(&cwd));
            self.collect_durable_catalog(
                root_session_id,
                root_session_id,
                &[],
                "",
                1,
                &records,
                &index,
                &mut seen,
                &mut list,
            )
            .await;
        }

        list.sort_by_key(|a| a.created_at);

        SubagentTreeSnapshot {
            root_session_id: root_session_id.to_string(),
            running,
            limit,
            subagents: list,
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn collect_durable_catalog(
        &self,
        root_id: &str,
        parent_id: &str,
        parent_ancestors: &[String],
        parent_path: &str,
        depth: u32,
        records: &[crate::session::manager::SubagentCatalogRecord],
        file_index: &HashMap<String, PathBuf>,
        seen: &mut HashSet<String>,
        out: &mut Vec<SubagentInfo>,
    ) {
        for rec in records {
            let full_name = if parent_path.is_empty() {
                rec.name.clone()
            } else {
                format!("{parent_path}/{}", rec.name)
            };
            let child_file = file_index.get(&rec.child_id).cloned();
            let child_path_str = child_file
                .as_ref()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();

            // Full-file parse is blocking IO; keep it off the async worker.
            let child_mgr = match child_file {
                Some(path) => tokio::task::spawn_blocking(move || SessionManager::open(&path).ok())
                    .await
                    .ok()
                    .flatten(),
                None => None,
            };

            if seen.insert(rec.child_id.clone()) {
                let live = self.live_agents.contains_key(&rec.child_id);
                // Children settled before this field existed have no record: keep "completed", no duration.
                let settlement = child_mgr
                    .as_ref()
                    .and_then(|m| m.own_subagent_settlement())
                    .filter(|_| !live);
                let status = if live {
                    "running".to_string()
                } else {
                    settlement
                        .as_ref()
                        .map_or_else(|| "completed".to_string(), |s| s.status.clone())
                };
                let info = SubagentInfo {
                    child_id: rec.child_id.clone(),
                    parent_session_id: parent_id.to_string(),
                    root_session_id: root_id.to_string(),
                    name: full_name.clone(),
                    label: rec.label.clone(),
                    mode: rec.mode.clone(),
                    provider: rec.provider.clone(),
                    model_id: rec.model_id.clone(),
                    status,
                    stop_reason: settlement.as_ref().map(|s| s.status.clone()),
                    delegation_depth: depth,
                    created_at: rec.created_at,
                    started_at: settlement.as_ref().map_or(rec.created_at, |s| s.started_at),
                    finished_at: settlement.as_ref().map(|s| s.finished_at),
                    session_path: child_path_str.clone(),
                };
                // Full chain root → … → parent, so depth ≥ 3 keeps its middle ancestors.
                let mut ancestors = parent_ancestors.to_vec();
                ancestors.push(parent_id.to_string());
                self.settled_children.insert(
                    rec.child_id.clone(),
                    SettledChildMeta {
                        info: info.clone(),
                        ancestors,
                        path: full_name.clone(),
                    },
                );
                out.push(info);
            }

            if let Some(ref child_mgr) = child_mgr {
                let sub_recs = child_mgr.own_subagent_catalog();
                if !sub_recs.is_empty() {
                    let mut child_ancestors = parent_ancestors.to_vec();
                    child_ancestors.push(parent_id.to_string());
                    Box::pin(self.collect_durable_catalog(
                        root_id,
                        &rec.child_id,
                        &child_ancestors,
                        &full_name,
                        depth + 1,
                        &sub_recs,
                        file_index,
                        seen,
                        out,
                    ))
                    .await;
                }
            }
        }
    }

    pub async fn snapshot_for_session(
        &self,
        state: &AppRuntimeState,
        session_id: &str,
    ) -> AppResult<SubagentTreeSnapshot> {
        let root_id = self
            .live_agents
            .get(session_id)
            .map(|e| e.root_id.clone())
            .or_else(|| {
                self.settled_children
                    .get(session_id)
                    .map(|e| e.info.root_session_id.clone())
            })
            .unwrap_or_else(|| session_id.to_string());

        Ok(self
            .build_tree_snapshot_with_sessions(&root_id, Some(&state.sessions), None)
            .await)
    }

    pub fn resolve_child_session_path(&self, child_id: &str) -> Option<PathBuf> {
        if let Some(live) = self.live_agents.get(child_id) {
            if !live.session_path.is_empty() {
                return Some(PathBuf::from(&live.session_path));
            }
        }
        if let Some(settled) = self.settled_children.get(child_id) {
            if !settled.info.session_path.is_empty() {
                return Some(PathBuf::from(&settled.info.session_path));
            }
        }
        None
    }

    async fn emit_tree_update(&self, root_id: &str) {
        let Some(root_live) = self.live_agents.get(root_id).map(|e| Arc::clone(e.value())) else {
            return;
        };
        let snapshot = self
            .build_tree_snapshot(root_id, root_live.agent_dir_override.as_deref())
            .await;
        root_live
            .handle
            .emit_event(AgentStreamEvent::SubagentUpdated {
                root_session_id: snapshot.root_session_id,
                running: snapshot.running,
                limit: snapshot.limit,
                subagents: snapshot.subagents,
            });
    }
}

/// Maps `child_id → path` for every `{timestamp}_{child_id}.jsonl` under `sess_dir` in one scan.
fn index_child_session_files(sess_dir: &Path) -> HashMap<String, PathBuf> {
    let mut index = HashMap::new();
    let Ok(entries) = std::fs::read_dir(sess_dir) else {
        return index;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let Some(stem) = p.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        // A child has exactly one durable file; if duplicates ever appear the last listed wins.
        if let Some((_, child_id)) = stem.split_once('_') {
            if !child_id.is_empty() {
                index.insert(child_id.to_string(), p);
            }
        }
    }
    index
}

fn extract_epoch_closing_text(mgr: &SessionManager, start_idx: usize) -> Option<String> {
    if start_idx >= mgr.entries.len() {
        return None;
    }
    let slice = &mgr.entries[start_idx..];
    for line in slice.iter().rev() {
        if let SessionPayload::Message {
            message: AgentMessage::Assistant { content, .. },
        } = &line.payload
        {
            let text: String = content
                .iter()
                .filter_map(|part| match part {
                    AssistantContentPart::Text { text } if !text.trim().is_empty() => {
                        Some(text.as_str())
                    }
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n\n");
            if !text.trim().is_empty() {
                return Some(text);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_epoch_closing_text_returns_none_when_no_new_entries() {
        let mut mgr = SessionManager::create_in_memory(
            std::path::Path::new("."),
            "parent",
            "model",
            crate::config::settings::ThinkingLevel::Off,
            None,
        )
        .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::Assistant {
                content: vec![AssistantContentPart::Text {
                    text: "parent closing".into(),
                }],
                api: crate::config::models::ApiProtocol::OpenaiCompletions,
                provider: "p".into(),
                model: "m".into(),
                usage: None,
                stop_reason: None,
                error_message: None,
                timestamp: 1,
            },
        })
        .unwrap();
        assert_eq!(extract_epoch_closing_text(&mgr, mgr.entries.len()), None);
        assert_eq!(
            extract_epoch_closing_text(&mgr, 0).as_deref(),
            Some("parent closing")
        );
    }
}
