use std::io::{IsTerminal, Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::agent::runner::{
    start_agent_run_with_sink, AgentRunOptions, AgentStreamEvent, EventSink, InitialUserMessage,
};
use crate::agent::state::{
    ActiveRunHandle, AppRuntimeState, CliStartupOptions, PlanReviewDecision, QueuedInput,
    ToolApprovalDecision,
};
use crate::commands::agent_cmd::prepare_user_prompt_parts;
use crate::config::auth::{AuthCredential, AuthStore};
use crate::config::models::{
    build_resolved_providers, load_models_config, resolve_compaction_model, resolve_session_model,
    ResolvedModel,
};
use crate::config::paths::PiPaths;
use crate::config::settings::{load_settings, merge_settings, PiSettings, ThinkingLevel};
use crate::error::{AppError, AppResult};
use crate::llm::registry::ProviderRegistry;
use crate::llm::{AgentMessage, ImageAttachment, ToolResultContentPart, UserContentPart};
use crate::resources::{load_resources_with_paths, resolve_resource_prompt};
use crate::session::compaction::{keep_recent_tokens, run_compaction};
use crate::session::export::export_session_to_html;
use crate::session::goal::{human_goal_action, DEFAULT_MAX_GOAL_ROUNDS};
use crate::session::manager::{SessionLoadedState, SessionManager, SessionRunLease};
use crate::session::path::list_sessions;
use crate::session::schema::SessionPayload;
use crate::tools::bash::BashTool;
use crate::tools::{AgentTool, ToolContext, ALL_BUILTIN_TOOL_NAMES};

const CLI_PROTOCOL_VERSION: u32 = 1;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VersionedRecord<T> {
    protocol_version: u32,
    #[serde(flatten)]
    record: T,
}

fn protocol_line<T: Serialize>(record: T) -> serde_json::Result<String> {
    serde_json::to_string(&VersionedRecord {
        protocol_version: CLI_PROTOCOL_VERSION,
        record,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliMode {
    Gui,
    Print,
    Json,
    Rpc,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpResourceCommand {
    List {
        id: String,
        templates: bool,
        cursor: Option<String>,
    },
    Read {
        id: String,
        uri: String,
    },
}

#[derive(Debug, Clone)]
pub enum ProjectMcpCommand {
    Status,
    Approve(String),
    Revoke,
}

#[derive(Debug, Clone)]
pub enum PiSessionCommand {
    Preflight(PathBuf),
    Import {
        source: PathBuf,
        cwd: PathBuf,
        output_dir: PathBuf,
    },
}

#[derive(Debug, Clone, Default)]
pub struct CliArgs {
    pub print: bool,
    pub mode: Option<String>,
    pub continue_session: bool,
    pub resume_flag: bool,
    pub resume_query: Option<String>,
    pub session: Option<String>,
    pub session_dir: Option<String>,
    pub fork: Option<String>,
    pub no_session: bool,
    pub workspace_rpc: bool,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub thinking: Option<ThinkingLevel>,
    pub api_key: Option<String>,
    pub tools: Option<Vec<String>>,
    pub no_tools: bool,
    pub system_prompt: Option<String>,
    pub append_system_prompt: Option<String>,
    pub export: Option<(String, Option<String>)>,
    pub cwd: Option<PathBuf>,
    pub plan_mode: bool,
    pub goal: Option<String>,
    pub help: bool,
    pub version: bool,
    pub verbose: bool,
    pub files: Vec<String>,
    pub messages: Vec<String>,
    pub auth_subcommand: Option<Vec<String>>,
    pub mcp_auth: Option<(String, String)>,
    pub mcp_resource: Option<McpResourceCommand>,
    pub mcp_project: Option<ProjectMcpCommand>,
    pub doctor_json: Option<bool>,
    pub pi_session: Option<PiSessionCommand>,
}

impl CliArgs {
    pub fn should_run_headless(&self, default_cli_binary: bool) -> bool {
        if self.help
            || self.version
            || self.print
            || self.export.is_some()
            || self.mode.is_some()
            || !self.files.is_empty()
            || !self.messages.is_empty()
            || self.auth_subcommand.is_some()
            || self.mcp_auth.is_some()
            || self.mcp_resource.is_some()
            || self.mcp_project.is_some()
            || self.doctor_json.is_some()
            || self.pi_session.is_some()
        {
            return true;
        }
        default_cli_binary
    }

    pub fn effective_mode(&self) -> CliMode {
        match self.mode.as_deref() {
            Some("json") => CliMode::Json,
            Some("rpc") => CliMode::Rpc,
            Some("text") => CliMode::Print,
            _ if self.print || !self.files.is_empty() || !self.messages.is_empty() => {
                CliMode::Print
            }
            _ => CliMode::Gui,
        }
    }

    pub fn uses_file_logging(&self) -> bool {
        self.pi_session.is_none() && !self.workspace_rpc
    }

    pub fn to_startup_options(&self) -> CliStartupOptions {
        CliStartupOptions {
            cwd: self.cwd.as_ref().map(|p| p.to_string_lossy().to_string()),
            continue_latest: self.continue_session,
            resume_query: self
                .resume_query
                .clone()
                .or_else(|| self.resume_flag.then(String::new)),
            session_path: self.session.clone(),
            fork_from: self.fork.clone(),
            provider: self.provider.clone(),
            model: self.model.clone(),
            thinking: self.thinking.map(|t| t.as_str().to_string()),
            tools: if self.no_tools {
                Some(Vec::new())
            } else {
                self.tools.clone()
            },
            plan_mode: self.plan_mode,
            goal: self.goal.clone(),
        }
    }
}

pub fn parse_thinking_level(raw: &str) -> Result<ThinkingLevel, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "off" | "none" => Ok(ThinkingLevel::Off),
        "minimal" | "min" => Ok(ThinkingLevel::Minimal),
        "low" => Ok(ThinkingLevel::Low),
        "medium" | "med" => Ok(ThinkingLevel::Medium),
        "high" => Ok(ThinkingLevel::High),
        "xhigh" => Ok(ThinkingLevel::Xhigh),
        "max" => Ok(ThinkingLevel::Max),
        other => Err(format!(
            "Invalid thinking level '{other}'. Expected: off, minimal, low, medium, high, xhigh, max."
        )),
    }
}

pub fn parse_cli_args(args: &[String]) -> Result<CliArgs, String> {
    let mut parsed = CliArgs::default();
    if args.first().is_some_and(|arg| arg == "workspace-rpc") {
        let [_, flag, cwd] = args else {
            return Err("Usage: pragent-cli workspace-rpc --cwd <dir>".into());
        };
        if flag != "--cwd" || cwd.trim().is_empty() || !Path::new(cwd).is_absolute() {
            return Err("workspace-rpc requires an absolute --cwd".into());
        }
        return Ok(CliArgs {
            workspace_rpc: true,
            mode: Some("rpc".into()),
            no_session: true,
            cwd: Some(cwd.into()),
            ..Default::default()
        });
    }
    if args.first().is_some_and(|arg| arg == "session")
        && args
            .get(1)
            .is_some_and(|arg| matches!(arg.as_str(), "preflight" | "import" | "--help" | "-h"))
    {
        let is_path = |value: &str| !value.trim().is_empty() && !value.starts_with('-');
        match args {
            [_, help] if matches!(help.as_str(), "--help" | "-h") => parsed.help = true,
            [_, action, source] if action == "preflight" && is_path(source) => {
                parsed.pi_session = Some(PiSessionCommand::Preflight(source.into()));
            }
            [_, action, source, cwd_flag, cwd, dir_flag, dir]
                if action == "import" && cwd_flag == "--cwd" && dir_flag == "--session-dir"
                    && [source, cwd, dir].iter().all(|path| is_path(path)) => {
                parsed.pi_session = Some(PiSessionCommand::Import {
                    source: source.into(),
                    cwd: cwd.into(),
                    output_dir: dir.into(),
                });
            }
            _ => return Err("Usage: pragent-cli session preflight <file> | session import <file> --cwd <dir> --session-dir <dir>".into()),
        }
        return Ok(parsed);
    }
    if args.first().map(|s| s.as_str()) == Some("auth") {
        parsed.auth_subcommand = Some(args[1..].to_vec());
        return Ok(parsed);
    }
    if args.first().is_some_and(|arg| arg == "mcp") {
        if args.get(1).is_some_and(|action| action == "project") {
            let usage =
                "Usage: pragent-cli mcp project <status|approve REVISION|revoke> [--cwd <dir>]";
            let (command, tail) = match &args[2..] {
                [action, tail @ ..] if action == "status" => (ProjectMcpCommand::Status, tail),
                [action, tail @ ..] if action == "revoke" => (ProjectMcpCommand::Revoke, tail),
                [action, revision, tail @ ..]
                    if action == "approve"
                        && revision.len() == 64
                        && revision.bytes().all(|byte| byte.is_ascii_hexdigit()) =>
                {
                    (ProjectMcpCommand::Approve(revision.clone()), tail)
                }
                _ => return Err(usage.into()),
            };
            match tail {
                [] => {}
                [flag, cwd] if flag == "--cwd" && !cwd.trim().is_empty() => {
                    parsed.cwd = Some(PathBuf::from(cwd))
                }
                _ => return Err(usage.into()),
            }
            parsed.mcp_project = Some(command);
            return Ok(parsed);
        }
        let valid_id = |id: &str| {
            !id.trim().is_empty()
                && id.len() <= 256
                && !id.chars().any(char::is_control)
                && !id.starts_with('-')
        };
        match args {
            [_, help] if matches!(help.as_str(), "-h" | "--help") => parsed.help = true,
            [_, action, id]
                if matches!(action.as_str(), "login" | "logout" | "status" | "set-client-secret" | "clear-client-secret")
                    && !id.trim().is_empty()
                    && !id.starts_with('-') =>
            {
                parsed.mcp_auth = Some((action.clone(), id.clone()));
            }
            [_, action, id, tail @ ..] if matches!(action.as_str(), "resources" | "templates") && valid_id(id) => {
                let cursor = match tail {
                    [] => None,
                    [flag, cursor] if flag == "--cursor" => Some(crate::mcp::resources::cursor_param(cursor)?.to_owned()),
                    _ => return Err("Usage: pragent-cli mcp <resources|templates> <server-id> [--cursor <cursor>]".into()),
                };
                parsed.mcp_resource = Some(McpResourceCommand::List { id: id.clone(), templates: action == "templates", cursor });
            }
            [_, action, id, uri] if action == "read" && valid_id(id) => {
                parsed.mcp_resource = Some(McpResourceCommand::Read { id: id.clone(), uri: crate::mcp::resources::read_uri(uri)?.to_owned() });
            }
            _ => return Err("Usage: pragent-cli mcp <login|logout|status|set-client-secret|clear-client-secret|resources|templates|read> <server-id> [...]".into()),
        }
        return Ok(parsed);
    }
    if args.first().is_some_and(|arg| arg == "schedule") {
        let removed = matches!(
            args.get(1).map(String::as_str),
            None | Some(
                "add"
                    | "list"
                    | "history"
                    | "run"
                    | "pause"
                    | "resume"
                    | "promote"
                    | "enforce"
                    | "observe"
                    | "remove"
                    | "--help"
                    | "-h"
            )
        );
        if removed {
            return Err(
                "The schedule subcommand was removed. Use the desktop app for manual sessions."
                    .into(),
            );
        }
    }
    if args.first().is_some_and(|arg| arg == "trust")
        && matches!(
            args.get(1).map(String::as_str),
            None | Some("status" | "allow" | "revoke" | "--help" | "-h")
        )
    {
        return Err(
            "The trust subcommand was removed; project resources are now trusted by default."
                .into(),
        );
    }
    if args.first().is_some_and(|arg| arg == "doctor") {
        let mut index = 1;
        parsed.doctor_json = Some(false);
        while let Some(arg) = args.get(index) {
            match arg.as_str() {
                "--json" => parsed.doctor_json = Some(true),
                "--cwd" => {
                    index += 1;
                    parsed.cwd = Some(PathBuf::from(
                        args.get(index).ok_or("Missing value for --cwd")?,
                    ));
                }
                "--help" | "-h" => parsed.help = true,
                unknown => return Err(format!("Unknown doctor option: {unknown}")),
            }
            index += 1;
        }
        return Ok(parsed);
    }
    let mut i = 0usize;
    let mut after_double_dash = false;

    while i < args.len() {
        let arg = &args[i];
        if !after_double_dash && arg == "--" {
            after_double_dash = true;
            i += 1;
            continue;
        }

        if after_double_dash || !arg.starts_with('-') || arg == "-" {
            if let Some(file_arg) = arg.strip_prefix('@') {
                if !file_arg.is_empty() {
                    parsed.files.push(file_arg.to_string());
                }
            } else {
                parsed.messages.push(arg.clone());
            }
            i += 1;
            continue;
        }

        match arg.as_str() {
            "-h" | "--help" => parsed.help = true,
            "-v" | "--version" => parsed.version = true,
            "-p" | "--print" => parsed.print = true,
            "-c" | "--continue" => parsed.continue_session = true,
            "--no-session" => parsed.no_session = true,
            "--no-tools" => parsed.no_tools = true,
            "--verbose" => parsed.verbose = true,
            "--plan" => parsed.plan_mode = true,
            "-r" | "--resume" => {
                parsed.resume_flag = true;
                if i + 1 < args.len()
                    && !args[i + 1].starts_with('-')
                    && !args[i + 1].starts_with('@')
                {
                    parsed.resume_query = Some(args[i + 1].clone());
                    i += 1;
                }
            }
            "--mode" => {
                i += 1;
                let val = args
                    .get(i)
                    .ok_or_else(|| "Missing value for --mode (text|json|rpc)".to_string())?;
                if !matches!(val.as_str(), "text" | "json" | "rpc") {
                    return Err(format!(
                        "Unsupported --mode '{val}'. Expected: text, json, rpc."
                    ));
                }
                parsed.mode = Some(val.clone());
            }
            "--provider" => {
                i += 1;
                let val = args
                    .get(i)
                    .ok_or_else(|| "Missing value for --provider".to_string())?;
                parsed.provider = Some(val.clone());
            }
            "--model" => {
                i += 1;
                let val = args
                    .get(i)
                    .ok_or_else(|| "Missing value for --model".to_string())?;
                parsed.model = Some(val.clone());
            }
            "--thinking" => {
                i += 1;
                let val = args
                    .get(i)
                    .ok_or_else(|| "Missing value for --thinking".to_string())?;
                parsed.thinking = Some(parse_thinking_level(val)?);
            }
            "--api-key" => {
                i += 1;
                let val = args
                    .get(i)
                    .ok_or_else(|| "Missing value for --api-key".to_string())?;
                parsed.api_key = Some(val.clone());
            }
            "--tools" => {
                i += 1;
                let val = args
                    .get(i)
                    .ok_or_else(|| "Missing value for --tools".to_string())?;
                let list: Vec<String> = val
                    .split(',')
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty())
                    .collect();
                for name in &list {
                    if name != crate::context::SEARCH_TOOL
                        && !crate::tools::OPTIONAL_CODE_TOOLS.contains(&name.as_str())
                        && !ALL_BUILTIN_TOOL_NAMES.contains(&name.as_str())
                    {
                        return Err(format!(
                            "Unknown tool '{name}' in --tools. Available: {}, context_search, {}",
                            ALL_BUILTIN_TOOL_NAMES.join(", "),
                            crate::tools::OPTIONAL_CODE_TOOLS.join(", ")
                        ));
                    }
                }
                parsed.tools = Some(list);
            }
            "--no-p" => parsed.print = false,
            "--session" => {
                i += 1;
                let val = args
                    .get(i)
                    .ok_or_else(|| "Missing value for --session".to_string())?;
                parsed.session = Some(val.clone());
            }
            "--session-dir" => {
                i += 1;
                let val = args
                    .get(i)
                    .ok_or_else(|| "Missing value for --session-dir".to_string())?;
                parsed.session_dir = Some(val.clone());
            }
            "--fork" => {
                i += 1;
                let val = args
                    .get(i)
                    .ok_or_else(|| "Missing value for --fork".to_string())?;
                parsed.fork = Some(val.clone());
            }
            "--system-prompt" => {
                i += 1;
                let val = args
                    .get(i)
                    .ok_or_else(|| "Missing value for --system-prompt".to_string())?;
                parsed.system_prompt = Some(val.clone());
            }
            "--append-system-prompt" => {
                i += 1;
                let val = args
                    .get(i)
                    .ok_or_else(|| "Missing value for --append-system-prompt".to_string())?;
                parsed.append_system_prompt = Some(val.clone());
            }
            "--cwd" => {
                i += 1;
                let val = args
                    .get(i)
                    .ok_or_else(|| "Missing value for --cwd".to_string())?;
                parsed.cwd = Some(PathBuf::from(val));
            }
            "--goal" => {
                i += 1;
                let val = args
                    .get(i)
                    .ok_or_else(|| "Missing value for --goal".to_string())?;
                parsed.goal = Some(val.clone());
            }
            "--export" => {
                i += 1;
                let input = args
                    .get(i)
                    .ok_or_else(|| "Missing session file path for --export".to_string())?
                    .clone();
                let output = if i + 1 < args.len() && !args[i + 1].starts_with('-') {
                    i += 1;
                    Some(args[i].clone())
                } else {
                    None
                };
                parsed.export = Some((input, output));
            }
            other => {
                return Err(format!(
                    "Unknown CLI option: {other}. Run with --help for usage."
                ));
            }
        }
        i += 1;
    }

    Ok(parsed)
}

pub fn print_help() {
    println!(
        r#"PRAgent v{ver} — Pi-compatible Coding Agent CLI

USAGE:
  pragent [options] [@files...] [prompt...]
  pragent-cli [options] [@files...] [prompt...]
  pragent-cli doctor [--json] [--cwd <dir>]
  pragent-cli workspace-rpc --cwd <absolute-dir>
  pragent-cli session preflight <file.jsonl>
  pragent-cli session import <file.jsonl> --cwd <dir> --session-dir <dir>
  pragent-cli mcp <login|logout|status> <server-id>
  pragent-cli mcp set-client-secret <server-id>  (reads the secret from redirected stdin)
  pragent-cli mcp clear-client-secret <server-id>
  pragent-cli mcp <resources|templates> <server-id> [--cursor <cursor>]
  pragent-cli mcp read <server-id> <uri>
  pragent-cli mcp project <status|approve REVISION|revoke> [--cwd <dir>]

MODES:
  (default GUI)              Launch desktop workbench if no CLI mode or prompt is passed
  -p, --print                Run single prompt non-interactively and print final response
  --mode <text|json|rpc>     Headless output/protocol mode:
                               text  Print plain text output (same as -p)
                               json  Emit versioned JSONL session and events on stdout
                               rpc   Bidirectional JSONL on stdin/stdout (get_protocol for version)

SESSION OPTIONS:
  -c, --continue             Continue most recent session for working directory
  -r, --resume [query]       Resume session matching ID/path/name query
  --session <path>           Load or target a specific .jsonl session file
  --session-dir <dir>        Store newly created sessions in custom directory
  --fork <path|id>           Fork from an existing session into a new session
  --no-session               Run ephemeral in-memory session without writing disk files
  --export <in.jsonl> [out]  Export session JSONL to self-contained HTML and exit

MODEL & EXECUTION OPTIONS:
  --provider <id>            Provider ID from models.json
  --model <pattern>          Model ID or provider/model (supports optional :thinking suffix)
  --thinking <level>         Thinking level: off, minimal, low, medium, high, xhigh, max
  --api-key <key>            Override API key for this run
  --tools <list>             Comma-separated built-in tools (e.g. read,bash,grep,context_search,code_structure,code_refactor,code_advisor,code_graph,code_debug,team_coordination)
  --no-tools                 Disable all filesystem and bash tools
  --system-prompt <str|file> Replace default base system prompt (string or file path)
  --append-system-prompt <s|f> Append instructions to system prompt (string or file path)
  --plan                     Start session in Plan Mode
  --goal <objective>         Start session with a persistent Goal Mode objective
  --cwd <dir>                Working directory (defaults to current directory)
  --verbose                  Emit extra diagnostics to stderr
  -v, --version              Print version
  -h, --help                 Show this help message

AUTH SUBCOMMANDS:
  pragent-cli auth status
  pragent-cli auth migrate
  pragent-cli auth logout <provider>
"#,
        ver = env!("CARGO_PKG_VERSION")
    );
}

fn load_prompt_arg_or_file(raw: Option<&str>) -> Option<String> {
    let val = raw?.trim();
    if val.is_empty() {
        return None;
    }
    let p = Path::new(val);
    if p.is_file() {
        if let Ok(text) = std::fs::read_to_string(p) {
            return Some(text);
        }
    }
    Some(val.to_string())
}

fn split_model_thinking_suffix(raw: &str) -> (&str, Option<ThinkingLevel>) {
    if let Some((left, right)) = raw.rsplit_once(':') {
        if let Ok(lvl) = parse_thinking_level(right) {
            return (left, Some(lvl));
        }
    }
    (raw, None)
}

fn resolve_cli_model(
    providers: &[crate::config::models::ResolvedProvider],
    provider_arg: Option<&str>,
    model_arg: Option<&str>,
    settings_provider: Option<&str>,
    settings_model: Option<&str>,
) -> Option<(String, String, Option<ThinkingLevel>)> {
    let mut parsed_thinking = None;
    let model_pattern = model_arg.map(|raw| {
        let (clean, th) = split_model_thinking_suffix(raw);
        parsed_thinking = th;
        clean
    });

    if let Some(pattern) = model_pattern {
        if let Some((provider, id)) = pattern.split_once('/') {
            if !id.trim().is_empty()
                && provider_arg.is_none_or(|selected| selected == provider)
                && providers.iter().any(|p| p.id == provider)
            {
                return Some((provider.to_string(), id.to_string(), parsed_thinking));
            }
        }
        for p in providers
            .iter()
            .filter(|p| provider_arg.is_none_or(|id| id == p.id))
        {
            if let Some(m) = p
                .models
                .iter()
                .find(|m| m.id == pattern || m.name == pattern)
            {
                return Some((m.provider.clone(), m.id.clone(), parsed_thinking));
            }
        }
        // 明确指定供应商时，允许发送该供应商目录外的模型 ID。
        let provider = provider_arg.filter(|id| providers.iter().any(|p| p.id == *id))?;
        if let Some((prefix, _)) = pattern.split_once('/') {
            if prefix == provider || providers.iter().any(|p| p.id == prefix) {
                return None;
            }
        }
        return (!pattern.trim().is_empty())
            .then(|| (provider.to_string(), pattern.to_string(), parsed_thinking));
    }

    if let Some(id) = provider_arg {
        let model = providers.iter().find(|p| p.id == id)?.models.first()?;
        return Some((model.provider.clone(), model.id.clone(), None));
    }

    if let (Some(sp), Some(sm)) = (settings_provider, settings_model) {
        if providers
            .iter()
            .any(|p| p.id == sp && p.models.iter().any(|m| m.id == sm))
        {
            return Some((sp.to_string(), sm.to_string(), parsed_thinking));
        }
    }

    providers.iter().find_map(|p| {
        p.models
            .first()
            .map(|m| (m.provider.clone(), m.id.clone(), parsed_thinking))
    })
}

fn find_resume_session_path(cwd: &Path, query: Option<&str>) -> AppResult<PathBuf> {
    if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
        let direct = PathBuf::from(q);
        if direct.is_file() {
            return Ok(direct);
        }
        let all = list_sessions(None, 200)?;
        let q_lower = q.to_ascii_lowercase();
        if let Some(found) = all.into_iter().find(|s| {
            s.session_id == q
                || s.session_id.starts_with(q)
                || s.name
                    .as_deref()
                    .is_some_and(|n| n.to_ascii_lowercase().contains(&q_lower))
                || s.preview_text.to_ascii_lowercase().contains(&q_lower)
        }) {
            return Ok(PathBuf::from(found.session_path));
        }
        return Err(AppError::NotFound(format!("No session matching '{q}'.")));
    }
    let cwd_list = list_sessions(Some(cwd), 1)?;
    if let Some(latest) = cwd_list.into_iter().next() {
        return Ok(PathBuf::from(latest.session_path));
    }
    let any_list = list_sessions(None, 1)?;
    if let Some(latest) = any_list.into_iter().next() {
        return Ok(PathBuf::from(latest.session_path));
    }
    Err(AppError::NotFound(
        "No existing sessions found to resume.".to_string(),
    ))
}

fn effective_cli_settings(paths: &PiPaths, cwd: &Path) -> PiSettings {
    let global = load_settings(&paths.global_settings_path()).unwrap_or_default();
    let project = crate::config::settings::load_project_settings(paths, cwd)
        .ok()
        .flatten();
    merge_settings(&global, project.as_ref())
}

fn cli_managed_session_dir(paths: &PiPaths, cwd: &str) -> PathBuf {
    paths
        .sessions_dir()
        .join(crate::session::path::encode_cwd(Path::new(cwd)))
}

fn open_or_create_cli_session(
    args: &CliArgs,
    cwd: &Path,
    agent_dir: Option<&Path>,
) -> AppResult<(SessionManager, AgentRunOptions, Option<SessionRunLease>)> {
    let paths = PiPaths::resolve_with_dir(agent_dir);
    let effective = effective_cli_settings(&paths, cwd);
    let models_cfg = load_models_config(&paths.models_path()).unwrap_or_default();
    let resolved_providers = build_resolved_providers(&models_cfg);

    let resolved_model_choice = resolve_cli_model(
        &resolved_providers,
        args.provider.as_deref(),
        args.model.as_deref(),
        effective.default_provider.as_deref(),
        effective.default_model.as_deref(),
    );

    if resolved_model_choice.is_none() && (args.provider.is_some() || args.model.is_some()) {
        return Err(AppError::InvalidArg(format!(
            "Could not resolve requested provider {:?}, model {:?}. Choose a configured provider or model.",
            args.provider, args.model
        )));
    }
    let (init_provider, init_model, suffix_thinking) =
        resolved_model_choice.unwrap_or_else(|| (String::new(), String::new(), None));
    let init_thinking = args
        .thinking
        .or(suffix_thinking)
        .or(effective.default_thinking_level)
        .unwrap_or(ThinkingLevel::Medium);

    let mut mgr = if let Some(ref sp) = args.session {
        let p = PathBuf::from(sp);
        if p.exists() {
            SessionManager::open(&p)?
        } else {
            SessionManager::create_with_options(
                cwd,
                p.parent(),
                !args.no_session,
                &init_provider,
                &init_model,
                init_thinking,
                None,
            )?
        }
    } else if let Some(ref fork_target) = args.fork {
        let src_path = find_resume_session_path(cwd, Some(fork_target))?;
        let mut src_mgr = SessionManager::open(&src_path)?;
        src_mgr.persist = !args.no_session;
        if let Some(ref leaf) = src_mgr.active_leaf_id {
            let configured = cli_managed_session_dir(&paths, src_mgr.header.project_cwd());
            let session_dir = args
                .session_dir
                .as_deref()
                .map(Path::new)
                .unwrap_or(&configured);
            src_mgr.fork_from_in(leaf, Some(session_dir))?
        } else {
            SessionManager::create_with_options(
                cwd,
                args.session_dir.as_deref().map(Path::new),
                !args.no_session,
                &init_provider,
                &init_model,
                init_thinking,
                Some(src_path.to_string_lossy().to_string()),
            )?
        }
    } else if args.continue_session || args.resume_flag {
        match find_resume_session_path(
            cwd,
            if args.continue_session {
                None
            } else {
                args.resume_query.as_deref()
            },
        ) {
            Ok(p) => SessionManager::open(&p)?,
            Err(_) if args.continue_session => SessionManager::create_with_options(
                cwd,
                args.session_dir.as_deref().map(Path::new),
                !args.no_session,
                &init_provider,
                &init_model,
                init_thinking,
                None,
            )?,
            Err(e) => return Err(e),
        }
    } else {
        SessionManager::create_with_options(
            cwd,
            args.session_dir.as_deref().map(Path::new),
            !args.no_session,
            &init_provider,
            &init_model,
            init_thinking,
            None,
        )?
    };

    // 会话模型、计划等启动选项也会改日志，不能写进另一个进程正在生成的回合。
    let lease = mgr.try_acquire_run_lease()?;
    mgr.refresh_from_disk()?;
    if (args.model.is_some() || args.provider.is_some())
        && !init_provider.is_empty()
        && !init_model.is_empty()
    {
        mgr.append_payload(SessionPayload::ModelChange {
            provider: init_provider,
            model_id: init_model,
            thinking_level: None,
        })?;
    }
    if let Some(th) = args.thinking.or(suffix_thinking) {
        mgr.append_payload(SessionPayload::ThinkingLevelChange { thinking_level: th })?;
    }
    if args.plan_mode {
        mgr.append_payload(SessionPayload::PlanModeChange { plan_mode: true })?;
    }
    if let Some(ref obj) = args.goal {
        if !obj.trim().is_empty() {
            let max_r = effective
                .default_max_goal_rounds
                .unwrap_or(DEFAULT_MAX_GOAL_ROUNDS);
            let cur = mgr.build_context(&effective).goal_state;
            let next_goal = human_goal_action(cur.as_ref(), "set", Some(obj), None, max_r)
                .map_err(AppError::InvalidArg)?;
            mgr.append_payload(SessionPayload::GoalUpdate { goal: next_goal })?;
        }
    }

    let tools_override = if args.no_tools {
        Some(Vec::new())
    } else {
        args.tools.clone()
    };

    let api_key_override_provider = args.api_key.as_ref().and_then(|_| {
        let built = mgr.build_context(&effective);
        resolve_session_model(
            &resolved_providers,
            &built.active_provider,
            &built.active_model_id,
        )
        .map(|model| model.provider)
    });
    let run_opts = AgentRunOptions {
        tools_override,
        custom_system_prompt: load_prompt_arg_or_file(args.system_prompt.as_deref()),
        append_system_prompt: load_prompt_arg_or_file(args.append_system_prompt.as_deref()),
        api_key_override: args.api_key.clone(),
        api_key_override_provider,
        non_interactive: !matches!(args.effective_mode(), CliMode::Rpc | CliMode::Gui),
        agent_dir_override: agent_dir.map(Path::to_path_buf),
        mcp_manager: Some(Arc::new(crate::mcp::McpManager::new(
            PiPaths::resolve_with_dir(agent_dir).mcp_path(),
        ))),
        ..Default::default()
    };

    Ok((mgr, run_opts, lease))
}

fn run_auth_subcommand(args: &[String]) -> AppResult<i32> {
    let sub = args.first().map(|s| s.as_str()).unwrap_or("status");
    let paths = PiPaths::resolve();
    match sub {
        "help" | "-h" | "--help" => {
            println!("Usage:\n  pragent-cli auth status\n  pragent-cli auth migrate\n  pragent-cli auth logout <provider>");
            Ok(0)
        }
        "status" => {
            let store = AuthStore::load(&paths.auth_path())?;
            if store.entries.is_empty() {
                println!("No stored credentials in {}", paths.auth_path().display());
            } else {
                let mut keys: Vec<_> = store.entries.keys().cloned().collect();
                keys.sort();
                for k in keys {
                    match &store.entries[&k] {
                        AuthCredential::ApiKey { .. } => println!("{k}: api_key"),
                        AuthCredential::LegacyOauth { .. } => {
                            println!("{k}: oauth (legacy entry, ignored)")
                        }
                    }
                }
            }
            Ok(0)
        }
        "migrate" => {
            if AuthStore::migrate_api_keys(&paths.auth_path())? {
                println!("Migrated stored API keys to system credential protection.");
            } else {
                println!("No plaintext API keys to migrate.");
            }
            Ok(0)
        }
        "logout" => {
            let provider = args
                .get(1)
                .map(String::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::InvalidArg("Usage: pragent-cli auth logout <provider>".to_string())
                })?;
            if AuthStore::set_api_key(&paths.auth_path(), provider.to_owned(), None)? {
                println!("Removed credentials for '{provider}'.");
            } else {
                println!("No stored credentials found for '{provider}'.");
            }
            Ok(0)
        }
        other => Err(AppError::InvalidArg(format!(
            "Unknown auth subcommand '{other}'. Expected: status, migrate, logout."
        ))),
    }
}

fn run_doctor(cwd: Option<&Path>, json_output: bool) -> AppResult<i32> {
    let effective_cwd = cwd
        .map(Path::to_path_buf)
        .or_else(|| std::env::current_dir().ok());
    let report = crate::commands::config_cmd::collect_doctor_report(
        effective_cwd.as_ref().and_then(|path| path.to_str()),
    );
    let output = redacted_doctor_json(&report);
    if json_output {
        println!("{}", serde_json::to_string_pretty(&output)?);
    } else {
        println!(
            "PRAgent {} · {} / {}",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
            std::env::consts::ARCH
        );
        for (name, value) in output.as_object().into_iter().flatten() {
            println!("{name}: {value}");
        }
    }
    Ok(0)
}

fn redacted_doctor_json(report: &crate::commands::config_cmd::DoctorReport) -> Value {
    json!({
        "schemaVersion": 1,
        "version": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "settingsOk": report.settings_ok,
        "modelsOk": report.models_ok,
        "authOk": report.auth_ok,
        "providerCount": report.provider_count,
        "modelCount": report.model_count,
        "gitAvailable": report.git_version.is_some(),
        "ripgrepAvailable": report.ripgrep_available,
        "cwdExists": report.cwd_exists,
        "issueCount": report.issues.len(),
    })
}

pub fn run_cli(args: CliArgs) -> AppResult<i32> {
    if args.help {
        print_help();
        return Ok(0);
    }
    if args.version {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return Ok(0);
    }
    if let Some(command) = &args.pi_session {
        use crate::session::pi_import;
        match command {
            PiSessionCommand::Preflight(source) => {
                println!("{}", serde_json::to_string(&pi_import::preflight(source)?)?);
            }
            PiSessionCommand::Import {
                source,
                cwd,
                output_dir,
            } => {
                println!(
                    "{}",
                    json!({"sessionPath": pi_import::import(source, cwd, output_dir)?})
                );
            }
        }
        return Ok(0);
    }
    if let Some(ref auth_args) = args.auth_subcommand {
        return run_auth_subcommand(auth_args);
    }
    if let Some(command) = &args.mcp_project {
        let cwd = args.cwd.clone().map_or_else(std::env::current_dir, Ok)?;
        let paths = PiPaths::resolve();
        use crate::mcp::project;
        let result = match command {
            ProjectMcpCommand::Status => project::status(&paths, &cwd)?,
            ProjectMcpCommand::Approve(revision) => {
                project::set_approval(&paths, &cwd, Some(revision), true)?
            }
            ProjectMcpCommand::Revoke => project::set_approval(&paths, &cwd, None, false)?,
        };
        println!("{}", serde_json::to_string(&result)?);
        return Ok(0);
    }
    if let Some(command) = &args.mcp_resource {
        return tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()?
            .block_on(async {
                let manager = crate::mcp::McpManager::new(PiPaths::resolve().mcp_path());
                let json = match command {
                    McpResourceCommand::List {
                        id,
                        templates,
                        cursor,
                    } => serde_json::to_string(
                        &manager
                            .list_resources(id, *templates, cursor.as_deref())
                            .await
                            .map_err(AppError::Tool)?,
                    )?,
                    McpResourceCommand::Read { id, uri } => serde_json::to_string(
                        &manager
                            .read_resource(id, uri)
                            .await
                            .map_err(AppError::Tool)?,
                    )?,
                };
                println!("{json}");
                Ok(0)
            });
    }
    if let Some((action, id)) = &args.mcp_auth {
        return tokio::runtime::Builder::new_multi_thread().enable_all().build()?.block_on(async {
            let manager = crate::mcp::McpManager::new(PiPaths::resolve().mcp_path());
            match action.as_str() {
                "login" => {
                    if !std::io::stderr().is_terminal() {
                        return Err(AppError::InvalidArg("MCP OAuth login requires an interactive terminal".into()));
                    }
                    manager.oauth_login(id, |url| {
                        eprintln!("Open this URL in your browser to authorize this MCP server:\n{url}");
                        Ok(())
                    }).await?;
                }
                "logout" => manager.oauth_logout(id).await?,
                "status" => {},
                "set-client-secret" | "clear-client-secret" => {
                    let server = manager.snapshot().await?.servers.into_iter().find(|server| &server.id == id)
                        .ok_or_else(|| AppError::NotFound(format!("MCP server '{id}'")))?;
                    let revision = server.oauth_client_revision.ok_or_else(|| AppError::Config("Configure a confidential MCP OAuth client first".into()))?;
                    let secret = if action == "set-client-secret" {
                        if std::io::stdin().is_terminal() {
                            return Err(AppError::InvalidArg("Supply the client secret through redirected stdin, not as a command argument or terminal input".into()));
                        }
                        let mut bytes = Vec::new();
                        std::io::stdin().lock().take(4099).read_to_end(&mut bytes)?;
                        if bytes.len() >= 4099 {
                            return Err(AppError::InvalidArg("Invalid MCP OAuth client secret".into()));
                        }
                        let mut value = String::from_utf8(bytes).map_err(|_| AppError::InvalidArg("Invalid MCP OAuth client secret".into()))?;
                        if value.ends_with('\n') {
                            value.pop();
                            if value.ends_with('\r') { value.pop(); }
                        }
                        Some(value)
                    } else { None };
                    manager.set_oauth_client_secret(id, &revision, secret).await?;
                }
                _ => return Err(AppError::InvalidArg("Unknown MCP OAuth action".into())),
            }
            let server = manager.snapshot().await?.servers.into_iter().find(|server| &server.id == id)
                .ok_or_else(|| AppError::NotFound(format!("MCP server '{id}'")))?;
            let mut output = json!({"id": server.id, "status": server.status, "oauthStatus": server.oauth_status});
            if let Some(configured) = server.oauth_client_secret_configured {
                output["oauthClientSecretConfigured"] = json!(configured);
            }
            println!("{output}");
            Ok(0)
        });
    }
    if let Some(json_output) = args.doctor_json {
        return run_doctor(args.cwd.as_deref(), json_output);
    }
    if let Some((ref in_path_str, ref out_opt)) = args.export {
        let in_path = PathBuf::from(in_path_str);
        let mgr = SessionManager::open(&in_path)?;
        let out_path = match out_opt {
            Some(o) => PathBuf::from(o),
            None => {
                let stem = in_path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("session");
                in_path.with_file_name(format!("{stem}.html"))
            }
        };
        export_session_to_html(&mgr, &out_path)?;
        println!("Exported session to {}", out_path.display());
        return Ok(0);
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| AppError::Session(format!("Failed to build Tokio runtime: {e}")))?;

    rt.block_on(async move {
        let mode = args.effective_mode();
        let cwd = match args.cwd.clone() {
            Some(c) => c,
            None => std::env::current_dir()?,
        };
        if !cwd.is_dir() {
            return Err(AppError::NotFound(format!(
                "Working directory not found: {}",
                cwd.display()
            )));
        }

        if mode == CliMode::Rpc {
            let cwd = if args.workspace_rpc {
                cwd.canonicalize()?
            } else {
                cwd
            };
            let (mgr, mut run_opts, lease) = open_or_create_cli_session(&args, &cwd, None)?;
            // RPC is idle between requests; only the individual run may hold the lease.
            drop(lease);
            if args.workspace_rpc {
                run_opts.workspace_read_only = true;
                run_opts.tools_override = Some(
                    crate::agent::runner::WORKSPACE_READ_TOOLS
                        .iter()
                        .map(|name| name.to_string())
                        .collect(),
                );
                run_opts.permission_mode_override = Some("readOnly".into());
                run_opts.mcp_manager = None;
                run_opts.non_interactive = true;
                run_opts.include_goal_tools = false;
                run_opts.include_timeline_tools = false;
            }
            let stdin = tokio::io::stdin();
            let stdout = tokio::io::stdout();
            run_rpc_io(stdin, stdout, mgr, run_opts, None).await?;
            return Ok(0);
        }

        let mut prompt_sections: Vec<String> = Vec::new();
        if !std::io::stdin().is_terminal() {
            const MAX_STDIN_PROMPT_BYTES: u64 = 16 * 1024 * 1024;
            let mut buf = String::new();
            let read_res = std::io::stdin()
                .take(MAX_STDIN_PROMPT_BYTES + 1)
                .read_to_string(&mut buf);
            if buf.len() as u64 > MAX_STDIN_PROMPT_BYTES {
                return Err(AppError::InvalidArg(format!(
                    "Piped stdin prompt exceeds the {MAX_STDIN_PROMPT_BYTES}-byte limit."
                )));
            }
            if read_res.is_ok() && !buf.trim().is_empty() {
                prompt_sections.push(buf.trim_end().to_string());
            }
        }
        if !args.files.is_empty() {
            let refs: Vec<String> = args
                .files
                .iter()
                .map(|f| {
                    if f.contains(char::is_whitespace) {
                        format!("@\"{f}\"")
                    } else {
                        format!("@{f}")
                    }
                })
                .collect();
            prompt_sections.push(refs.join(" "));
        }
        if prompt_sections.is_empty()
            && args
                .messages
                .iter()
                .all(|message| message.trim().is_empty())
        {
            return Err(AppError::InvalidArg(
                "No prompt provided. Pass a prompt message, @file, piped stdin, or --mode rpc."
                    .into(),
            ));
        }
        let (mgr, run_opts, lease) = open_or_create_cli_session(&args, &cwd, None)?;
        if !args.messages.is_empty() {
            let joined = args.messages.join(" ");
            let paths = PiPaths::resolve_with_dir(run_opts.agent_dir_override.as_deref());
            prompt_sections.push(resolve_resource_prompt(
                &paths,
                Path::new(&mgr.header.cwd),
                joined,
            )?);
        }

        let combined_prompt = prompt_sections.join("\n\n").trim().to_string();
        if combined_prompt.is_empty() {
            return Err(AppError::InvalidArg(
                "No prompt provided. Pass a prompt message, @file, piped stdin, or --mode rpc."
                    .to_string(),
            ));
        }

        let exit_code =
            run_oneshot_with_lease(mgr, run_opts, &combined_prompt, mode, lease).await?;
        Ok(exit_code)
    })
}

pub async fn run_oneshot_headless(
    mgr: SessionManager,
    run_opts: AgentRunOptions,
    prompt_text: &str,
    mode: CliMode,
) -> AppResult<i32> {
    run_oneshot_with_lease(mgr, run_opts, prompt_text, mode, None).await
}

async fn run_oneshot_with_lease(
    mgr: SessionManager,
    run_opts: AgentRunOptions,
    prompt_text: &str,
    mode: CliMode,
    lease: Option<SessionRunLease>,
) -> AppResult<i32> {
    mgr.header.ensure_workspace_available()?;
    let cwd = PathBuf::from(&mgr.header.cwd);
    let session_id = mgr.header.id.clone();
    let header_line = if mode == CliMode::Json {
        Some(protocol_line(&mgr.header)?)
    } else {
        None
    };
    let (prepared_text, prepared_imgs) = prepare_user_prompt_parts(&cwd, prompt_text, Vec::new());

    let mut parts = vec![UserContentPart::Text {
        text: prepared_text,
    }];
    for img in prepared_imgs {
        parts.push(UserContentPart::Image {
            data: img.data,
            mime_type: img.mime_type,
        });
    }
    let user_msg = AgentMessage::User {
        content: parts,
        timestamp: Utc::now().timestamp_millis(),
    };

    let state = Arc::new(AppRuntimeState::new());
    let plugin_manager = crate::plugins::attach_default_plugin_runtime(
        &state,
        run_opts.agent_dir_override.as_deref(),
    );
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state
        .sessions
        .insert(session_id.clone(), Arc::clone(&session_arc));

    let run_id = uuid::Uuid::new_v4().to_string();
    let handle = ActiveRunHandle::new(run_id.clone());
    handle.set_run_lease(lease);
    state.active_runs.insert(session_id.clone(), handle.clone());

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<AgentStreamEvent>();
    let state_run = Arc::clone(&state);
    let sess_run = Arc::clone(&session_arc);
    let sid_run = session_id.clone();

    if let Some(line) = header_line {
        println!("{line}");
        let _ = std::io::stdout().flush();
    }

    tokio::spawn(async move {
        start_agent_run_with_sink(
            state_run,
            sess_run,
            sid_run,
            run_id,
            user_msg,
            handle,
            run_opts,
            EventSink::Channel(ev_tx),
        )
        .await;
    });

    let mut exit_code = 1i32;
    let mut printed_any = false;
    while let Some(ev) = ev_rx.recv().await {
        match mode {
            CliMode::Json => {
                if let Ok(line) = protocol_line(&ev) {
                    println!("{line}");
                    let _ = std::io::stdout().flush();
                }
                if let AgentStreamEvent::RunFinished { ref status, .. } = ev {
                    exit_code = i32::from(status != "completed");
                    break;
                }
            }
            CliMode::Print | CliMode::Gui | CliMode::Rpc => match ev {
                AgentStreamEvent::TextDelta { delta, .. } => {
                    printed_any = true;
                    print!("{delta}");
                    let _ = std::io::stdout().flush();
                }
                AgentStreamEvent::RunFinished { status, error, .. } => {
                    if printed_any {
                        println!();
                    }
                    exit_code = i32::from(status != "completed");
                    if exit_code != 0 {
                        if let Some(err) = error {
                            eprintln!("Error: {err}");
                        }
                    }
                    break;
                }
                _ => {}
            },
        }
    }

    plugin_manager.shutdown().await;
    state.jobs.shutdown().await;
    Ok(exit_code)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RpcCommand {
    Prompt {
        #[serde(default)]
        id: Option<String>,
        message: String,
        #[serde(default)]
        images: Option<Vec<ImageAttachment>>,
        #[serde(rename = "streamingBehavior", default)]
        streaming_behavior: Option<String>,
    },
    Steer {
        #[serde(default)]
        id: Option<String>,
        message: String,
        #[serde(default)]
        images: Option<Vec<ImageAttachment>>,
    },
    FollowUp {
        #[serde(default)]
        id: Option<String>,
        message: String,
        #[serde(default)]
        images: Option<Vec<ImageAttachment>>,
    },
    SendRecovered {
        #[serde(default)]
        id: Option<String>,
        #[serde(rename = "itemId")]
        item_id: String,
    },
    RemoveRecovered {
        #[serde(default)]
        id: Option<String>,
        #[serde(rename = "itemId")]
        item_id: String,
        mode: String,
    },
    Abort {
        #[serde(default)]
        id: Option<String>,
    },
    GetProtocol {
        #[serde(default)]
        id: Option<String>,
    },
    GetState {
        #[serde(default)]
        id: Option<String>,
    },
    WorkspaceInfo {
        #[serde(default)]
        id: Option<String>,
    },
    WorkspaceTree {
        #[serde(default)]
        id: Option<String>,
        path: Option<String>,
    },
    WorkspacePreview {
        #[serde(default)]
        id: Option<String>,
        path: String,
    },
    WorkspaceGitStatus {
        #[serde(default)]
        id: Option<String>,
    },
    GetMessages {
        #[serde(default)]
        id: Option<String>,
    },
    SetModel {
        #[serde(default)]
        id: Option<String>,
        provider: String,
        #[serde(rename = "modelId", alias = "model_id")]
        model_id: String,
    },
    CycleModel {
        #[serde(default)]
        id: Option<String>,
    },
    SetThinkingLevel {
        #[serde(default)]
        id: Option<String>,
        level: ThinkingLevel,
    },
    CycleThinkingLevel {
        #[serde(default)]
        id: Option<String>,
    },
    SetPlanMode {
        #[serde(default)]
        id: Option<String>,
        enabled: bool,
    },
    ResolvePlanReview {
        #[serde(default)]
        id: Option<String>,
        #[serde(rename = "reviewId", alias = "review_id")]
        review_id: String,
        approved: bool,
        #[serde(default)]
        feedback: Option<String>,
    },
    ResolveToolApproval {
        #[serde(default)]
        id: Option<String>,
        #[serde(rename = "approvalId", alias = "approval_id")]
        approval_id: String,
        approved: bool,
        #[serde(rename = "allowForSession", alias = "allow_for_session", default)]
        allow_for_session: bool,
        #[serde(default)]
        feedback: Option<String>,
    },
    GoalAction {
        #[serde(default)]
        id: Option<String>,
        action: String,
        #[serde(default)]
        objective: Option<String>,
        #[serde(rename = "maxGoalRounds", default)]
        max_goal_rounds: Option<u32>,
    },
    Compact {
        #[serde(default)]
        id: Option<String>,
        #[serde(rename = "customInstructions", alias = "custom_instructions", default)]
        custom_instructions: Option<String>,
    },
    NewSession {
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        cwd: Option<String>,
    },
    SwitchSession {
        #[serde(default)]
        id: Option<String>,
        #[serde(rename = "sessionPath", alias = "session_path")]
        session_path: String,
    },
    Fork {
        #[serde(default)]
        id: Option<String>,
        #[serde(rename = "entryId", alias = "entry_id")]
        entry_id: String,
    },
    SetSessionName {
        #[serde(default)]
        id: Option<String>,
        name: String,
    },
    GetSessionStats {
        #[serde(default)]
        id: Option<String>,
    },
    GetCommands {
        #[serde(default)]
        id: Option<String>,
    },
    Bash {
        #[serde(default)]
        id: Option<String>,
        command: String,
        #[serde(rename = "excludeFromContext", default)]
        exclude_from_context: bool,
    },
    AbortBash {
        #[serde(default)]
        id: Option<String>,
    },
    ExportHtml {
        #[serde(default)]
        id: Option<String>,
        #[serde(rename = "outputPath", alias = "output_path", default)]
        output_path: Option<String>,
    },
}

impl RpcCommand {
    fn allowed_in_workspace(&self) -> bool {
        match self {
            Self::Prompt {
                message,
                images: None,
                streaming_behavior: None,
                ..
            } => !message.trim().is_empty() && message.len() <= 32_768,
            Self::GetProtocol { .. }
            | Self::WorkspaceInfo { .. }
            | Self::WorkspaceTree { .. }
            | Self::WorkspacePreview { .. }
            | Self::WorkspaceGitStatus { .. }
            | Self::Abort { .. } => true,
            _ => false,
        }
    }

    fn id(&self) -> Option<String> {
        match self {
            RpcCommand::Prompt { id, .. }
            | RpcCommand::Steer { id, .. }
            | RpcCommand::FollowUp { id, .. }
            | RpcCommand::SendRecovered { id, .. }
            | RpcCommand::RemoveRecovered { id, .. }
            | RpcCommand::Abort { id }
            | RpcCommand::GetProtocol { id }
            | RpcCommand::GetState { id }
            | RpcCommand::WorkspaceInfo { id }
            | RpcCommand::WorkspaceTree { id, .. }
            | RpcCommand::WorkspacePreview { id, .. }
            | RpcCommand::WorkspaceGitStatus { id }
            | RpcCommand::GetMessages { id }
            | RpcCommand::SetModel { id, .. }
            | RpcCommand::CycleModel { id }
            | RpcCommand::SetThinkingLevel { id, .. }
            | RpcCommand::CycleThinkingLevel { id }
            | RpcCommand::SetPlanMode { id, .. }
            | RpcCommand::ResolvePlanReview { id, .. }
            | RpcCommand::ResolveToolApproval { id, .. }
            | RpcCommand::GoalAction { id, .. }
            | RpcCommand::Compact { id, .. }
            | RpcCommand::NewSession { id, .. }
            | RpcCommand::SwitchSession { id, .. }
            | RpcCommand::Fork { id, .. }
            | RpcCommand::SetSessionName { id, .. }
            | RpcCommand::GetSessionStats { id }
            | RpcCommand::GetCommands { id }
            | RpcCommand::Bash { id, .. }
            | RpcCommand::AbortBash { id }
            | RpcCommand::ExportHtml { id, .. } => id.clone(),
        }
    }

    fn command_name(&self) -> &'static str {
        match self {
            RpcCommand::Prompt { .. } => "prompt",
            RpcCommand::Steer { .. } => "steer",
            RpcCommand::FollowUp { .. } => "follow_up",
            RpcCommand::SendRecovered { .. } => "send_recovered",
            RpcCommand::RemoveRecovered { .. } => "remove_recovered",
            RpcCommand::Abort { .. } => "abort",
            RpcCommand::GetProtocol { .. } => "get_protocol",
            RpcCommand::GetState { .. } => "get_state",
            RpcCommand::WorkspaceInfo { .. } => "workspace_info",
            RpcCommand::WorkspaceTree { .. } => "workspace_tree",
            RpcCommand::WorkspacePreview { .. } => "workspace_preview",
            RpcCommand::WorkspaceGitStatus { .. } => "workspace_git_status",
            RpcCommand::GetMessages { .. } => "get_messages",
            RpcCommand::SetModel { .. } => "set_model",
            RpcCommand::CycleModel { .. } => "cycle_model",
            RpcCommand::SetThinkingLevel { .. } => "set_thinking_level",
            RpcCommand::CycleThinkingLevel { .. } => "cycle_thinking_level",
            RpcCommand::SetPlanMode { .. } => "set_plan_mode",
            RpcCommand::ResolvePlanReview { .. } => "resolve_plan_review",
            RpcCommand::ResolveToolApproval { .. } => "resolve_tool_approval",
            RpcCommand::GoalAction { .. } => "goal_action",
            RpcCommand::Compact { .. } => "compact",
            RpcCommand::NewSession { .. } => "new_session",
            RpcCommand::SwitchSession { .. } => "switch_session",
            RpcCommand::Fork { .. } => "fork",
            RpcCommand::SetSessionName { .. } => "set_session_name",
            RpcCommand::GetSessionStats { .. } => "get_session_stats",
            RpcCommand::GetCommands { .. } => "get_commands",
            RpcCommand::Bash { .. } => "bash",
            RpcCommand::AbortBash { .. } => "abort_bash",
            RpcCommand::ExportHtml { .. } => "export_html",
        }
    }
}

#[derive(Debug, Serialize)]
struct RpcResponse {
    #[serde(rename = "type")]
    record_type: &'static str,
    command: &'static str,
    success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn rpc_ok(command: &'static str, id: Option<String>, data: Option<Value>) -> String {
    protocol_line(RpcResponse {
        record_type: "response",
        command,
        success: true,
        id,
        data,
        error: None,
    })
    .unwrap_or_default()
}

fn rpc_err(command: &'static str, id: Option<String>, error: String) -> String {
    protocol_line(RpcResponse {
        record_type: "response",
        command,
        success: false,
        id,
        data: None,
        error: Some(error),
    })
    .unwrap_or_default()
}

fn rpc_loaded_state(mgr: &SessionManager, options: &AgentRunOptions) -> SessionLoadedState {
    let paths = PiPaths::resolve_with_dir(options.agent_dir_override.as_deref());
    let mut settings = effective_cli_settings(&paths, Path::new(&mgr.header.cwd));
    if let Some(tools) = &options.tools_override {
        settings.default_tools = Some(tools.clone());
    }
    let models = load_models_config(&paths.models_path()).unwrap_or_default();
    mgr.to_loaded_state_with_models(&settings, &build_resolved_providers(&models))
}

pub async fn run_rpc_io<R, W>(
    reader: R,
    mut writer: W,
    initial_mgr: SessionManager,
    mut run_opts: AgentRunOptions,
    agent_dir: Option<PathBuf>,
) -> AppResult<()>
where
    R: tokio::io::AsyncRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    if run_opts.agent_dir_override.is_none() {
        run_opts.agent_dir_override = agent_dir.clone();
    }

    let state = Arc::new(AppRuntimeState::new());
    let plugin_manager = crate::plugins::attach_default_plugin_runtime(
        &state,
        run_opts.agent_dir_override.as_deref(),
    );
    let mut current_session_id = initial_mgr.header.id.clone();
    state.sessions.insert(
        current_session_id.clone(),
        Arc::new(tokio::sync::Mutex::new(initial_mgr)),
    );

    let (line_tx, mut line_rx) = mpsc::unbounded_channel::<String>();
    let writer_task = tokio::spawn(async move {
        while let Some(line) = line_rx.recv().await {
            if writer.write_all(line.as_bytes()).await.is_err() {
                break;
            }
            if writer.write_all(b"\n").await.is_err() {
                break;
            }
            let _ = writer.flush().await;
        }
    });

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<AgentStreamEvent>();
    let line_tx_ev = line_tx.clone();
    let ev_fwd_task = tokio::spawn(async move {
        while let Some(ev) = ev_rx.recv().await {
            if let Ok(json_line) = protocol_line(&ev) {
                let _ = line_tx_ev.send(json_line);
            }
        }
    });

    const MAX_RPC_LINE_BYTES: usize = 4 * 1024 * 1024;
    let mut reader = BufReader::new(reader);
    let mut line_buf: Vec<u8> = Vec::with_capacity(4096);
    let active_bash_cancel: Arc<std::sync::Mutex<Option<(u64, CancellationToken)>>> =
        Arc::new(std::sync::Mutex::new(None));
    let mut next_bash_seq: u64 = 1;
    let mut active_run_handles: Vec<tokio::task::JoinHandle<()>> = Vec::new();

    loop {
        line_buf.clear();
        let read = (&mut reader)
            .take((MAX_RPC_LINE_BYTES + 1) as u64)
            .read_until(b'\n', &mut line_buf)
            .await;
        match read {
            Ok(0) => break,
            Ok(n) if n > MAX_RPC_LINE_BYTES || line_buf.len() > MAX_RPC_LINE_BYTES => {
                let _ = line_tx.send(rpc_err(
                    "parse",
                    None,
                    format!("RPC command line exceeds {MAX_RPC_LINE_BYTES} bytes"),
                ));
                break;
            }
            Ok(_) => {}
            Err(e) => {
                let _ = line_tx.send(rpc_err("parse", None, format!("RPC input read error: {e}")));
                break;
            }
        }
        let raw_line = match std::str::from_utf8(&line_buf) {
            Ok(s) => s,
            Err(e) => {
                let _ = line_tx.send(rpc_err(
                    "parse",
                    None,
                    format!("Invalid UTF-8 in RPC command: {e}"),
                ));
                continue;
            }
        };
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let cmd: RpcCommand = match serde_json::from_str(trimmed) {
            Ok(c) => c,
            Err(e) => {
                let _ = line_tx.send(rpc_err(
                    "parse",
                    None,
                    format!("Invalid RPC command JSON: {e}"),
                ));
                continue;
            }
        };

        let cmd_id = cmd.id();
        let cmd_name = cmd.command_name();

        if run_opts.workspace_read_only && !cmd.allowed_in_workspace() {
            let _ = line_tx.send(rpc_err(
                cmd_name,
                cmd_id,
                "Command unavailable in workspace RPC".into(),
            ));
            continue;
        }

        let res: AppResult<Option<Value>> = async {
            match cmd {
            RpcCommand::Prompt {
                message,
                images,
                streaming_behavior,
                ..
            } => {
                handle_rpc_prompt(
                    &state,
                    &current_session_id,
                    &message,
                    images.unwrap_or_default(),
                    streaming_behavior.as_deref(),
                    &run_opts,
                    &ev_tx,
                    &mut active_run_handles,
                )
                .await
            }
            RpcCommand::Steer {
                message, images, ..
            } => {
                handle_rpc_prompt(
                    &state,
                    &current_session_id,
                    &message,
                    images.unwrap_or_default(),
                    Some("steer"),
                    &run_opts,
                    &ev_tx,
                    &mut active_run_handles,
                )
                .await
            }
            RpcCommand::FollowUp {
                message, images, ..
            } => {
                handle_rpc_prompt(
                    &state,
                    &current_session_id,
                    &message,
                    images.unwrap_or_default(),
                    Some("followUp"),
                    &run_opts,
                    &ev_tx,
                    &mut active_run_handles,
                )
                .await
            }
            RpcCommand::SendRecovered { item_id, .. } => {
                handle_rpc_recovered(
                    &state,
                    &current_session_id,
                    &item_id,
                    &run_opts,
                    &ev_tx,
                    &mut active_run_handles,
                )
                .await
            }
            RpcCommand::RemoveRecovered { item_id, mode, .. } => {
                let session = get_rpc_session(&state, &current_session_id)?;
                let mut mgr = session.lock().await;
                if state.is_running(&current_session_id) {
                    return Err(AppError::Session(
                        "Resolve recovered inputs after the current run finishes".into(),
                    ));
                }
                let removed = mgr.remove_input(&mode, &item_id)?;
                Ok(Some(json!({ "removed": removed.is_some() })))
            }
            RpcCommand::Abort { .. } => {
                if let Some(h) = state.active_runs.get(&current_session_id) {
                    h.cancel.cancel();
                }
                // Mirror the GUI: stopping the run also pauses an active goal so the
                // goal loop cannot immediately spawn another round.
                let goal = state.pause_active_goal(&current_session_id).await;
                Ok(Some(json!({ "aborted": true, "goal": goal })))
            }
            RpcCommand::GetProtocol { .. } => Ok(Some(json!({
                "protocol": "pragent-cli",
                "version": CLI_PROTOCOL_VERSION,
            }))),
            command @ (RpcCommand::WorkspaceInfo { .. } | RpcCommand::WorkspaceTree { .. } |
                RpcCommand::WorkspacePreview { .. } | RpcCommand::WorkspaceGitStatus { .. }) => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let header = session_arc.lock().await.header.clone();
                let read_only = run_opts.workspace_read_only;
                let response = tokio::task::spawn_blocking(move || workspace_query(command, &header, read_only))
                    .await.map_err(|_| AppError::Internal("Workspace query did not finish".into()))??;
                Ok(Some(response))
            }
            RpcCommand::GetState { .. } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let mgr = session_arc.lock().await;
                let loaded = rpc_loaded_state(&mgr, &run_opts);
                let active = state.active_runs.get(&current_session_id);
                let recovered =
                    mgr.recovered_inputs(active.as_ref().map(|handle| handle.run_id.as_str()));
                let pending_count = active.as_ref().map_or(0, |handle| {
                    let (steering, follow_up) = mgr.live_inputs(&handle.run_id);
                    steering.len() + follow_up.len()
                });
                Ok(Some(json!({
                    "sessionId": loaded.session_id,
                    "sessionFile": loaded.session_path,
                    "sessionName": loaded.name,
                    "cwd": loaded.cwd,
                    "isStreaming": active.is_some(),
                    "pendingMessageCount": pending_count,
                    "recoveredInputs": recovered,
                    "hasUnknownToolOutcomes": active.is_none() && mgr.has_unrecorded_tool_results(),
                    "model": {
                        "provider": loaded.active_provider,
                        "id": loaded.active_model_id
                    },
                    "thinkingLevel": loaded.thinking_level,
                    "planMode": loaded.plan_mode,
                    "goalState": loaded.goal_state,
                    "messageCount": loaded.linear_entries.len(),
                    "contextStats": loaded.context_stats,
                })))
            }
            RpcCommand::GetMessages { .. } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let mgr = session_arc.lock().await;
                let paths = PiPaths::resolve_with_dir(run_opts.agent_dir_override.as_deref());
                let global = load_settings(&paths.global_settings_path()).unwrap_or_default();
                let loaded = mgr.to_loaded_state(&global, 128_000);
                Ok(Some(json!({ "messages": loaded.linear_entries })))
            }
            RpcCommand::SetModel {
                provider, model_id, ..
            } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let mut mgr = session_arc.lock().await;
                mgr.append_payload(SessionPayload::ModelChange {
                    provider: provider.clone(),
                    model_id: model_id.clone(),
                    thinking_level: None,
                })?;
                Ok(Some(json!({ "provider": provider, "modelId": model_id })))
            }
            RpcCommand::CycleModel { .. } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let mut mgr = session_arc.lock().await;
                let paths = PiPaths::resolve_with_dir(run_opts.agent_dir_override.as_deref());
                let settings = load_settings(&paths.global_settings_path()).unwrap_or_default();
                let models_cfg = load_models_config(&paths.models_path()).unwrap_or_default();
                let all_models: Vec<ResolvedModel> = build_resolved_providers(&models_cfg)
                    .into_iter()
                    .flat_map(|p| p.models)
                    .collect();
                if all_models.is_empty() {
                    Err(AppError::Config(
                        "No configured models to cycle.".to_string(),
                    ))
                } else {
                    let built = mgr.build_context(&settings);
                    let cur_idx = all_models
                        .iter()
                        .position(|m| {
                            m.provider == built.active_provider && m.id == built.active_model_id
                        })
                        .unwrap_or(all_models.len() - 1);
                    let next = &all_models[(cur_idx + 1) % all_models.len()];
                    mgr.append_payload(SessionPayload::ModelChange {
                        provider: next.provider.clone(),
                        model_id: next.id.clone(),
                        thinking_level: None,
                    })?;
                    Ok(Some(json!({
                        "provider": next.provider,
                        "modelId": next.id,
                        "name": next.name,
                    })))
                }
            }
            RpcCommand::SetThinkingLevel { level, .. } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let mut mgr = session_arc.lock().await;
                mgr.append_payload(SessionPayload::ThinkingLevelChange {
                    thinking_level: level,
                })?;
                Ok(Some(json!({ "thinkingLevel": level })))
            }
            RpcCommand::CycleThinkingLevel { .. } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let mut mgr = session_arc.lock().await;
                let paths = PiPaths::resolve_with_dir(run_opts.agent_dir_override.as_deref());
                let settings = load_settings(&paths.global_settings_path()).unwrap_or_default();
                let built = mgr.build_context(&settings);
                let order = [
                    ThinkingLevel::Off,
                    ThinkingLevel::Minimal,
                    ThinkingLevel::Low,
                    ThinkingLevel::Medium,
                    ThinkingLevel::High,
                    ThinkingLevel::Xhigh,
                    ThinkingLevel::Max,
                ];
                let idx = order
                    .iter()
                    .position(|&l| l == built.thinking_level)
                    .unwrap_or(0);
                let next = order[(idx + 1) % order.len()];
                mgr.append_payload(SessionPayload::ThinkingLevelChange {
                    thinking_level: next,
                })?;
                Ok(Some(json!({ "thinkingLevel": next })))
            }
            RpcCommand::SetPlanMode { enabled, .. } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let mut mgr = session_arc.lock().await;
                mgr.append_payload(SessionPayload::PlanModeChange { plan_mode: enabled })?;
                Ok(Some(json!({ "planMode": enabled })))
            }
            RpcCommand::ResolvePlanReview {
                review_id,
                approved,
                feedback,
                ..
            } => {
                let active = state.active_runs.get(&current_session_id).ok_or_else(|| {
                    AppError::Session("No active run waiting for plan review.".to_string())
                })?;
                let pending = active
                    .pending_plan_review
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take()
                    .ok_or_else(|| AppError::Session("No pending plan review.".to_string()))?;
                if pending.review_id != review_id {
                    Err(AppError::InvalidArg("Plan review ID mismatch.".to_string()))
                } else {
                    let _ = pending
                        .responder
                        .send(PlanReviewDecision { approved, feedback });
                    Ok(Some(json!({ "resolved": true })))
                }
            }
            RpcCommand::ResolveToolApproval {
                approval_id,
                approved,
                allow_for_session,
                feedback,
                ..
            } => {
                let active = state.active_runs.get(&current_session_id).ok_or_else(|| {
                    AppError::Session("No active run waiting for tool approval.".to_string())
                })?;
                let pending = active
                    .pending_tool_approval
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take()
                    .ok_or_else(|| AppError::Session("No pending tool approval.".to_string()))?;
                if pending.approval_id != approval_id {
                    Err(AppError::InvalidArg(
                        "Tool approval ID mismatch.".to_string(),
                    ))
                } else {
                    let _ = pending.responder.send(ToolApprovalDecision {
                        approved,
                        allow_for_session,
                        feedback,
                    });
                    Ok(Some(json!({ "resolved": true })))
                }
            }
            RpcCommand::GoalAction {
                action,
                objective,
                max_goal_rounds,
                ..
            } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let mut mgr = session_arc.lock().await;
                let paths = PiPaths::resolve_with_dir(run_opts.agent_dir_override.as_deref());
                let settings = load_settings(&paths.global_settings_path()).unwrap_or_default();
                let default_max = settings
                    .default_max_goal_rounds
                    .unwrap_or(DEFAULT_MAX_GOAL_ROUNDS);
                let cur = mgr.build_context(&settings).goal_state;
                let next_goal = human_goal_action(
                    cur.as_ref(),
                    &action,
                    objective.as_deref(),
                    max_goal_rounds,
                    default_max,
                )
                .map_err(AppError::InvalidArg)?;
                mgr.append_payload(SessionPayload::GoalUpdate {
                    goal: next_goal.clone(),
                })?;
                Ok(Some(json!({ "goal": next_goal })))
            }
            RpcCommand::Compact {
                custom_instructions,
                ..
            } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let paths = PiPaths::resolve_with_dir(run_opts.agent_dir_override.as_deref());
                let models_cfg = load_models_config(&paths.models_path()).unwrap_or_default();
                let providers = build_resolved_providers(&models_cfg);
                let auth_store = AuthStore::load(&paths.auth_path()).unwrap_or_default();
                let mut mgr = session_arc.lock().await;
                if state.is_running(&current_session_id) {
                    return Err(AppError::Session("Cannot compact while agent is running".into()));
                }
                let _lease = mgr.try_acquire_run_lease()?;
                mgr.refresh_from_disk()?;
                let settings = effective_cli_settings(&paths, Path::new(&mgr.header.cwd));
                let built = mgr.build_context(&settings);
                let session_model = resolve_session_model(
                    &providers,
                    &built.active_provider,
                    &built.active_model_id,
                )
                .ok_or_else(|| {
                    AppError::Config("No active model found for compaction.".to_string())
                })?;
                let model = resolve_compaction_model(&providers, &settings, &session_model)?;
                let api_key = run_opts
                    .api_key_override_for_provider(&model.provider)
                    .or_else(|| {
                        auth_store
                            .resolve_model_key(&model, &models_cfg)
                    });
                let registry = ProviderRegistry::new();
                let llm = registry.get(model.api);
                let keep_recent = keep_recent_tokens(&session_model, &settings);
                let out = run_compaction(
                    &mut mgr,
                    llm.as_ref(),
                    &model,
                    api_key,
                    keep_recent,
                    custom_instructions.as_deref(),
                    CancellationToken::new(),
                    &settings,
                    session_model.context_window,
                    session_model.max_tokens,
                    Some(&session_model),
                    Some(&paths.agent_dir),
                )
                .await?;
                Ok(Some(json!({
                    "entryId": out.entry_id,
                    "summary": out.summary,
                    "tokensBefore": out.tokens_before,
                    "firstKeptEntryId": out.first_kept_entry_id,
                })))
            }
            RpcCommand::NewSession { cwd, .. } => {
                let prev_arc = get_rpc_session(&state, &current_session_id)?;
                let target_cwd = match cwd {
                    Some(c) => PathBuf::from(c),
                    None => PathBuf::from(&prev_arc.lock().await.header.cwd),
                };
                let prev_mgr = prev_arc.lock().await;
                let paths = PiPaths::resolve_with_dir(run_opts.agent_dir_override.as_deref());
                let settings = load_settings(&paths.global_settings_path()).unwrap_or_default();
                let built = prev_mgr.build_context(&settings);
                let persist = prev_mgr.persist;
                drop(prev_mgr);

                let new_mgr = SessionManager::create_with_options(
                    &target_cwd,
                    None,
                    persist,
                    &built.active_provider,
                    &built.active_model_id,
                    built.thinking_level,
                    None,
                )?;
                let new_sid = new_mgr.header.id.clone();
                state
                    .sessions
                    .insert(new_sid.clone(), Arc::new(tokio::sync::Mutex::new(new_mgr)));
                current_session_id = new_sid.clone();
                Ok(Some(json!({ "sessionId": new_sid, "cancelled": false })))
            }
            RpcCommand::SwitchSession { session_path, .. } => {
                let opened = SessionManager::open(Path::new(&session_path))?;
                let new_sid = opened.header.id.clone();
                state
                    .sessions
                    .entry(new_sid.clone())
                    .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(opened)));
                current_session_id = new_sid.clone();
                Ok(Some(json!({ "sessionId": new_sid, "cancelled": false })))
            }
            RpcCommand::Fork { entry_id, .. } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let mgr = session_arc.lock().await;
                let paths = PiPaths::resolve_with_dir(run_opts.agent_dir_override.as_deref());
                let destination = cli_managed_session_dir(&paths, mgr.header.project_cwd());
                let forked = mgr.fork_from_in(&entry_id, Some(&destination))?;
                let new_sid = forked.header.id.clone();
                drop(mgr);
                state
                    .sessions
                    .insert(new_sid.clone(), Arc::new(tokio::sync::Mutex::new(forked)));
                current_session_id = new_sid.clone();
                Ok(Some(json!({ "sessionId": new_sid, "cancelled": false })))
            }
            RpcCommand::SetSessionName { name, .. } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let mut mgr = session_arc.lock().await;
                let trimmed = name.trim().to_string();
                mgr.append_payload(SessionPayload::SessionInfo {
                    name: if trimmed.is_empty() {
                        None
                    } else {
                        Some(trimmed.clone())
                    },
                })?;
                Ok(Some(json!({ "name": trimmed })))
            }
            RpcCommand::GetSessionStats { .. } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let mgr = session_arc.lock().await;
                let loaded = rpc_loaded_state(&mgr, &run_opts);
                Ok(Some(serde_json::to_value(&loaded.context_stats)?))
            }
            RpcCommand::GetCommands { .. } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let cwd = PathBuf::from(&session_arc.lock().await.header.cwd);
                let paths = PiPaths::resolve_with_dir(run_opts.agent_dir_override.as_deref());
                let res_bundle = load_resources_with_paths(&paths, &cwd);
                let mut cmds: Vec<Value> = res_bundle
                    .skills
                    .into_iter()
                    .map(|s| json!({ "name": s.name, "description": s.description, "source": "skill" }))
                    .collect();
                for p in res_bundle.prompt_templates {
                    cmds.push(
                        json!({ "name": p.name, "description": p.description, "source": "prompt" }),
                    );
                }
                Ok(Some(json!({ "commands": cmds })))
            }
            RpcCommand::Bash {
                id,
                command,
                exclude_from_context,
            } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let paths = PiPaths::resolve_with_dir(run_opts.agent_dir_override.as_deref());
                let (cwd, settings) = {
                    let mgr = session_arc.lock().await;
                    mgr.header.ensure_workspace_available()?;
                    (
                        PathBuf::from(&mgr.header.cwd),
                        load_settings(&paths.global_settings_path())?,
                    )
                };
                let cancel = CancellationToken::new();
                let bash_seq = next_bash_seq;
                next_bash_seq = next_bash_seq.wrapping_add(1);
                *active_bash_cancel.lock().unwrap_or_else(|e| e.into_inner()) =
                    Some((bash_seq, cancel.clone()));
                let line_tx_bash = line_tx.clone();
                let bash_cancel_slot = Arc::clone(&active_bash_cancel);

                let jh = tokio::spawn(async move {
                    let ctx = ToolContext {
                        cwd,
                        supports_image: false,
                        shell_path_override: settings.shell_path,
                        output_tx: None,
                        allow_outside_workspace: false,
                        strict_workspace_reads: false,
                        file_rewind: None,
                        jobs: None,
                        web_search: None,
                        ..Default::default()
                    };
                    let res = BashTool
                        .execute(json!({ "command": command }), &ctx, cancel.clone())
                        .await;
                    {
                        let mut slot = bash_cancel_slot.lock().unwrap_or_else(|e| e.into_inner());
                        if slot.as_ref().is_some_and(|(seq, _)| *seq == bash_seq) {
                            *slot = None;
                        }
                    }

                    let reply = match res {
                        Ok(out) => {
                            let text = out
                                .content
                                .iter()
                                .filter_map(|p| match p {
                                    ToolResultContentPart::Text { text } => Some(text.as_str()),
                                    _ => None,
                                })
                                .collect::<Vec<_>>()
                                .join("\n");
                            let details = out.details.unwrap_or_else(|| json!({}));
                            let exit_code = details
                                .get("exitCode")
                                .and_then(|v| v.as_i64())
                                .map(|n| n as i32);
                            let truncated = details
                                .get("truncated")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false);
                            let full_output_path = details
                                .get("fullOutputPath")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string());
                            let cancelled = cancel.is_cancelled();
                            let mut mgr = session_arc.lock().await;
                            let _ = mgr.append_payload(SessionPayload::BashExecution {
                                command,
                                output: text.clone(),
                                exit_code,
                                cancelled,
                                truncated,
                                full_output_path,
                                exclude_from_context,
                            });
                            rpc_ok(
                                "bash",
                                id,
                                Some(json!({
                                    "output": text,
                                    "exitCode": exit_code,
                                    "cancelled": cancelled,
                                    "truncated": truncated,
                                })),
                            )
                        }
                        Err(e) => rpc_err("bash", id, e.to_string()),
                    };
                    let _ = line_tx_bash.send(reply);
                });
                active_run_handles.retain(|h| !h.is_finished());
                active_run_handles.push(jh);
                Ok(None)
            }
            RpcCommand::AbortBash { .. } => {
                if let Some((_, cancel)) = active_bash_cancel
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take()
                {
                    cancel.cancel();
                }
                Ok(Some(json!({ "aborted": true })))
            }
            RpcCommand::ExportHtml { output_path, .. } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let mgr = session_arc.lock().await;
                let dest = match output_path {
                    Some(p) => PathBuf::from(p),
                    None if !mgr.file_path.as_os_str().is_empty() => {
                        mgr.file_path.with_extension("html")
                    }
                    None => {
                        let short_sid = &mgr.header.id[..mgr.header.id.len().min(8)];
                        PathBuf::from(&mgr.header.cwd).join(format!("pragent-{short_sid}.html"))
                    }
                };
                export_session_to_html(&mgr, &dest)?;
                Ok(Some(json!({ "path": dest.to_string_lossy().to_string() })))
            }
            }
        }
        .await;

        let reply_line = match res {
            Ok(Some(data)) => rpc_ok(cmd_name, cmd_id, Some(data)),
            Ok(None) => continue,
            Err(e) => rpc_err(cmd_name, cmd_id, e.to_string()),
        };
        let _ = line_tx.send(reply_line);
    }

    // stdin EOF / 断开时无条件取消所有活跃运行和 Bash 命令，防止卡死在等待审批或子进程上。
    for handle in state.active_runs.iter() {
        handle.cancel.cancel();
    }
    if let Some((_, cancel)) = active_bash_cancel
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
    {
        cancel.cancel();
    }
    for h in active_run_handles {
        let _ = h.await;
    }
    plugin_manager.shutdown().await;
    state.jobs.shutdown().await;
    drop(ev_tx);
    let _ = ev_fwd_task.await;
    drop(line_tx);
    let _ = writer_task.await;

    Ok(())
}

fn workspace_query(
    command: RpcCommand,
    header: &crate::session::schema::SessionHeader,
    read_only: bool,
) -> AppResult<Value> {
    use std::path::Component;

    let path_check = |path: &str| {
        if path.is_empty()
            || path.trim() != path
            || path.len() > 4096
            || path.chars().any(char::is_control)
            || Path::new(path)
                .components()
                .any(|part| !matches!(part, Component::Normal(_)))
        {
            Err(AppError::InvalidArg(
                "Use a relative path inside the current workspace".into(),
            ))
        } else {
            Ok(())
        }
    };
    header.ensure_workspace_available()?;
    let cwd = Path::new(&header.cwd).canonicalize()?;
    if !cwd.is_dir() {
        return Err(AppError::InvalidArg(
            "The workspace directory is unavailable".into(),
        ));
    }
    if read_only && cwd != Path::new(&header.cwd) {
        return Err(AppError::InvalidArg(
            "The remote workspace path changed".into(),
        ));
    }
    match command {
        RpcCommand::WorkspaceInfo { .. } => {
            let mut identity = json!({
                "cwd": crate::workspace::format_display_path(&cwd), "os": std::env::consts::OS,
                "arch": std::env::consts::ARCH,
                "workspaceProtocol": 1,
            });
            if read_only {
                identity["agentMode"] = json!("readOnly");
            }
            Ok(identity)
        }
        RpcCommand::WorkspaceTree { path, .. } => {
            path.as_deref().map(path_check).transpose()?;
            Ok(json!({"files": crate::workspace::list_workspace_tree(&cwd, path.as_deref(), 1)?}))
        }
        RpcCommand::WorkspacePreview { path, .. } => {
            path_check(&path)?;
            Ok(serde_json::to_value(crate::workspace::read_rpc_preview(
                &cwd, &path,
            )?)?)
        }
        RpcCommand::WorkspaceGitStatus { .. } => crate::workspace::git::workspace_status(&cwd),
        _ => Err(AppError::Internal("Unknown workspace query".into())),
    }
}

fn get_rpc_session(
    state: &Arc<AppRuntimeState>,
    session_id: &str,
) -> AppResult<Arc<tokio::sync::Mutex<SessionManager>>> {
    state
        .sessions
        .get(session_id)
        .map(|r| Arc::clone(r.value()))
        .ok_or_else(|| AppError::NotFound(format!("Session not loaded: {session_id}")))
}

#[allow(clippy::too_many_arguments)]
async fn handle_rpc_prompt(
    state: &Arc<AppRuntimeState>,
    session_id: &str,
    message: &str,
    images: Vec<ImageAttachment>,
    streaming_behavior: Option<&str>,
    run_opts: &AgentRunOptions,
    ev_tx: &mpsc::UnboundedSender<AgentStreamEvent>,
    active_run_handles: &mut Vec<tokio::task::JoinHandle<()>>,
) -> AppResult<Option<Value>> {
    let session_arc = get_rpc_session(state, session_id)?;
    let cwd = {
        let mgr = session_arc.lock().await;
        mgr.header.ensure_workspace_available()?;
        PathBuf::from(&mgr.header.cwd)
    };
    if run_opts.workspace_read_only && cwd.canonicalize()? != cwd {
        return Err(AppError::InvalidArg(
            "The remote workspace path changed".into(),
        ));
    }
    let (prepared_text, prepared_imgs) = if run_opts.workspace_read_only {
        (message.to_owned(), Vec::new())
    } else {
        let paths = PiPaths::resolve_with_dir(run_opts.agent_dir_override.as_deref());
        let expanded = resolve_resource_prompt(&paths, &cwd, message.to_owned())?;
        prepare_user_prompt_parts(&cwd, &expanded, images)
    };
    let mut mgr = session_arc.lock().await;

    if let Some(active) = state.active_runs.get(session_id) {
        let Some(behavior) = streaming_behavior else {
            return Err(AppError::Session(
                "Agent is already streaming. Specify streamingBehavior ('steer' or 'followUp')."
                    .to_string(),
            ));
        };
        let item = QueuedInput::new(prepared_text, prepared_imgs, behavior);
        let queue_mode = item.mode.clone();
        active.enqueue_input(&mut mgr, item)?;
        return Ok(Some(json!({ "queued": true, "mode": queue_mode })));
    }

    let mut parts = vec![UserContentPart::Text {
        text: prepared_text,
    }];
    for img in prepared_imgs {
        parts.push(UserContentPart::Image {
            data: img.data,
            mime_type: img.mime_type,
        });
    }
    let user_msg = AgentMessage::User {
        content: parts,
        timestamp: Utc::now().timestamp_millis(),
    };

    let run_id = uuid::Uuid::new_v4().to_string();
    let handle = ActiveRunHandle::new(run_id.clone());
    handle.set_sink(EventSink::Channel(ev_tx.clone()));
    state
        .active_runs
        .insert(session_id.to_string(), handle.clone());
    drop(mgr);
    Ok(Some(spawn_rpc_run(
        state,
        session_arc,
        handle,
        session_id,
        user_msg.into(),
        run_opts,
        ev_tx,
        active_run_handles,
    )))
}

async fn handle_rpc_recovered(
    state: &Arc<AppRuntimeState>,
    session_id: &str,
    item_id: &str,
    run_opts: &AgentRunOptions,
    ev_tx: &mpsc::UnboundedSender<AgentStreamEvent>,
    handles: &mut Vec<tokio::task::JoinHandle<()>>,
) -> AppResult<Option<Value>> {
    let session = get_rpc_session(state, session_id)?;
    let mut mgr = session.lock().await;
    mgr.header.ensure_workspace_available()?;
    if state.is_running(session_id) {
        return Err(AppError::Session(
            "Resolve recovered inputs after the current run finishes".into(),
        ));
    }
    let lease = mgr.try_acquire_run_lease()?;
    mgr.refresh_from_disk()?;
    let saved = mgr
        .consume_recovered_input(item_id)?
        .ok_or_else(|| AppError::NotFound("This saved input is no longer available".into()))?;
    let handle = ActiveRunHandle::new(uuid::Uuid::new_v4().to_string());
    handle.set_run_lease(lease);
    handle.set_sink(EventSink::Channel(ev_tx.clone()));
    state
        .active_runs
        .insert(session_id.to_string(), handle.clone());
    drop(mgr);
    Ok(Some(spawn_rpc_run(
        state,
        session,
        handle,
        session_id,
        InitialUserMessage::Saved(Box::new(saved)),
        run_opts,
        ev_tx,
        handles,
    )))
}

#[allow(clippy::too_many_arguments)]
fn spawn_rpc_run(
    state: &Arc<AppRuntimeState>,
    session_arc: Arc<tokio::sync::Mutex<SessionManager>>,
    handle: ActiveRunHandle,
    session_id: &str,
    initial: InitialUserMessage,
    run_opts: &AgentRunOptions,
    ev_tx: &mpsc::UnboundedSender<AgentStreamEvent>,
    active_run_handles: &mut Vec<tokio::task::JoinHandle<()>>,
) -> Value {
    let state_run = Arc::clone(state);
    let sid_run = session_id.to_string();
    let run_id = handle.run_id.clone();
    let run_id_ret = run_id.clone();
    let mut opts = run_opts.clone();
    opts.non_interactive = opts.workspace_read_only;
    let sink = EventSink::Channel(ev_tx.clone());

    let jh = tokio::spawn(async move {
        start_agent_run_with_sink(
            state_run,
            session_arc,
            sid_run,
            run_id,
            initial,
            handle,
            opts,
            sink,
        )
        .await;
    });
    active_run_handles.retain(|h| !h.is_finished());
    active_run_handles.push(jh);

    json!({ "runId": run_id_ret, "queued": false })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jsonl_v1_adds_a_version_without_changing_agent_event_fields() {
        let event = AgentStreamEvent::TextDelta {
            content_index: 2,
            delta: "fixture".into(),
        };
        assert_eq!(
            serde_json::from_str::<Value>(&protocol_line(&event).unwrap()).unwrap(),
            json!({"protocolVersion": 1, "type": "textDelta", "contentIndex": 2, "delta": "fixture"})
        );
        assert!(serde_json::to_value(event)
            .unwrap()
            .get("protocolVersion")
            .is_none());
        let session =
            SessionManager::create_in_memory(Path::new("."), "", "", ThinkingLevel::Off, None)
                .unwrap();
        let header: Value = serde_json::from_str(&protocol_line(&session.header).unwrap()).unwrap();
        assert_eq!(header["protocolVersion"], 1);
        assert_eq!(header["version"], 3);
        assert_eq!(header["type"], "session");
    }

    #[test]
    fn doctor_parses_options_and_whitelists_public_diagnostics() {
        let args = ["doctor", "--json", "--cwd", "somewhere"].map(str::to_owned);
        let parsed = parse_cli_args(&args).unwrap();
        assert_eq!(parsed.doctor_json, Some(true));
        assert_eq!(parsed.cwd.as_deref(), Some(Path::new("somewhere")));
        assert!(parsed.should_run_headless(false));
        let report = crate::commands::config_cmd::DoctorReport {
            agent_dir: "private-agent-dir".into(),
            settings_ok: true,
            models_ok: true,
            auth_ok: false,
            provider_count: 1,
            model_count: 1,
            shell_name: "private-shell".into(),
            shell_program: "private-program".into(),
            git_version: Some("private-version".into()),
            ripgrep_available: false,
            cwd_exists: true,
            issues: vec!["private-provider-error".into()],
        };
        let json = redacted_doctor_json(&report);
        assert!(!json.to_string().contains("private-"));
        assert_eq!(json["issueCount"], 1);
    }
    use crate::config::models::{ModelDefinition, ModelsConfig, ProviderConfig};

    #[test]
    fn removed_cli_subcommands_fail_closed_instead_of_becoming_prompts() {
        for args in [
            vec!["schedule"],
            vec!["schedule", "run"],
            vec!["schedule", "add", "job", "--cwd", "."],
            vec!["trust"],
            vec!["trust", "status", "--cwd", "."],
            vec!["trust", "allow"],
        ] {
            let owned: Vec<String> = args.iter().map(|arg| arg.to_string()).collect();
            let error = parse_cli_args(&owned).unwrap_err();
            assert!(error.contains("removed"), "{error}");
        }

        // Ordinary prompts that happen to start with the same word still work.
        let prompt = ["trust", "the", "build", "schedule"].map(str::to_owned);
        assert_eq!(
            parse_cli_args(&prompt).unwrap().messages,
            vec!["trust", "the", "build", "schedule"]
        );
    }

    #[test]
    fn cli_fork_round_trips_pi_subset_without_touching_the_source() {
        let root = std::env::temp_dir().join(format!("pragent-pi-{}", uuid::Uuid::new_v4()));
        let source_dir = root.join("pi-source");
        let output_dir = root.join("managed-copy");
        std::fs::create_dir_all(&source_dir).unwrap();
        let source = source_dir.join("external.jsonl");
        let cwd = source_dir.to_string_lossy().into_owned();
        let stamp = "2026-11-30T00:00:00.000Z";
        let header =
            json!({"type":"session","version":3,"id":"source","timestamp":stamp,"cwd":cwd});
        let model = json!({"type":"model_change","id":"model","parentId":null,"timestamp":stamp,
            "provider":"openai","modelId":"example-model"});
        let sibling = json!({"type":"message","id":"sibling","parentId":"model","timestamp":stamp,
            "message":{"role":"user","content":[{"type":"text","text":"other branch"}],"timestamp":1}});
        let extension = json!({"type":"custom","id":"extension","parentId":"model","timestamp":stamp,
            "customType":"fixture","data":{"nested":["中文",{"flag":true}]}});
        let active = json!({"type":"message","id":"active","parentId":"extension","timestamp":stamp,
            "message":{"role":"user","content":[{"type":"text","text":"active branch"}],"timestamp":2}});
        let fixture = format!(
            "\u{FEFF}{header}\r\n{model}\r\n{sibling}\r\n{extension}\r\n{active}\r\n{{\"type\":"
        );
        std::fs::write(&source, &fixture).unwrap();
        let args = CliArgs {
            fork: Some(source.to_string_lossy().into_owned()),
            session_dir: Some(output_dir.to_string_lossy().into_owned()),
            ..CliArgs::default()
        };
        let (mut fork, _, fork_lease) =
            open_or_create_cli_session(&args, &source_dir, Some(&root)).unwrap();
        assert_ne!(fork.header.id, "source");
        assert_eq!(fork.file_path.parent(), Some(output_dir.as_path()));
        assert_eq!(fork.header.parent_session.as_deref(), source.to_str());
        assert_eq!(
            fork.entries
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            ["model", "extension", "active"]
        );
        assert_eq!(fork.entries[1].raw_payload.as_ref(), Some(&extension));
        fork.append_payload(SessionPayload::SessionInfo {
            name: Some("local copy".into()),
        })
        .unwrap();
        let reopened = SessionManager::open(&fork.file_path).unwrap();
        assert_eq!(reopened.session_name().as_deref(), Some("local copy"));
        assert!(reopened.load_warnings.is_empty());
        assert_eq!(reopened.entries[2].parent_id.as_deref(), Some("extension"));
        assert_eq!(
            reopened
                .build_context(&PiSettings::default())
                .llm_messages
                .len(),
            1
        );
        assert_eq!(std::fs::read(&source).unwrap(), fixture.as_bytes());

        drop(fork_lease);
        let output_paths = || {
            std::fs::read_dir(&output_dir)
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .collect::<std::collections::BTreeSet<_>>()
        };
        let before = output_paths();
        assert_eq!(
            before
                .iter()
                .filter(|path| path.extension().is_some_and(|ext| ext == "jsonl"))
                .count(),
            1
        );
        let (in_memory, _, lease) = open_or_create_cli_session(
            &CliArgs {
                no_session: true,
                ..args
            },
            &source_dir,
            Some(&root),
        )
        .unwrap();
        assert!(!in_memory.persist);
        assert!(in_memory.file_path.as_os_str().is_empty());
        assert!(lease.is_none());
        assert_eq!(output_paths(), before);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn explicit_cli_model_selection_does_not_fall_back() {
        let providers = build_resolved_providers(&ModelsConfig {
            providers: [(
                "backup".to_string(),
                ProviderConfig {
                    models: vec![ModelDefinition {
                        id: "vendor/configured".to_string(),
                        ..Default::default()
                    }],
                    ..Default::default()
                },
            )]
            .into(),
            ..Default::default()
        });
        let resolve = |provider, model| {
            resolve_cli_model(&providers, provider, model, None, None)
                .map(|(provider, model, _)| (provider, model))
        };
        assert_eq!(resolve(Some("removed"), None), None);
        assert_eq!(resolve(None, Some("missing")), None);
        assert_eq!(resolve(None, Some("removed/vendor/configured")), None);
        for model in ["vendor/configured", "unlisted"] {
            assert_eq!(
                resolve(Some("backup"), Some(model)),
                Some(("backup".to_string(), model.to_string()))
            );
        }
        assert_eq!(
            resolve(None, Some("backup/vendor/unlisted")),
            Some(("backup".to_string(), "vendor/unlisted".to_string()))
        );
    }
}
