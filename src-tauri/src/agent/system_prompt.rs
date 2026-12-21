use std::path::Path;

use chrono::Local;

use crate::config::{paths::PiPaths, project_trust::ProjectTrust};
use crate::resources::agents_md::{discover_agents_md_for_trust, load_global_system_override};
use crate::resources::skills::{discover_skills_for_trust, format_skills_xml};
use crate::session::goal::{GoalPhase, GoalState};
use crate::tools::bash::detect_shell;
use crate::tools::ALL_BUILTIN_TOOL_NAMES;

fn tool_description_bullet(name: &str) -> Option<&'static str> {
    match name {
        "read" => Some("- `read`: Inspect a file before editing it."),
        "edit" => Some("- `edit`: Make targeted changes to an existing file."),
        "write" => Some("- `write`: Create a file or replace its entire contents."),
        "bash" => Some("- `bash`: Run commands, builds, and tests."),
        "grep" => Some("- `grep`: Search file contents for a pattern."),
        "code_navigate" => {
            Some("- `code_navigate`: Query definitions, references, types, symbols or diagnostics.")
        }
        "code_refactor" => Some("- `code_refactor`: 查询语义引用影响或预览重命名、AST 替换。先检查每个文件的预览差异，确认符合任务后再用该 previewId 应用；冲突后重新预览。"),
        "code_structure" => Some("- `code_structure`: 查看 Rust、TypeScript 的声明、符号源码、结构匹配或仓库地图。快照编辑前仍须 read。"),
        "code_advisor" => Some("- `code_advisor`: 仅在需要独立复核时提供精简、脱敏的问题和材料。每次运行至多一次额外模型请求，审查意见不替代测试。"),
        "code_graph" => Some("- `code_graph`: 查询符号的定义、引用及其所在声明，声明归属不等于调用。"),
        "code_debug" => Some("- `code_debug`: 指定本机 Python 脚本和断点，单次运行查看栈和局部变量。会实际执行脚本，不是沙箱。"),
        "team_coordination" => Some("- `team_coordination`: 查看可并行任务、依赖与写入冲突，或核对已完成任务的收据。只读建议不代替认领和验收。"),
        "find" => Some("- `find`: Find paths recursively by filename glob."),
        "ls" => Some("- `ls`: List one directory; no pattern needed."),
        "web_search" => Some("- `web_search`: Find external or up-to-date information."),
        "web_fetch" => Some("- `web_fetch`: Read a known public URL."),
        "record_verification" => Some("- `record_verification`: Record reproduction input and before/after results for the task receipt."),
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
        - Inspect relevant files with `read`, `grep`, `find`, or `ls` before making assumptions; prefer dedicated file tools over the shell.\n\
        - Batch independent `read`/`grep`/`find`/`ls` calls, edits on different files, or independent `subagent` delegations in a single response whenever possible; use `edit`'s `edits` array to batch multiple changes to the same file.\n\
        - Use `web_search`/`web_fetch` only for external or time-sensitive information.\n\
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

    // Session-scoped prompt purge is applied last, at request time (see `agent::purge`),
    // so the host prompt here always stays the native one.
    push_discovered_agents_md(&mut parts, paths, cwd, trust);

    let skills = discover_skills_for_trust(paths, cwd, trust);
    if !skills.is_empty() {
        let xml = format_skills_xml(&skills);
        parts.push(format!(
            "The following skills provide specialized instructions for specific tasks. Use the `read` tool to load a skill's SKILL.md when relevant:\n\n{xml}"
        ));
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
mod prompt_tests {
    use super::*;

    #[test]
    fn base_prompt_starts_with_the_host_identity_line() {
        let prompt = build_default_base_prompt(None);
        assert!(prompt.starts_with("You are PRAgent, an expert coding assistant"));
    }
}
