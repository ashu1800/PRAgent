use std::io::{IsTerminal, Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::agent::runner::{
    start_agent_run_with_sink, AgentRunOptions, AgentStreamEvent, EventSink,
};
use crate::agent::state::{
    ActiveRunHandle, AppRuntimeState, CliStartupOptions, PlanReviewDecision, QueuedInput,
    ToolApprovalDecision,
};
use crate::commands::agent_cmd::prepare_user_prompt_parts;
use crate::config::auth::{AuthCredential, AuthStore};
use crate::config::models::{build_resolved_providers, load_models_config, ResolvedModel};
use crate::config::oauth::{run_oauth_pkce_login, OAuthLoginParams};
use crate::config::paths::PiPaths;
use crate::config::settings::{load_settings, merge_settings, ThinkingLevel};
use crate::error::{AppError, AppResult};
use crate::llm::registry::ProviderRegistry;
use crate::llm::{AgentMessage, ImageAttachment, ToolResultContentPart, UserContentPart};
use crate::resources::load_resources;
use crate::resources::prompts::expand_prompt_template;
use crate::session::compaction::run_compaction;
use crate::session::export::export_session_to_html;
use crate::session::goal::{human_goal_action, DEFAULT_MAX_GOAL_ROUNDS};
use crate::session::manager::SessionManager;
use crate::session::path::list_sessions;
use crate::session::schema::SessionPayload;
use crate::tools::bash::BashTool;
use crate::tools::{AgentTool, ToolContext, ALL_BUILTIN_TOOL_NAMES};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliMode {
    Gui,
    Print,
    Json,
    Rpc,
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
    if args.first().map(|s| s.as_str()) == Some("auth") {
        parsed.auth_subcommand = Some(args[1..].to_vec());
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
                    if !ALL_BUILTIN_TOOL_NAMES.contains(&name.as_str()) {
                        return Err(format!(
                            "Unknown tool '{name}' in --tools. Available: {}",
                            ALL_BUILTIN_TOOL_NAMES.join(", ")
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

MODES:
  (default GUI)              Launch desktop workbench if no CLI mode or prompt is passed
  -p, --print                Run single prompt non-interactively and print final response
  --mode <text|json|rpc>     Headless output/protocol mode:
                               text  Print plain text output (same as -p)
                               json  Emit structured AgentStreamEvent JSONL lines on stdout
                               rpc   Bidirectional JSONL RPC protocol on stdin/stdout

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
  --tools <list>             Comma-separated built-in tools (read,write,edit,bash,grep,find,ls)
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
  pragent-cli auth login --provider <id> --auth-url <url> --token-url <url> --client-id <id> [--client-secret <s>] [--scopes <s>]
  pragent-cli auth logout <provider>"#,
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
        if let Some((p_part, m_part)) = pattern.split_once('/') {
            if let Some(m) = providers
                .iter()
                .filter(|p| provider_arg.is_none_or(|pa| pa == p.id))
                .find(|p| p.id == p_part)
                .and_then(|p| p.models.iter().find(|m| m.id == m_part))
            {
                return Some((m.provider.clone(), m.id.clone(), parsed_thinking));
            }
        }
        for p in providers {
            if let Some(pa) = provider_arg {
                if p.id != pa {
                    continue;
                }
            }
            if let Some(m) = p
                .models
                .iter()
                .find(|m| m.id == pattern || m.name == pattern)
            {
                return Some((m.provider.clone(), m.id.clone(), parsed_thinking));
            }
        }
    }

    if let Some(pa) = provider_arg {
        if let Some(p) = providers.iter().find(|p| p.id == pa) {
            if let Some(m) = p.models.first() {
                return Some((m.provider.clone(), m.id.clone(), parsed_thinking));
            }
        }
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

fn open_or_create_cli_session(
    args: &CliArgs,
    cwd: &Path,
    agent_dir: Option<&Path>,
) -> AppResult<(SessionManager, AgentRunOptions)> {
    let paths = PiPaths::resolve_with_dir(agent_dir);
    let global = load_settings(&paths.global_settings_path()).unwrap_or_default();
    let proj_path = paths.project_settings_path(cwd);
    let proj = if proj_path.exists() {
        load_settings(&proj_path).ok()
    } else {
        None
    };
    let effective = merge_settings(&global, proj.as_ref());
    let models_cfg = load_models_config(&paths.models_path()).unwrap_or_default();
    let resolved_providers = build_resolved_providers(&models_cfg);

    let resolved_model_choice = resolve_cli_model(
        &resolved_providers,
        args.provider.as_deref(),
        args.model.as_deref(),
        effective.default_provider.as_deref(),
        effective.default_model.as_deref(),
    );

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
        let src_mgr = SessionManager::open(&src_path)?;
        if let Some(ref leaf) = src_mgr.active_leaf_id {
            src_mgr.fork_from(leaf)?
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

    if (args.model.is_some() || args.provider.is_some())
        && !init_provider.is_empty()
        && !init_model.is_empty()
    {
        mgr.append_payload(SessionPayload::ModelChange {
            provider: init_provider,
            model_id: init_model,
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

    let run_opts = AgentRunOptions {
        tools_override,
        custom_system_prompt: load_prompt_arg_or_file(args.system_prompt.as_deref()),
        append_system_prompt: load_prompt_arg_or_file(args.append_system_prompt.as_deref()),
        api_key_override: args.api_key.clone(),
        non_interactive: !matches!(args.effective_mode(), CliMode::Rpc | CliMode::Gui),
        agent_dir_override: agent_dir.map(Path::to_path_buf),
        mcp_manager: Some(Arc::new(crate::mcp::McpManager::new(
            PiPaths::resolve_with_dir(agent_dir).mcp_path(),
        ))),
        ..Default::default()
    };

    Ok((mgr, run_opts))
}

fn expand_cli_prompt(cwd: &Path, raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest_after_skill) = trimmed.strip_prefix("/skill:") {
        let resources = load_resources(cwd);
        let mut parts = rest_after_skill.splitn(2, char::is_whitespace);
        let name = parts.next().unwrap_or("").trim();
        let rest = parts.next().unwrap_or("").trim();
        if let Some(skill) = resources.skills.iter().find(|s| s.name == name) {
            let task = if rest.is_empty() {
                "follow the skill instructions."
            } else {
                rest
            };
            return format!(
                "Use the skill \"{}\" located at \"{}\". Read it first with the read tool, then complete: {}",
                skill.name, skill.location, task
            );
        }
    } else if let Some(rest_cmd) = trimmed.strip_prefix('/') {
        let resources = load_resources(cwd);
        let mut parts = rest_cmd.splitn(2, char::is_whitespace);
        let name = parts.next().unwrap_or("").trim();
        let rest = parts.next().unwrap_or("").trim();
        if let Some(tpl) = resources.prompt_templates.iter().find(|p| p.name == name) {
            return expand_prompt_template(&tpl.content, rest);
        }
    }
    raw.to_string()
}

fn open_browser_best_effort(url: &str) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let _ = std::process::Command::new("cmd")
            .args(["/C", "start", "", url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(url).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    }
}

fn run_auth_subcommand(args: &[String]) -> AppResult<i32> {
    let sub = args.first().map(|s| s.as_str()).unwrap_or("status");
    let paths = PiPaths::resolve();
    match sub {
        "help" | "-h" | "--help" => {
            println!("Usage:\n  pragent-cli auth status\n  pragent-cli auth login --provider <id> --auth-url <url> --token-url <url> --client-id <id> [--client-secret <secret>] [--scopes <scopes>]\n  pragent-cli auth logout <provider>");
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
                        AuthCredential::Oauth {
                            expires_at,
                            refresh_token,
                            ..
                        } => {
                            let exp_str = expires_at
                                .map(|ts| ts.to_string())
                                .unwrap_or_else(|| "none".to_string());
                            println!(
                                "{k}: oauth (expires_at={exp_str}, refresh={})",
                                refresh_token.is_some()
                            );
                        }
                    }
                }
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
            let mut store = AuthStore::load(&paths.auth_path())?;
            if store.entries.remove(provider).is_some() {
                store.save(&paths.auth_path())?;
                println!("Removed credentials for '{provider}'.");
            } else {
                println!("No stored credentials found for '{provider}'.");
            }
            Ok(0)
        }
        "login" => {
            let mut provider_id = None;
            let mut auth_url = None;
            let mut token_url = None;
            let mut client_id = None;
            let mut client_secret = None;
            let mut scopes = None;
            let mut i = 1usize;
            while i < args.len() {
                let flag = args[i].as_str();
                i += 1;
                let val = args
                    .get(i)
                    .ok_or_else(|| AppError::InvalidArg(format!("Missing value for {flag}")))?;
                match flag {
                    "--provider" => provider_id = Some(val.clone()),
                    "--auth-url" => auth_url = Some(val.clone()),
                    "--token-url" => token_url = Some(val.clone()),
                    "--client-id" => client_id = Some(val.clone()),
                    "--client-secret" => client_secret = Some(val.clone()),
                    "--scopes" => scopes = Some(val.clone()),
                    other => {
                        return Err(AppError::InvalidArg(format!(
                            "Unknown auth login option: {other}"
                        )));
                    }
                }
                i += 1;
            }
            let params = OAuthLoginParams {
                provider_id: provider_id
                    .ok_or_else(|| AppError::InvalidArg("--provider is required".to_string()))?,
                auth_url: auth_url
                    .ok_or_else(|| AppError::InvalidArg("--auth-url is required".to_string()))?,
                token_url: token_url
                    .ok_or_else(|| AppError::InvalidArg("--token-url is required".to_string()))?,
                client_id: client_id
                    .ok_or_else(|| AppError::InvalidArg("--client-id is required".to_string()))?,
                client_secret,
                scopes,
            };
            let rt = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .map_err(|e| AppError::Session(format!("Failed to build Tokio runtime: {e}")))?;
            let result = rt.block_on(async {
                run_oauth_pkce_login(&paths.auth_path(), &params, |url| {
                    println!("Opening browser for OAuth login:\n  {url}");
                    open_browser_best_effort(url);
                })
                .await
            })?;
            println!(
                "OAuth login succeeded for '{}' (refresh_token={})",
                result.provider, result.has_refresh_token
            );
            Ok(0)
        }
        other => Err(AppError::InvalidArg(format!(
            "Unknown auth subcommand '{other}'. Expected: status, login, logout."
        ))),
    }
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
    if let Some(ref auth_args) = args.auth_subcommand {
        return run_auth_subcommand(auth_args);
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
            let (mgr, run_opts) = open_or_create_cli_session(&args, &cwd, None)?;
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
        if !args.messages.is_empty() {
            let joined = args.messages.join(" ");
            prompt_sections.push(expand_cli_prompt(&cwd, &joined));
        }

        let combined_prompt = prompt_sections.join("\n\n").trim().to_string();
        if combined_prompt.is_empty() {
            return Err(AppError::InvalidArg(
                "No prompt provided. Pass a prompt message, @file, piped stdin, or --mode rpc."
                    .to_string(),
            ));
        }

        let (mgr, run_opts) = open_or_create_cli_session(&args, &cwd, None)?;
        let exit_code = run_oneshot_headless(mgr, run_opts, &combined_prompt, mode).await?;
        Ok(exit_code)
    })
}

pub async fn run_oneshot_headless(
    mgr: SessionManager,
    run_opts: AgentRunOptions,
    prompt_text: &str,
    mode: CliMode,
) -> AppResult<i32> {
    let cwd = PathBuf::from(&mgr.header.cwd);
    let session_id = mgr.header.id.clone();
    let header_json = serde_json::to_value(&mgr.header)?;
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
    let session_arc = Arc::new(tokio::sync::Mutex::new(mgr));
    state
        .sessions
        .insert(session_id.clone(), Arc::clone(&session_arc));

    let run_id = uuid::Uuid::new_v4().to_string();
    let handle = ActiveRunHandle::new(run_id.clone());
    state.active_runs.insert(session_id.clone(), handle.clone());

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<AgentStreamEvent>();
    let state_run = Arc::clone(&state);
    let sess_run = Arc::clone(&session_arc);
    let sid_run = session_id.clone();

    if mode == CliMode::Json {
        if let Ok(line) = serde_json::to_string(&header_json) {
            println!("{line}");
            let _ = std::io::stdout().flush();
        }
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

    let mut exit_code = 0i32;
    let mut printed_any = false;
    while let Some(ev) = ev_rx.recv().await {
        match mode {
            CliMode::Json => {
                if let Ok(line) = serde_json::to_string(&ev) {
                    println!("{line}");
                    let _ = std::io::stdout().flush();
                }
                if let AgentStreamEvent::RunFinished { ref status, .. } = ev {
                    if status != "completed" {
                        exit_code = 1;
                    }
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
                    if status != "completed" {
                        if let Some(err) = error {
                            eprintln!("Error: {err}");
                        }
                        exit_code = 1;
                    }
                    break;
                }
                _ => {}
            },
        }
    }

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
    Abort {
        #[serde(default)]
        id: Option<String>,
    },
    GetState {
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
    fn id(&self) -> Option<String> {
        match self {
            RpcCommand::Prompt { id, .. }
            | RpcCommand::Steer { id, .. }
            | RpcCommand::FollowUp { id, .. }
            | RpcCommand::Abort { id }
            | RpcCommand::GetState { id }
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
            RpcCommand::Abort { .. } => "abort",
            RpcCommand::GetState { .. } => "get_state",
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
    serde_json::to_string(&RpcResponse {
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
    serde_json::to_string(&RpcResponse {
        record_type: "response",
        command,
        success: false,
        id,
        data: None,
        error: Some(error),
    })
    .unwrap_or_default()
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
            if let Ok(json_line) = serde_json::to_string(&ev) {
                let _ = line_tx_ev.send(json_line);
            }
        }
    });

    let mut lines = BufReader::new(reader).lines();
    let active_bash_cancel: Arc<std::sync::Mutex<Option<CancellationToken>>> =
        Arc::new(std::sync::Mutex::new(None));
    let mut active_run_handles: Vec<tokio::task::JoinHandle<()>> = Vec::new();

    while let Ok(Some(raw_line)) = lines.next_line().await {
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

        let res: AppResult<Option<Value>> = match cmd {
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
            RpcCommand::Abort { .. } => {
                if let Some(h) = state.active_runs.get(&current_session_id) {
                    h.cancel.cancel();
                }
                Ok(Some(json!({ "aborted": true })))
            }
            RpcCommand::GetState { .. } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let mgr = session_arc.lock().await;
                let paths = PiPaths::resolve_with_dir(run_opts.agent_dir_override.as_deref());
                let global = load_settings(&paths.global_settings_path()).unwrap_or_default();
                let models_cfg = load_models_config(&paths.models_path()).unwrap_or_default();
                let providers = build_resolved_providers(&models_cfg);
                let built = mgr.build_context(&global);
                let cw = crate::config::models::find_resolved_model(
                    &providers,
                    &built.active_provider,
                    &built.active_model_id,
                )
                .map(|m| m.context_window)
                .unwrap_or(128_000);
                let loaded = mgr.to_loaded_state(&global, cw);
                let pending_count = state
                    .active_runs
                    .get(&current_session_id)
                    .map(|h| {
                        let g = h.queues.lock().unwrap_or_else(|e| e.into_inner());
                        g.steering.len() + g.follow_up.len()
                    })
                    .unwrap_or(0);
                Ok(Some(json!({
                    "sessionId": loaded.session_id,
                    "sessionFile": loaded.session_path,
                    "sessionName": loaded.name,
                    "cwd": loaded.cwd,
                    "isStreaming": state.active_runs.contains_key(&current_session_id),
                    "pendingMessageCount": pending_count,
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
                let settings = load_settings(&paths.global_settings_path()).unwrap_or_default();
                let models_cfg = load_models_config(&paths.models_path()).unwrap_or_default();
                let providers = build_resolved_providers(&models_cfg);
                let auth_store = AuthStore::load(&paths.auth_path()).unwrap_or_default();
                let mut mgr = session_arc.lock().await;
                let built = mgr.build_context(&settings);
                let model = crate::config::models::find_resolved_model(
                    &providers,
                    &built.active_provider,
                    &built.active_model_id,
                )
                .ok_or_else(|| {
                    AppError::Config("No active model found for compaction.".to_string())
                })?;
                let api_key = run_opts.api_key_override.clone().or_else(|| {
                    auth_store
                        .resolve_api_key(&model.provider, &models_cfg)
                        .map(|(k, _)| k)
                });
                let registry = ProviderRegistry::new();
                let llm = registry.get(model.api);
                let keep = settings
                    .compaction
                    .as_ref()
                    .and_then(|c| c.keep_recent_tokens)
                    .unwrap_or(20_000);
                let out = run_compaction(
                    &mut mgr,
                    llm.as_ref(),
                    &model,
                    api_key,
                    keep,
                    custom_instructions.as_deref(),
                    CancellationToken::new(),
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
                    .insert(new_sid.clone(), Arc::new(tokio::sync::Mutex::new(opened)));
                current_session_id = new_sid.clone();
                Ok(Some(json!({ "sessionId": new_sid, "cancelled": false })))
            }
            RpcCommand::Fork { entry_id, .. } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let mgr = session_arc.lock().await;
                let forked = mgr.fork_from(&entry_id)?;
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
                let paths = PiPaths::resolve_with_dir(run_opts.agent_dir_override.as_deref());
                let settings = load_settings(&paths.global_settings_path()).unwrap_or_default();
                let loaded = mgr.to_loaded_state(&settings, 128_000);
                Ok(Some(serde_json::to_value(&loaded.context_stats)?))
            }
            RpcCommand::GetCommands { .. } => {
                let session_arc = get_rpc_session(&state, &current_session_id)?;
                let cwd = PathBuf::from(&session_arc.lock().await.header.cwd);
                let res_bundle = load_resources(&cwd);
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
                let cwd = PathBuf::from(&session_arc.lock().await.header.cwd);
                let cancel = CancellationToken::new();
                *active_bash_cancel.lock().unwrap_or_else(|e| e.into_inner()) =
                    Some(cancel.clone());
                let paths = PiPaths::resolve_with_dir(run_opts.agent_dir_override.as_deref());
                let settings = load_settings(&paths.global_settings_path()).unwrap_or_default();
                // RPC clients are automation; `readOnly` must hold even for an explicit `Bash`.
                if crate::commands::agent_cmd::is_read_only_permission(
                    settings.permission_mode.as_deref(),
                ) {
                    *active_bash_cancel.lock().unwrap_or_else(|e| e.into_inner()) = None;
                    let _ = line_tx.send(rpc_err(
                        "bash",
                        id,
                        "Blocked by Read-Only permission policy".to_string(),
                    ));
                    continue;
                }
                let line_tx_bash = line_tx.clone();
                let bash_cancel_slot = Arc::clone(&active_bash_cancel);

                let jh = tokio::spawn(async move {
                    let ctx = ToolContext {
                        cwd,
                        supports_image: false,
                        shell_path_override: settings.shell_path,
                        output_tx: None,
                        allow_outside_workspace: false,
                    };
                    let res = BashTool
                        .execute(json!({ "command": command }), &ctx, cancel.clone())
                        .await;
                    *bash_cancel_slot.lock().unwrap_or_else(|e| e.into_inner()) = None;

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
                continue;
            }
            RpcCommand::AbortBash { .. } => {
                if let Some(cancel) = active_bash_cancel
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
        };

        let reply_line = match res {
            Ok(data) => rpc_ok(cmd_name, cmd_id, data),
            Err(e) => rpc_err(cmd_name, cmd_id, e.to_string()),
        };
        let _ = line_tx.send(reply_line);
    }

    for h in active_run_handles {
        let _ = h.await;
    }
    drop(ev_tx);
    let _ = ev_fwd_task.await;
    drop(line_tx);
    let _ = writer_task.await;

    Ok(())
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
    let cwd = PathBuf::from(&session_arc.lock().await.header.cwd);
    let expanded = expand_cli_prompt(&cwd, message);
    let (prepared_text, prepared_imgs) = prepare_user_prompt_parts(&cwd, &expanded, images);

    if let Some(active) = state.active_runs.get(session_id) {
        let Some(behavior) = streaming_behavior else {
            return Err(AppError::Session(
                "Agent is already streaming. Specify streamingBehavior ('steer' or 'followUp')."
                    .to_string(),
            ));
        };
        let queue_mode = if behavior == "followUp" {
            "followUp"
        } else {
            "steer"
        };
        let item = QueuedInput {
            id: uuid::Uuid::new_v4().to_string()[..8].to_string(),
            text: prepared_text,
            images: prepared_imgs,
            mode: queue_mode.to_string(),
            created_at: Utc::now().timestamp_millis(),
        };
        let (steering, follow_up) = {
            let mut guard = active.queues.lock().unwrap_or_else(|e| e.into_inner());
            if queue_mode == "followUp" {
                guard.follow_up.push_back(item);
            } else {
                guard.steering.push_back(item);
            }
            (
                guard.steering.iter().cloned().collect::<Vec<_>>(),
                guard.follow_up.iter().cloned().collect::<Vec<_>>(),
            )
        };
        let _ = ev_tx.send(AgentStreamEvent::QueueUpdated {
            steering,
            follow_up,
        });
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
    state
        .active_runs
        .insert(session_id.to_string(), handle.clone());

    let state_run = Arc::clone(state);
    let sid_run = session_id.to_string();
    let run_id_ret = run_id.clone();
    let mut opts = run_opts.clone();
    opts.non_interactive = false; // RPC client can respond to exit_plan_mode interactively!
    let sink = EventSink::Channel(ev_tx.clone());

    let jh = tokio::spawn(async move {
        start_agent_run_with_sink(
            state_run,
            session_arc,
            sid_run,
            run_id,
            user_msg,
            handle,
            opts,
            sink,
        )
        .await;
    });
    active_run_handles.retain(|h| !h.is_finished());
    active_run_handles.push(jh);

    Ok(Some(json!({ "runId": run_id_ret, "queued": false })))
}
