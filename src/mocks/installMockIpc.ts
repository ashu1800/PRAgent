// Browser-only IPC mock. Loaded from main.tsx when VITE_MOCK_IPC=1; never bundled otherwise.
// Every command in src/lib/tauri.ts resolves here; unknown commands warn and resolve null so the
// UI stays up instead of white-screening.
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import type { AgentStreamEvent, SessionLoadedState, TerminalEvent } from "@/types/ipc";
import {
  FILE_TREE,
  GIT_DIFF,
  MOCK_CWD,
  MOCK_MODEL,
  MOCK_PROVIDER,
  buildConfig,
  buildSession,
  buildSessionList,
  readMockParams,
} from "./fixtures";

type ChannelRef = { id: number };

/** Test hooks: every invoked command in order, and how many agent runs are still streaming. */
interface MockProbe {
  scenario: string;
  theme: string;
  calls: string[];
  activeRuns: number;
  turnRenders?: Record<string, number>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__: { runCallback: (id: number, data: unknown) => void };
    __PRAGENT_MOCK__?: MockProbe;
  }
}

// `?speed=slow` stretches streaming ~10x so tests can scroll mid-run.
const SPEED = new URLSearchParams(window.location.search).get("speed") === "slow" ? 10 : 1;

/** Send ordered messages through a Tauri Channel the way the Rust side does. */
function channelSender(ch: ChannelRef) {
  let index = 0;
  return {
    send(message: unknown) {
      window.__TAURI_INTERNALS__.runCallback(ch.id, { index: index++, message });
    },
    end() {
      window.__TAURI_INTERNALS__.runCallback(ch.id, { index: index++, end: true });
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms * SPEED));
const pendingApprovals = new Map<string, () => void>();
let runSeq = 0;

async function streamReply(sessionId: string, text: string, ch: ChannelRef) {
  const out = channelSender(ch);
  const emit = (ev: AgentStreamEvent) => out.send(ev);
  const runId = `run-${++runSeq}`;
  const entryId = `live-${runSeq}`;
  const toolCallId = `live-call-${runSeq}`;
  const wantsApproval = /审批|approve|bash/i.test(text);
  const probe = window.__PRAGENT_MOCK__!;
  probe.activeRuns++;

  await sleep(30);
  emit({ type: "runStarted", sessionId, runId });
  emit({ type: "turnStarted", turnIndex: 0 });
  emit({ type: "messageStart", entryId, role: "assistant" });
  emit({ type: "thinkingStart", contentIndex: 0 });
  // Long enough to observe the live block expanded in place, then auto-collapse when done.
  // `长思考` makes the block exceed its 260px scroll cap, so nested-scroll regressions can be reproduced.
  const longThinking = /长思考/.test(text);
  const thinkingPieces = longThinking
    ? Array.from({ length: 10 }, (_, i) =>
        Array.from(
          { length: 4 },
          (_, j) => `第 ${i + 1} 段推理 ${j + 1}：检查嵌套滚动区的 wheel 冒泡是否会误释放外层贴底，并核对输入框遮挡情况。`
        ).join("")
      )
    : [
        "先确认用户的真实意图，再决定要不要动代码。",
        "阅读现有实现，理清从输入到渲染的完整数据流。",
        "对照截图逐项核对：默认展开、完成后收起、位置随消息流而不是固定在输入框上方。",
        "检查 store 里 thinkingStartedAt 与 thinkingDurationMs 的写入时机是否与 parts 同步。",
        "还要确认 hideThinking 设置下整个块不渲染，以及长文本时滚动区的高度上限生效。",
        "最后跑一遍 tsc 和单测，确保没有悬空引用。",
      ];
  for (const piece of thinkingPieces) {
    await sleep(220);
    emit({ type: "thinkingDelta", contentIndex: 0, delta: piece });
  }
  const reply = `收到：「${text.slice(0, 40)}」。这是浏览器 mock 的流式回复，用来检查滚动贴底和渲染。`;
  for (let i = 0; i < reply.length; i += 6) {
    await sleep(25);
    emit({ type: "textDelta", contentIndex: 1, delta: reply.slice(i, i + 6) });
  }

  const toolName = wantsApproval ? "bash" : "read";
  const args = wantsApproval ? { command: "pnpm test" } : { path: "src/lib/format.ts" };
  emit({ type: "toolCallStart", contentIndex: 2, toolCallId, toolName });
  emit({ type: "toolCallReady", toolCallId, toolName, arguments: args });
  emit({ type: "messageEnd", entryId, stopReason: "toolUse", api: "anthropic-messages", provider: MOCK_PROVIDER, modelId: MOCK_MODEL });

  if (wantsApproval) {
    const approvalId = `approval-${runSeq}`;
    emit({ type: "toolApprovalRequested", approvalId, toolCallId, toolName, arguments: args });
    await new Promise<void>((resolve) => pendingApprovals.set(approvalId, resolve));
    emit({ type: "toolApprovalResolved", approvalId, approved: true });
  }

  emit({ type: "toolExecStart", toolCallId, toolName });
  await sleep(200);
  emit({
    type: "toolExecEnd",
    toolCallId,
    toolName,
    isError: false,
    durationMs: 200,
    result: { content: [{ type: "text", text: wantsApproval ? "✔ 42 tests passed" : "export function formatDuration(ms: number) { … }" }], details: wantsApproval ? { exitCode: 0 } : { path: "src/lib/format.ts" } },
  });
  emit({ type: "runFinished", sessionId, runId, status: "completed" });
  out.end();
  probe.activeRuns--;
}

function terminalSession(ch: ChannelRef) {
  const out = channelSender(ch);
  const emit = (ev: TerminalEvent) => out.send(ev);
  setTimeout(() => emit({ type: "data", chunk: `\x1b[32mmock\x1b[0m ${MOCK_CWD}\r\n$ ` }), 20);
  return emit;
}

export function installMockIpc() {
  const { scenario, theme } = readMockParams();
  const probe: MockProbe = { scenario, theme, calls: [], activeRuns: 0 };
  window.__PRAGENT_MOCK__ = probe;
  const session = buildSession(scenario);
  const terminals = new Map<string, (ev: TerminalEvent) => void>();
  const mockSkills = [
    {
      name: "code-review",
      description: "Inspect pull requests and uncommitted diffs for security & logic bugs",
      location: "C:/Users/demo/.pragent/skills/code-review/SKILL.md",
      source: "global",
      enabled: true,
      body: "## Checklist\n1. Check auth & input validation.\n2. Verify tests cover edge cases.",
    },
    {
      name: "format-helper",
      description: "Conventions for date and duration helpers in src/lib",
      location: `${MOCK_CWD}/.pi/skills/format-helper/SKILL.md`,
      source: "project",
      enabled: true,
      body: "Always return `—` for negative or NaN values.",
    },
  ];
  const mockExternalAgents = [
    {
      agentId: "claude-code",
      agentName: "Claude Code",
      searchedPaths: ["C:/Users/demo/.claude/skills"],
      skills: [
        {
          name: "claude-commit",
          description: "Generate concise conventional commits from staged diffs",
          location: "C:/Users/demo/.claude/skills/claude-commit/SKILL.md",
          sourceDir: "C:/Users/demo/.claude/skills/claude-commit",
          alreadyInstalled: false,
          body: "Inspect `git diff --cached` before writing commit subject.",
        },
      ],
    },
    {
      agentId: "codex",
      agentName: "Codex",
      searchedPaths: ["C:/Users/demo/.codex/skills"],
      skills: [
        {
          name: "rust-audit",
          description: "Audit Rust crates for unsafe blocks and error propagation",
          location: "C:/Users/demo/.codex/skills/rust-audit/SKILL.md",
          sourceDir: "C:/Users/demo/.codex/skills/rust-audit",
          alreadyInstalled: false,
          body: "Check unwrap() calls in production code.",
        },
      ],
    },
  ];
  const currentSkillsOverview = (cwdArg?: unknown) => ({
    globalDir: "C:/Users/demo/.pragent/skills",
    projectDir: typeof cwdArg === "string" && cwdArg ? `${cwdArg}/.pi/skills` : `${MOCK_CWD}/.pi/skills`,
    skills: mockSkills.map(({ body: _body, ...rest }) => rest),
  });

  let mockConfig = buildConfig(theme);

  mockWindows("main");
  mockIPC(
    (cmd, payload) => {
      probe.calls.push(cmd);
      const p = (payload ?? {}) as Record<string, any>;
      switch (cmd) {
        // Config / startup
        case "config_get_state":
          return mockConfig;
        case "config_get_startup_options":
          return { cwd: MOCK_CWD, continueLatest: false, planMode: false };
        case "config_save_settings":
          if (p.settings && typeof p.settings === "object") {
            mockConfig = {
              ...mockConfig,
              globalSettings: { ...p.settings },
              effectiveSettings: { ...mockConfig.effectiveSettings, ...p.settings },
            };
          }
          return null;
        case "config_save_models":
        case "config_save_auth_key":
        case "config_save_ui_prefs":
        case "auth_logout":
          return null;
        case "config_fetch_models":
          return buildConfig(theme).resolvedProviders[0].models;
        case "system_list_shells":
          return [
            {
              id: "pwsh",
              label: "PowerShell 7 (pwsh)",
              program: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
              installed: true,
              isDefault: true,
            },
            {
              id: "git-bash",
              label: "Git Bash",
              program: "C:\\Program Files\\Git\\bin\\bash.exe",
              installed: true,
              isDefault: false,
            },
            {
              id: "powershell",
              label: "Windows PowerShell",
              program: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
              installed: true,
              isDefault: false,
            },
            {
              id: "cmd",
              label: "Command Prompt (cmd.exe)",
              program: "C:\\Windows\\System32\\cmd.exe",
              installed: true,
              isDefault: false,
            },
          ];
        case "system_pick_shell":
          return "D:\\tools\\custom-shell.exe";
        case "system_get_usage_stats":
          return {
            today: "2026-11-28",
            totalTokens: 4_190_000_000,
            totalCostUsd: 1216.25,
            totalSessions: 48,
            totalTurns: 620,
            activeDays: 19,
            daily: [
              { date: "2026-10-12", totalTokens: 420_000_000, inputTokens: 340_000_000, outputTokens: 80_000_000, cacheReadTokens: 280_000_000, costUsd: 105.4, sessions: 5, turns: 64 },
              { date: "2026-10-20", totalTokens: 570_000_000, inputTokens: 460_000_000, outputTokens: 110_000_000, cacheReadTokens: 390_000_000, costUsd: 142.8, sessions: 6, turns: 82 },
              { date: "2026-11-10", totalTokens: 780_000_000, inputTokens: 610_000_000, outputTokens: 170_000_000, cacheReadTokens: 510_000_000, costUsd: 194.2, sessions: 9, turns: 110 },
              { date: "2026-11-18", totalTokens: 1_120_000_000, inputTokens: 900_000_000, outputTokens: 220_000_000, cacheReadTokens: 750_000_000, costUsd: 395.5, sessions: 12, turns: 176 },
              { date: "2026-11-27", totalTokens: 820_000_000, inputTokens: 650_000_000, outputTokens: 170_000_000, cacheReadTokens: 540_000_000, costUsd: 256.8, sessions: 9, turns: 118 },
              { date: "2026-11-28", totalTokens: 480_000_000, inputTokens: 380_000_000, outputTokens: 100_000_000, cacheReadTokens: 310_000_000, costUsd: 121.55, sessions: 7, turns: 70 },
            ],
            modelDaily: [
              { date: "2026-10-12", modelKey: "magpie/deepseek-v4.1-flash", modelName: "DeepSeek-V4.1-Flash", provider: "magpie", totalTokens: 420_000_000, costUsd: 105.4 },
              { date: "2026-10-20", modelKey: "magpie/deepseek-v4.1-flash", modelName: "DeepSeek-V4.1-Flash", provider: "magpie", totalTokens: 570_000_000, costUsd: 142.8 },
              { date: "2026-11-10", modelKey: "magpie/deepseek-v4.1-flash", modelName: "DeepSeek-V4.1-Flash", provider: "magpie", totalTokens: 720_000_000, costUsd: 180.4 },
              { date: "2026-11-10", modelKey: "magpie/glm-5.3-flash", modelName: "GLM-5.3-Flash", provider: "magpie", totalTokens: 60_000_000, costUsd: 13.8 },
              { date: "2026-11-18", modelKey: "magpie/deepseek-v4.1-flash", modelName: "DeepSeek-V4.1-Flash", provider: "magpie", totalTokens: 980_000_000, costUsd: 245.5 },
              { date: "2026-11-18", modelKey: "magpie/gpt-6.1-sol", modelName: "GPT-6.1-Sol", provider: "magpie", totalTokens: 140_000_000, costUsd: 150.0 },
              { date: "2026-11-27", modelKey: "magpie/deepseek-v4.1-flash", modelName: "DeepSeek-V4.1-Flash", provider: "magpie", totalTokens: 740_000_000, costUsd: 184.8 },
              { date: "2026-11-27", modelKey: "magpie/glm-5.4", modelName: "GLM-5.4", provider: "magpie", totalTokens: 80_000_000, costUsd: 72.0 },
              { date: "2026-11-28", modelKey: "magpie/deepseek-v4.1-flash", modelName: "DeepSeek-V4.1-Flash", provider: "magpie", totalTokens: 440_000_000, costUsd: 112.35 },
              { date: "2026-11-28", modelKey: "magpie/glm-5.3-flash", modelName: "GLM-5.3-Flash", provider: "magpie", totalTokens: 40_000_000, costUsd: 9.2 },
            ],
            models: [
              { modelKey: "magpie/deepseek-v4.1-flash", modelName: "DeepSeek-V4.1-Flash", provider: "magpie", totalTokens: 3_870_000_000, inputTokens: 3_100_000_000, outputTokens: 770_000_000, costUsd: 971.25, turns: 540 },
              { modelKey: "magpie/gpt-6.1-sol", modelName: "GPT-6.1-Sol", provider: "magpie", totalTokens: 140_000_000, inputTokens: 110_000_000, outputTokens: 30_000_000, costUsd: 150.0, turns: 32 },
              { modelKey: "magpie/glm-5.3-flash", modelName: "GLM-5.3-Flash", provider: "magpie", totalTokens: 100_000_000, inputTokens: 80_000_000, outputTokens: 20_000_000, costUsd: 23.0, turns: 28 },
              { modelKey: "magpie/glm-5.4", modelName: "GLM-5.4", provider: "magpie", totalTokens: 80_000_000, inputTokens: 64_000_000, outputTokens: 16_000_000, costUsd: 72.0, turns: 20 },
            ],
            breakdown: {
              systemPrompt: 62_363_000,
              toolDefinitions: 222_070_000,
              userMessages: 6_357_000,
              injectedContent: 48_395_000,
              skillInjections: 100_560_000,
              toolCalls: 2_371_540_000,
              modelThinking: 1_343_152_000,
              modelReply: 35_563_000,
            },
          };
        case "system_doctor":
          return {
            agentDir: "C:/Users/demo/.pragent",
            settingsOk: true,
            modelsOk: true,
            authOk: true,
            providerCount: 1,
            modelCount: 4,
            shellName: "PowerShell 7 (pwsh)",
            shellProgram: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
            gitVersion: "git version 2.47.0",
            ripgrepAvailable: true,
            cwdExists: true,
            issues: [],
          };
        case "resources_list":
          return {
            skills: mockSkills.filter((s) => s.enabled).map(({ body: _b, ...rest }) => rest),
            promptTemplates: [],
            agentsMdFiles: ["AGENTS.md"],
          };
        case "instructions_get_overview": {
          const basePath = `${MOCK_CWD}/AGENTS.md`;
          return {
            pragentDir: "C:/Users/demo/.pragent",
            codexHomeDir: "C:/Users/demo/.codex",
            codexGlobalEnabled: true,
            maxBytes: 32768,
            fallbackFilenames: ["CLAUDE.md"],
            globalSlots: [
              {
                target: "pragent",
                kind: "base",
                filename: "AGENTS.md",
                path: "C:/Users/demo/.pragent/AGENTS.md",
                exists: false,
                bytes: 0,
                isActive: false,
                content: "",
              },
              {
                target: "pragent",
                kind: "override",
                filename: "AGENTS.override.md",
                path: "C:/Users/demo/.pragent/AGENTS.override.md",
                exists: false,
                bytes: 0,
                isActive: false,
                content: "",
              },
              {
                target: "codex",
                kind: "override",
                filename: "AGENTS.override.md",
                path: "C:/Users/demo/.codex/AGENTS.override.md",
                exists: false,
                bytes: 0,
                isActive: false,
                content: "",
              },
              {
                target: "codex",
                kind: "base",
                filename: "AGENTS.md",
                path: "C:/Users/demo/.codex/AGENTS.md",
                exists: true,
                bytes: 42,
                isActive: true,
                content: "# Codex Global\nPrefer concise diffs.",
              },
            ],
            discovery: {
              files: [
                {
                  path: "C:/Users/demo/.codex/AGENTS.md",
                  filename: "AGENTS.md",
                  scope: "codexGlobal",
                  isOverride: false,
                  isFallback: false,
                  bytes: 42,
                  truncated: false,
                  content: "# Codex Global\nPrefer concise diffs.",
                },
                {
                  path: basePath,
                  filename: "AGENTS.md",
                  scope: "project",
                  isOverride: false,
                  isFallback: false,
                  bytes: 28,
                  truncated: false,
                  content: "# Project Rules\nRun pnpm test.",
                },
              ],
              totalBytes: 70,
              maxBytes: 32768,
              truncated: false,
              skippedFiles: [],
            },
            projectDirectories: [MOCK_CWD],
          };
        }
        case "instructions_save_global_file":
          return `C:/Users/demo/.${String(p.target ?? "pragent")}/${p.kind === "override" ? "AGENTS.override.md" : "AGENTS.md"}`;
        case "instructions_delete_global_file":
          return null;
        case "skills_list_all":
          return currentSkillsOverview(p.cwd);
        case "skills_set_enabled": {
          const target = mockSkills.find((s) => s.name === String(p.name ?? ""));
          if (target) target.enabled = Boolean(p.enabled);
          return currentSkillsOverview(p.cwd);
        }
        case "skills_read_content": {
          const loc = String(p.location ?? "");
          const found =
            mockSkills.find((s) => s.location === loc) ??
            mockExternalAgents.flatMap((g) => g.skills).find((s) => s.location === loc);
          return found
            ? {
                name: found.name,
                description: found.description,
                body: found.body,
                location: found.location,
                source: "source" in found ? found.source : "external",
                enabled: "enabled" in found ? found.enabled : true,
              }
            : { name: "unknown", description: "", body: "", location: loc, source: "global", enabled: true };
        }
        case "skills_save": {
          const params = (p.params ?? {}) as Record<string, any>;
          const name = String(params.name ?? "").trim();
          const description = String(params.description ?? "").trim();
          const body = String(params.body ?? "");
          const scope = params.scope === "project" ? "project" : "global";
          const orig = params.originalLocation ? String(params.originalLocation) : "";
          const existing = orig ? mockSkills.find((s) => s.location === orig) : undefined;
          if (existing) {
            existing.name = name;
            existing.description = description;
            existing.body = body;
            return { ...existing };
          }
          const base = scope === "project" ? `${MOCK_CWD}/.pi/skills` : "C:/Users/demo/.pragent/skills";
          const created = {
            name,
            description,
            location: `${base}/${name}/SKILL.md`,
            source: scope,
            enabled: true,
            body,
          };
          mockSkills.push(created);
          return created;
        }
        case "skills_delete": {
          const loc = String(p.location ?? "");
          const idx = mockSkills.findIndex((s) => s.location === loc);
          if (idx >= 0) mockSkills.splice(idx, 1);
          return null;
        }
        case "skills_scan_external_agents":
          return mockExternalAgents.map((g) => ({
            ...g,
            skills: g.skills.map(({ body: _b, ...s }) => ({
              ...s,
              alreadyInstalled: mockSkills.some((m) => m.name === s.name),
            })),
          }));
        case "skills_import": {
          const params = (p.params ?? {}) as Record<string, any>;
          const sources = Array.isArray(params.sources) ? params.sources.map(String) : [];
          const scope = params.scope === "project" ? "project" : "global";
          const overwrite = Boolean(params.overwrite);
          const imported: string[] = [];
          const skipped: string[] = [];
          const errors: string[] = [];
          for (const src of sources) {
            const candidate = mockExternalAgents
              .flatMap((g) => g.skills)
              .find((s) => s.location === src || s.sourceDir === src);
            const name = candidate?.name ?? (src.split(/[\\/]/).filter(Boolean).pop() || "imported-skill").replace(/\.md$/i, "");
            const existsIdx = mockSkills.findIndex((s) => s.name === name);
            if (existsIdx >= 0 && !overwrite) {
              skipped.push(name);
              continue;
            }
            const base = scope === "project" ? `${MOCK_CWD}/.pi/skills` : "C:/Users/demo/.pragent/skills";
            const item = {
              name,
              description: candidate?.description ?? `Imported skill (${name})`,
              location: `${base}/${name}/SKILL.md`,
              source: scope,
              enabled: true,
              body: candidate?.body ?? "Imported instructions.",
            };
            if (existsIdx >= 0) mockSkills[existsIdx] = item;
            else mockSkills.push(item);
            imported.push(name);
          }
          return { imported, skipped, errors };
        }
        case "skills_pick_source":
          return p.mode === "file"
            ? "C:/Users/demo/downloads/custom-skill/SKILL.md"
            : "C:/Users/demo/downloads/custom-skill";
        case "mcp_get_state":
        case "mcp_restart_all":
          return { configPath: "C:/Users/demo/.pragent/mcp.json", config: { mcpServers: {} }, servers: [] };

        // Sessions
        case "session_list":
          return scenario === "empty" ? [] : buildSessionList(scenario);
        case "session_load": {
          const targetPath = String(p.sessionPath ?? "");
          if (!targetPath || targetPath === session.sessionPath) return session;
          const summary = buildSessionList(scenario).find((item) => item.sessionPath === targetPath);
          if (!summary) return session;
          return {
            ...session,
            sessionId: summary.sessionId,
            sessionPath: summary.sessionPath,
            cwd: summary.cwd,
            name: summary.name,
          };
        }
        case "session_switch_branch":
        case "session_fork":
          return session;
        case "session_create": {
          const base = buildSession("empty");
          return {
            ...base,
            activeProvider:
              typeof p.provider === "string" && p.provider ? p.provider : base.activeProvider,
            activeModelId:
              typeof p.modelId === "string" && p.modelId ? p.modelId : base.activeModelId,
            thinkingLevel:
              typeof p.thinkingLevel === "string" && p.thinkingLevel
                ? (p.thinkingLevel as SessionLoadedState["thinkingLevel"])
                : base.thinkingLevel,
          };
        }
        case "session_get_tree":
          return session.linearEntries.map((e, i, all) => ({
            id: e.id,
            parentId: i === 0 ? null : all[i - 1].id,
            entryType: e.kind,
            timestamp: e.timestamp,
            previewText: e.id,
            isOnActivePath: true,
          }));
        case "session_rename":
        case "session_rename_by_path":
        case "session_set_label":
        case "session_delete":
          return null;
        case "subagent_list_tree":
          return { rootSessionId: session.sessionId, running: 0, limit: 4, subagents: [] };
        case "team_set_enabled": {
          const nextEnabled = Boolean(p.enabled);
          const nextTeam = { ...(session.teamView ?? { tasks: [] }), enabled: nextEnabled };
          session.teamView = nextTeam;
          return nextTeam;
        }

        // Agent
        case "agent_prompt":
          void streamReply(p.sessionId, String(p.text ?? ""), p.onEvent as ChannelRef);
          return { runId: `run-${runSeq + 1}`, queued: false };
        case "agent_resolve_tool_approval":
          pendingApprovals.get(p.approvalId)?.();
          pendingApprovals.delete(p.approvalId);
          return null;
        case "agent_set_model":
          return "medium";
        case "agent_set_plan_mode":
          return Boolean(p.enabled);
        case "agent_abort":
        case "agent_set_thinking":
        case "agent_resolve_plan_review":
          return null;
        case "agent_goal_command":
          return null;

        // Workspace
        case "workspace_list_tree":
          return FILE_TREE;
        case "workspace_search_files":
          return ["src/lib/format.ts", "tests/format.test.ts", "package.json"].filter((f) => f.includes(String(p.query ?? "")));
        case "workspace_read_file_preview":
          return { relPath: p.path, kind: "text", content: "export function formatDuration(ms: number): string {\n  // …\n}\n", size: 64, truncated: false };
        case "workspace_git_status_and_diff":
          return GIT_DIFF;
        case "workspace_pick_directory":
          return MOCK_CWD;
        case "workspace_open_dir":
          return null;

        // Terminal
        case "terminal_spawn": {
          const terminalId = `term-${terminals.size + 1}`;
          terminals.set(terminalId, terminalSession(p.onData as ChannelRef));
          return { terminalId, shellName: "mock-sh" };
        }
        case "terminal_write": {
          const emit = terminals.get(p.terminalId);
          const data = String(p.data ?? "");
          emit?.({ type: "data", chunk: data === "\r" ? "\r\n$ " : data });
          return null;
        }
        case "terminal_resize":
        case "terminal_kill":
          return null;

        // Timeline
        case "timeline_get_view":
          return session.timelineView ?? {
            trees: [],
            annotations: [],
            activeTreeId: null,
            reports: [],
            error: null,
          };
        case "timeline_annotate":
        case "timeline_control_task":
        case "timeline_import_tree":
        case "timeline_import_from_path":
        case "timeline_remove_tree":
          return {
            view: session.timelineView ?? {
              trees: [],
              annotations: [],
              activeTreeId: null,
              reports: [],
              error: null,
            },
            annotationId: null,
            treeId: null,
            reused: false,
            notified: true,
            promptToSend: null,
          };
        case "timeline_mark_delivery":
        case "timeline_set_priority":
          return session.timelineView ?? {
            trees: [],
            annotations: [],
            activeTreeId: null,
            reports: [],
            error: null,
          };

        // Updater
        case "app_check_update": {
          const mockAvailable = new URLSearchParams(window.location.search).get("update") === "available";
          return {
            currentVersion: "0.3.2",
            available: mockAvailable,
            version: mockAvailable ? "0.3.3" : undefined,
            date: mockAvailable ? "2026-11-28T13:30:00Z" : undefined,
            notes: mockAvailable ? "- Improved auto-updater progress modal\n- Polished sidebar shadow and timeline auto-hide" : undefined,
            releaseUrl: "https://github.com/ashu1800/PRAgent/releases",
          };
        }
        case "app_download_and_install_update": {
          const out = channelSender(p.channel as ChannelRef);
          return (async () => {
            out.send({ event: "started", contentLength: 1000 });
            await sleep(80);
            out.send({ event: "progress", chunkLength: 500, downloaded: 500, total: 1000 });
            await sleep(80);
            out.send({ event: "progress", chunkLength: 500, downloaded: 1000, total: 1000 });
            out.send({ event: "finished" });
            out.end();
            return null;
          })();
        }
        case "app_relaunch":
          return null;

        // Plugins
        case "plugin:window|is_maximized":
          return false;
        case "plugin:opener|open_url":
          window.open(String(p.url ?? ""), "_blank", "noopener");
          return null;
        case "plugin:clipboard-manager|write_text":
          return navigator.clipboard?.writeText(String(p.text ?? "")).then(() => null);
        case "plugin:dialog|save":
          return null;
      }
      if (cmd.startsWith("plugin:window|")) return null;
      console.warn(`[mock-ipc] unhandled command: ${cmd}`, payload);
      return null;
    },
    { shouldMockEvents: true }
  );
}
