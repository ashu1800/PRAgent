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
  for (const piece of ["分析请求，", "决定先看文件。"]) {
    await sleep(60);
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

  mockWindows("main");
  mockIPC(
    (cmd, payload) => {
      probe.calls.push(cmd);
      const p = (payload ?? {}) as Record<string, any>;
      switch (cmd) {
        // Config / startup
        case "config_get_state":
          return buildConfig(theme);
        case "config_get_startup_options":
          return { cwd: MOCK_CWD, continueLatest: false, planMode: false };
        case "config_save_settings":
        case "config_save_models":
        case "config_save_auth_key":
        case "config_save_ui_prefs":
        case "auth_logout":
          return null;
        case "config_fetch_models":
          return buildConfig(theme).resolvedProviders[0].models;
        case "resources_list":
          return { skills: [], promptTemplates: [], agentsMdFiles: ["AGENTS.md"] };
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

        // Updater
        case "app_check_update": {
          const mockAvailable = new URLSearchParams(window.location.search).get("update") === "available";
          return {
            currentVersion: "0.1.0",
            available: mockAvailable,
            version: mockAvailable ? "0.2.0" : undefined,
            date: mockAvailable ? "2026-11-27T10:00:00Z" : undefined,
            notes: mockAvailable ? "- Added GitHub Releases auto-updater\n- Improved KV cache stability" : undefined,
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
