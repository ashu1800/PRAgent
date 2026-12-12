pub mod executor;
pub mod manager;
pub mod messages;
pub mod names;

/// Default `wait_agent` timeout when the model omits `timeout_ms`. Single source of truth for
/// the executor and for the tool description shown to the model.
pub const WAIT_AGENT_DEFAULT_TIMEOUT_MS: u64 = 60_000;

pub use manager::{
    RootSessionSpec, SubagentInfo, SubagentListAgentsResult, SubagentListEntry, SubagentMode,
    SubagentRuntime, SubagentStartSpec, SubagentTreeSnapshot, WaitAgentOutcome,
};
