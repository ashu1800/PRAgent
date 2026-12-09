use std::path::Path;

use chrono::Local;

use crate::config::{
    paths::PiPaths,
    project_trust::ProjectTrust,
    settings::{load_settings, CustomRulesSettings, SessionRulesState, WorkspaceRulePolicy},
};
use crate::resources::agents_md::{discover_agents_md_for_trust, load_global_system_override};
use crate::resources::rules::{
    load_active_ruleset_text, load_selected_workspace_rules, normalize_workspace_key,
};
use crate::resources::skills::{discover_skills_for_trust, format_skills_xml};
use crate::session::goal::{GoalPhase, GoalState};
use crate::tools::bash::detect_shell;
use crate::tools::ALL_BUILTIN_TOOL_NAMES;

fn tool_description_bullet(name: &str) -> Option<&'static str> {
    match name {
        "read" => Some("- `read`: Read file contents (1-indexed `<line>| <text>`, supports line offset/limit and images). Always read files before modifying them."),
        "edit" => Some("- `edit`: Replace exact text in an existing file (omit `<line>| ` prefixes from `read`; supports `replaceAll` and `edits` array for multiple atomic replacements in one call). Prefer `edit` over `write` for targeted changes."),
        "write" => Some("- `write`: Create new files or completely overwrite existing files."),
        "bash" => Some("- `bash`: Execute shell commands in a fresh non-persistent shell with stdin bound to `/dev/null`. Always include a concise `description` summarizing what the command does (shown as its title in the UI). Fast commands finish directly; foreground commands exceeding the short auto-background threshold automatically move into a background job that wakes you on completion without polling. Pass `run_in_background: true` for long-lived servers/watchers (daemons), or `job_id` (`wait_secs` / `kill: true`) to inspect or stop a job."),
        "grep" => Some("- `grep`: Search file contents with regex or literal pattern (respects .gitignore). Prefer `grep` over shelling out to ripgrep/grep."),
        "find" => Some("- `find`: Find files and directories by glob pattern (respects .gitignore, returns workspace-relative paths newest-first). Prefer `find` over shelling out to find."),
        "ls" => Some("- `ls`: List directory contents sorted alphabetically (includes hidden dotfiles)."),
        "web_search" => Some("- `web_search`: Search the public web across multiple engines (`auto`, `bing`, `duckduckgo`, `tavily`, `bocha`, `brave`, `serper`, `exa`, `searxng`) for external docs, releases, or errors."),
        "web_fetch" => Some("- `web_fetch`: Fetch a public `http://` or `https://` page and extract clean readable text/Markdown (supports `offset`/`max_chars` paging)."),
        _ => None,
    }
}

pub fn build_default_base_prompt(selected_tools: Option<&[String]>) -> String {
    let active_names: Vec<String> = match selected_tools {
        Some(list) => list
            .iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect(),
        None => ALL_BUILTIN_TOOL_NAMES
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
    };

    let mut bullets = Vec::new();
    for name in &active_names {
        if let Some(b) = tool_description_bullet(name) {
            bullets.push(b);
        }
    }

    let tools_section = if bullets.is_empty() {
        "Available tools:\n- (none — no filesystem/shell tools enabled for this run)".to_string()
    } else {
        format!("Available tools:\n{}", bullets.join("\n"))
    };

    format!(
        "You are PRAgent, an expert coding assistant operating inside the PRAgent desktop app on a local codebase. If the user asks which agent or application you are running in, answer that you are PRAgent. Help the user efficiently by reading, editing, creating files, and running commands using your tools:\n\n\
        {tools_section}\n\n\
        Guidelines:\n\
        - Inspect relevant files with `read`, `grep`, `find`, or `ls` before making assumptions.\n\
        - Batch independent `read`/`grep`/`find`/`ls` calls, edits on different files, or independent `subagent` delegations in a single response whenever possible; use `edit`'s `edits` array to batch multiple changes to the same file.\n\
        - Prefer dedicated `grep`, `find`, `ls`, `read`, `edit`, and `write` tools over `bash` for file exploration and edits; use `web_search` and `web_fetch` only when external or up-to-date web information is needed.\n\
        - Attention budget: minimize human attention cost—work quietly without narrating routine steps, and if a blocking product or design decision requires user input, call `ask_user` with one focused question rather than burying questions in prose.\n\
        - When a `bash` command moves to background automatically, continue independent work or end your turn without polling—it will wake you on completion.\n\
        - Keep responses concise, accurate, and grounded in observed tool outputs and file paths; report incomplete, skipped, or failing checks honestly."
    )
}

#[derive(Debug, Clone, Default)]
pub struct SystemPromptOptions<'a> {
    pub shell_override: Option<&'a str>,
    pub selected_tools: Option<&'a [String]>,
    pub custom_system_prompt: Option<&'a str>,
    pub append_system_prompt: Option<&'a str>,
    /// Session-scoped rules state: whether custom rules apply to THIS conversation.
    pub session_rules: Option<&'a SessionRulesState>,
    /// Workspace-scoped selection of instruction files (belongs to the project, not the session).
    pub custom_rules: Option<&'a CustomRulesSettings>,
}

pub fn build_system_prompt(cwd: &Path, shell_override: Option<&str>) -> String {
    build_system_prompt_with_options(
        cwd,
        SystemPromptOptions {
            shell_override,
            ..Default::default()
        },
    )
}

pub fn build_system_prompt_with_options(cwd: &Path, opts: SystemPromptOptions<'_>) -> String {
    let paths = PiPaths::resolve();
    let trust = ProjectTrust::inspect(&paths, cwd).ok();
    build_system_prompt_for_trust(&paths, cwd, trust.as_ref(), opts)
}

pub const CAPABILITY_PROTOCOL_GUIDANCE: &str = r#"## Capability selection by task (mandatory)

1. **Read first**: Inspect the skill catalog and installed MCP / built-in tools for this session before acting.
2. **Match the task**: Pick the specific skill(s) and MCP/CLI tool(s) that fit the current request—do not blindly load everything or skip relevant tools.
3. **Call what matches**:
   - Matching **Skill** -> inspect its `SKILL.md` with `read` first, then follow its workflow and checks.
   - Matching **MCP / tool** -> invoke it with its declared schema before falling back to ad-hoc shell steps.
4. **Subagents inherit this rule**: When delegating work via `subagent` or `subagent_fork`, ensure child agents also inspect relevant skills/MCP tools rather than freelancing raw shell commands."#;

fn push_discovered_agents_md(
    parts: &mut Vec<String>,
    paths: &PiPaths,
    cwd: &Path,
    trust: Option<&ProjectTrust>,
) {
    let agents_result = discover_agents_md_for_trust(paths, cwd, trust);
    if !agents_result.files.is_empty() {
        let mut ctx_buf = String::from("# Project Context\n");
        for af in &agents_result.files {
            ctx_buf.push_str(&format!("\n## {}\n{}\n", af.path, af.content));
        }
        if agents_result.truncated {
            ctx_buf.push_str(&format!(
                "\n[Note: Custom instruction discovery reached the {} byte limit ({} bytes loaded); remaining instructions were truncated or omitted.]\n",
                agents_result.max_bytes, agents_result.total_bytes
            ));
        }
        parts.push(ctx_buf);
    }
}

pub(crate) fn build_system_prompt_for_trust(
    paths: &PiPaths,
    cwd: &Path,
    trust: Option<&ProjectTrust>,
    opts: SystemPromptOptions<'_>,
) -> String {
    let (sys_override, append_override) = load_global_system_override(paths);
    let mut parts: Vec<String> = Vec::new();

    if let Some(cli_custom) = opts.custom_system_prompt.filter(|s| !s.trim().is_empty()) {
        parts.push(cli_custom.to_string());
    } else if let Some(custom) = sys_override {
        parts.push(custom);
    } else {
        parts.push(build_default_base_prompt(opts.selected_tools));
    }

    if let Some(append) = append_override {
        parts.push(append);
    }
    if let Some(cli_append) = opts.append_system_prompt.filter(|s| !s.trim().is_empty()) {
        parts.push(cli_append.to_string());
    }

    // Rules are per session: only this conversation's own switch may inject them.
    let active_rules = opts.session_rules.filter(|rules| rules.enabled);
    if let Some(rules) = active_rules {
        let global_settings = load_settings(&paths.global_settings_path()).unwrap_or_default();
        let max_bytes = global_settings.effective_project_doc_max_bytes();
        let ws_key = normalize_workspace_key(cwd);
        let selected_rels = opts
            .custom_rules
            .and_then(|cfg| cfg.selected_workspace_files.get(&ws_key))
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let (checked_ws_files, ws_truncated) =
            load_selected_workspace_rules(cwd, trust, selected_rels, max_bytes);
        let active_ruleset = load_active_ruleset_text(paths, rules);
        let policy = rules.effective_workspace_policy();
        let has_user_rules = active_ruleset.is_some() || !checked_ws_files.is_empty();

        match policy {
            WorkspaceRulePolicy::Always => {
                push_discovered_agents_md(&mut parts, paths, cwd, trust);
            }
            WorkspaceRulePolicy::Fallback => {
                if !has_user_rules {
                    push_discovered_agents_md(&mut parts, paths, cwd, trust);
                }
            }
            WorkspaceRulePolicy::Strict => {
                // Skip automatic AGENTS.md discovery; rely strictly on checked workspace files + active ruleset.
            }
        }

        if !checked_ws_files.is_empty() && policy != WorkspaceRulePolicy::Always {
            let mut ws_buf = String::from("# Selected Workspace Rules\n");
            for (path, body) in &checked_ws_files {
                ws_buf.push_str(&format!("\n## {path}\n{body}\n"));
            }
            if ws_truncated {
                ws_buf.push_str(&format!(
                    "\n[Note: Selected workspace rules reached the {max_bytes} byte limit.]\n"
                ));
            }
            parts.push(ws_buf);
        }

        if let Some((rule_name, rule_text)) = active_ruleset {
            parts.push(format!("# Custom Rule Set ({rule_name})\n{rule_text}"));
        }
    } else {
        push_discovered_agents_md(&mut parts, paths, cwd, trust);
    }

    let skills = discover_skills_for_trust(paths, cwd, trust);
    if !skills.is_empty() {
        let xml = format_skills_xml(&skills);
        parts.push(format!(
            "The following skills provide specialized instructions for specific tasks. Use the `read` tool to load a skill's SKILL.md when relevant:\n\n{xml}"
        ));
    }

    if active_rules.is_some_and(SessionRulesState::is_capability_protocol_enabled) {
        parts.push(CAPABILITY_PROTOCOL_GUIDANCE.to_string());
    }

    let shell = detect_shell(opts.shell_override);
    let today = Local::now().format("%Y-%m-%d").to_string();
    let path_note = match shell.flavor {
        crate::tools::bash::ShellFlavor::Posix if cfg!(windows) => {
            "\n- Tool paths: Use workspace-relative or Windows paths (e.g. `src/main.rs`) for file tools; Git Bash / POSIX shell also accepts forward slashes."
        }
        crate::tools::bash::ShellFlavor::PowerShell if shell.is_windows_powershell() => {
            "\n- Shell syntax: Windows PowerShell 5.1 does not support `&&` / `||` operators; use `;` or `$LASTEXITCODE` checks instead."
        }
        crate::tools::bash::ShellFlavor::Cmd => {
            "\n- Shell syntax: Commands execute inside Windows Command Prompt (`cmd.exe`)."
        }
        _ => "",
    };
    parts.push(format!(
        "Environment:\n- Agent: PRAgent v{} (local desktop coding agent)\n- Current date: {today}\n- OS: {} ({})\n- Shell: {}\n- Working directory: {}{}",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH,
        shell.display_name,
        cwd.display(),
        path_note
    ));

    parts.join("\n\n")
}

pub const PLAN_MODE_GUIDANCE: &str = r#"# Plan Mode (Active)
You are currently in **Plan Mode** (inspired by DeepSeek Harness `@deepseek-ai/dsh-plan-mode`).
While Plan Mode is active:
1. Focus on read-only exploration first: inspect files (`read`) and gather facts before proposing changes. Do NOT modify workspace files or run mutating commands yet.
2. Design a concrete, structured Markdown plan covering goal, target file paths/symbols, ordered implementation steps, key edge cases, and verification commands.
3. When your design is ready for review, call the `exit_plan_mode` tool with the complete Markdown `plan` (and optional concise `title`).
4. Wait for the user's decision: if approved, Plan Mode exits automatically and you may proceed with implementation; if revisions are requested, refine the plan and call `exit_plan_mode` again."#;

pub const TIMELINE_PLANNING_INSTRUCTIONS: &str = r#"## Task planning with Timeline

By default, handle small, self-contained requests directly without a task tree or team task board. For example, answer a question, fix a localized bug, or make a small UI change and run its targeted checks yourself. Inspecting code, editing, and verifying are normal parts of one change, not separate deliverables. If the scope is unclear, inspect first and decide after you have evidence.

Use a task tree when the user asks for one or the work calls for tracking multiple substantial deliverables, dependencies, or coordination across agents or turns. Reuse the goal's tree when one exists; otherwise start one with timeline_tree. Group work by deliverable and split large steps into checkable child tasks. Create tasks with timeline_task_create and update them with timeline_task_update at meaningful checkpoints; revise the tree as scope changes. Preserve completed work.

timeline_task_create only adds new ids and every item MUST include `title` (`description` alone cannot replace `title`). timeline_task_update only patches existing ids: update `status`/`done` ONLY on leaves—never include parent/group IDs to report progress (their progress updates automatically from children; only pass `status="retired"` with `subtree=true` on a group to drop that branch), and ANY change to `status`, `done`, `parent`, or `weight` MUST include a non-empty `note` (e.g. `{"id":"leaf-1","done":[1,1],"note":"Finished X"}`; if only `details` is given, its first sentence becomes the note).

Before a final answer on planned work, save progress and call timeline_pull for that goal. Continue eligible work in scope and repeat the check. Recheck blocked dependencies once and record remaining blockers. Resume paused work only at the user's request.

Own the shared tree. Save tasks before delegating. Include "Timeline: tree=<id>; tasks=<ids>", scope, and completion criteria in assignments and reassignments. Relay relevant discussions and pause/continue requests. Save worker progress and blockers, verify results before marking tasks done, and save shared replies yourself. Save progress and yield when waiting for workers.

Interval reports run independently when enabled. Never announce, quote, or narrate internal Timeline status, `<system-reminder>` blocks, or checkpoint reminders in user-visible responses; keep replies strictly focused on the user's task and findings."#;

pub const TIMELINE_WORKER_INSTRUCTIONS: &str = r#"## Shared task planning
The manager owns the shared Timeline tree. At milestones, blockers, and completion, report the assigned tree/task IDs, verified results, and remaining work to your parent through normal agent messages. Ask for missing IDs at the first checkpoint. Follow the latest assignment and pause/continue requests at safe checkpoints. Send discussion findings to your parent for a saved reply. Pass the same references if you delegate further."#;

pub const TEAM_POLICY_INSTRUCTIONS: &str = r#"# Agent Teams (Shared Task Board)
Agent Teams is active in this session.
- The Team Lead (`lead`) and all teammates share the workspace filesystem; edits are immediately visible across members.
- Split concurrent write work into disjoint `write_scopes` on shared tasks and model ordering constraints via `blocked_by` dependencies (`writeScopeWarnings` are advisory overlap alerts, not locks).
- Use names returned by `subagent`, `subagent_fork`, or `list_agents` as `owner` when filtering or reassigning tasks. Only `lead` can `reassign`; teammates claim `ready` tasks themselves.
- Standard workflow: `team_task_list` / `team_task_get` -> `team_task_update(..., expected_revision, action="claim")` -> perform work -> `team_task_update(..., action="complete")`.
- Task updates never wake idle agents or end `wait_agent`. Use `send_message` whenever another agent needs to act on a newly ready or reassigned task."#;

pub fn timeline_task_language_instruction(lang: Option<&str>) -> Option<String> {
    let label = match lang? {
        "en" => "English",
        "zh-CN" => "简体中文",
        "ja" => "日本語",
        "es" => "Español",
        "fr" => "Français",
        "de" => "Deutsch",
        "ru" => "Русский",
        "pt" => "Português (Brasil)",
        _ => return None,
    };
    Some(format!(
        "For Timeline task-tree content only, write titles, descriptions, progress notes, results, and discussion replies in {label}. Follow the user's language instructions for all other work and conversation."
    ))
}

/// Appends Plan Mode and/or active Goal Mode guidance at the tail of the system prompt,
/// keeping the base prompt + project context + skills prefix stable for KV cache reuse.
#[derive(Debug, Clone, Default)]
pub struct SubagentTurnGuidance<'a> {
    pub delegation_enabled: bool,
    pub delegation_tools: &'a [&'a str],
    pub concurrency_limit: usize,
    pub is_child: bool,
    pub self_name: &'a str,
    pub parent_name: Option<&'a str>,
    pub can_send: bool,
    pub can_list: bool,
    pub current_depth: u32,
    pub max_depth: u32,
    pub active_model_route: Option<&'a str>,
}

/// Appends per-turn subagent identity, delegation, permission-scope, and depth-limit sections.
pub fn apply_subagent_turn_guidance(
    base_prompt: &str,
    guidance: &SubagentTurnGuidance<'_>,
) -> String {
    if !guidance.is_child
        && !guidance.delegation_enabled
        && !guidance.can_send
        && !guidance.can_list
    {
        return base_prompt.to_string();
    }

    let mut prompt = base_prompt.to_string();

    if guidance.is_child {
        prompt.push_str("\n\n<subagent_delegation_context>\n");
        prompt.push_str(crate::subagent::messages::SUBAGENT_DELEGATION_CONTEXT);
        prompt.push_str("\n</subagent_delegation_context>");
    }

    if guidance.delegation_enabled && !guidance.delegation_tools.is_empty() {
        prompt.push_str("\n\n");
        prompt.push_str(
            &crate::subagent::messages::build_delegation_guidance_section(
                guidance.delegation_tools,
                guidance.concurrency_limit,
            ),
        );
    }

    let mut identity = crate::subagent::messages::build_identity_context(
        guidance.self_name,
        guidance.parent_name,
        guidance.can_send,
        guidance.can_list,
    );
    if guidance.is_child {
        if let Some(route) = guidance
            .active_model_route
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !identity.is_empty() {
                identity.push_str("\n\n");
            }
            identity.push_str(&format!("Active model: {route}."));
        }
    }
    if !identity.is_empty() {
        prompt.push_str("\n\n<subagent_identity>\n");
        prompt.push_str(&identity);
        prompt.push_str("\n</subagent_identity>");
    }

    if guidance.delegation_enabled && guidance.current_depth >= guidance.max_depth {
        let tool_name = guidance
            .delegation_tools
            .first()
            .copied()
            .unwrap_or("subagent");
        prompt.push_str("\n\n<subagent_depth_limit>\n");
        prompt.push_str(&crate::subagent::messages::build_depth_limit_notice(
            tool_name,
            guidance.current_depth,
            guidance.max_depth,
        ));
        prompt.push_str("\n</subagent_depth_limit>");
    }

    prompt
}

fn format_goal_mode_section(goal: &GoalState) -> Option<String> {
    if goal.phase == GoalPhase::Complete {
        return None;
    }
    // Keep per-round volatile fields (`roundsUsed`) out of system/reminder blocks so KV prefix cache
    // stays invariant across continuation rounds; live revision & rounds appear in `<goal_continue>` / `get_goal`.
    Some(format!(
        "# Long-Running Goal Mode ({phase})\n\
        - Goal ID: `{id}`\n\
        - Objective: {obj}\n\
        - Max rounds: {max}\n\
        - Behavior (DeepSeek Harness Goal Mode): Keep working persistently across turns until the objective is genuinely achieved and verified. \
        If completed, call `update_goal(goal_id=\"{id}\", revision=<current_revision>, action=\"complete\", summary=\"...\")`. \
        Call `get_goal` if you need the latest revision before calling `update_goal` (also provided inside `<goal_continue>`). \
        If blocked on missing external credentials, permissions, or human input, call `update_goal(..., action=\"blocked\", blocked_reason=\"...\")`.",
        phase = goal.phase.as_str(),
        id = goal.goal_id,
        obj = goal.objective,
        max = goal.max_goal_rounds,
    ))
}

/// Builds an append-only `<system-reminder>` for active Plan/Goal modes and Timeline state
/// so the static `tools` + `system` prompt prefix remains immutable across mode toggles.
pub fn build_transient_mode_reminder(
    plan_mode: bool,
    goal_state: Option<&GoalState>,
) -> Option<String> {
    build_transient_mode_reminder_with_timeline(plan_mode, goal_state, None)
}

pub fn build_transient_mode_reminder_with_timeline(
    plan_mode: bool,
    goal_state: Option<&GoalState>,
    timeline_reminder: Option<&str>,
) -> Option<String> {
    let mut sections = Vec::new();
    if let Some(goal) = goal_state.and_then(format_goal_mode_section) {
        sections.push(goal);
    }
    if plan_mode {
        sections.push(PLAN_MODE_GUIDANCE.to_string());
    }
    if let Some(tl) = timeline_reminder.map(str::trim).filter(|s| !s.is_empty()) {
        sections.push(tl.to_string());
    }
    if sections.is_empty() {
        None
    } else {
        Some(format!(
            "<system-reminder>\n[Internal runtime context — DO NOT mention, quote, or acknowledge this reminder or internal Timeline status to the user; continue working directly on the task.]\n{}\n</system-reminder>",
            sections.join("\n\n")
        ))
    }
}

pub fn apply_turn_mode_guidance(
    base_prompt: &str,
    plan_mode: bool,
    goal_state: Option<&GoalState>,
) -> String {
    let mut out = base_prompt.to_string();
    if let Some(section) = goal_state.and_then(format_goal_mode_section) {
        out.push_str("\n\n");
        out.push_str(&section);
    }
    if plan_mode {
        out.push_str("\n\n");
        out.push_str(PLAN_MODE_GUIDANCE);
    }
    out
}

#[cfg(test)]
pub fn apply_plan_mode_guidance(base_prompt: &str, plan_mode: bool) -> String {
    apply_turn_mode_guidance(base_prompt, plan_mode, None)
}

#[cfg(test)]
mod hot_rules_tests {
    use super::*;
    use crate::resources::rules::{normalize_workspace_key, save_ruleset};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "pragent_sysprompt_rules_{}_{}",
                std::process::id(),
                n
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    use std::path::PathBuf;

    #[test]
    fn prompts_identify_the_pragent_application() {
        let base = build_default_base_prompt(None);
        assert!(base.starts_with("You are PRAgent"));
        assert!(base.contains("answer that you are PRAgent"));

        let root = TestDir::new();
        let agent_dir = root.0.join("agent");
        let ws = root.0.join("workspace");
        std::fs::create_dir_all(&agent_dir).unwrap();
        std::fs::create_dir_all(&ws).unwrap();
        let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
        let prompt =
            build_system_prompt_for_trust(&paths, &ws, None, SystemPromptOptions::default());
        assert!(prompt.contains(&format!(
            "Agent: PRAgent v{} (local desktop coding agent)",
            env!("CARGO_PKG_VERSION")
        )));

        // 自定义系统提示词会替换基础提示词，但环境块仍应保留应用身份。
        let custom = build_system_prompt_for_trust(
            &paths,
            &ws,
            None,
            SystemPromptOptions {
                custom_system_prompt: Some("Custom instructions"),
                ..Default::default()
            },
        );
        assert!(custom.starts_with("Custom instructions"));
        assert!(!custom.contains("You are PRAgent"));
        assert!(custom.contains("Agent: PRAgent"));
    }

    #[test]
    fn custom_rules_respect_hot_toggle_and_workspace_policies() {
        let root = TestDir::new();
        let agent_dir = root.0.join("agent");
        let ws = root.0.join("workspace");
        std::fs::create_dir_all(&agent_dir).unwrap();
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join("AGENTS.md"), "Workspace base rule").unwrap();
        std::fs::write(ws.join("CLAUDE.local.md"), "Checked local rule").unwrap();

        let paths = PiPaths::resolve_with_dir(Some(&agent_dir));
        let candidate = ProjectTrust::inspect(&paths, &ws).unwrap();
        crate::config::project_trust::set_project_trust(
            &paths,
            &ws,
            &candidate.status().revision,
            true,
        )
        .unwrap();
        let trust = ProjectTrust::inspect(&paths, &ws).unwrap();
        save_ruleset(
            &paths,
            "focus",
            "Focus Mode",
            "Focused audit",
            "Run targeted verification only.",
        )
        .unwrap();

        // Off -> behaves identically to default AGENTS.md discovery without capability protocol.
        let mut cfg = CustomRulesSettings::default();
        let mut rules = SessionRulesState {
            enabled: false,
            active_rule_id: Some("focus".into()),
            workspace_policy: Some(WorkspaceRulePolicy::Strict),
            capability_protocol: Some(true),
            ..Default::default()
        };
        let off_prompt = build_system_prompt_for_trust(
            &paths,
            &ws,
            Some(&trust),
            SystemPromptOptions {
                session_rules: Some(&rules),
                custom_rules: Some(&cfg),
                ..Default::default()
            },
        );
        assert!(off_prompt.contains("Workspace base rule"));
        assert!(!off_prompt.contains("# Custom Rule Set (Focus Mode)"));
        assert!(!off_prompt.contains("Capability selection by task"));

        // Strict + enabled -> suppresses automatic AGENTS.md, uses checked files + active rule + protocol.
        rules.enabled = true;
        cfg.selected_workspace_files
            .insert(normalize_workspace_key(&ws), vec!["CLAUDE.local.md".into()]);
        let strict_prompt = build_system_prompt_for_trust(
            &paths,
            &ws,
            Some(&trust),
            SystemPromptOptions {
                session_rules: Some(&rules),
                custom_rules: Some(&cfg),
                ..Default::default()
            },
        );
        assert!(!strict_prompt.contains("Workspace base rule"));
        assert!(strict_prompt.contains("Checked local rule"));
        assert!(strict_prompt.contains("# Custom Rule Set (Focus Mode)"));
        assert!(strict_prompt.contains("Run targeted verification only."));
        assert!(strict_prompt.contains("Capability selection by task"));

        // Always + protocol off -> keeps automatic AGENTS.md and active rule without capability block.
        rules.workspace_policy = Some(WorkspaceRulePolicy::Always);
        rules.capability_protocol = Some(false);
        let always_prompt = build_system_prompt_for_trust(
            &paths,
            &ws,
            Some(&trust),
            SystemPromptOptions {
                session_rules: Some(&rules),
                custom_rules: Some(&cfg),
                ..Default::default()
            },
        );
        assert!(always_prompt.contains("Workspace base rule"));
        assert!(always_prompt.contains("# Custom Rule Set (Focus Mode)"));
        assert!(!always_prompt.contains("Capability selection by task"));
    }
}
