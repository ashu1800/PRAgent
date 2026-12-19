// Deterministic fixtures for browser-only UI work (VITE_MOCK_IPC=1).
// Timestamps are fixed so screenshots stay byte-stable between runs.
import type {
  ConfigBundle,
  ContextStats,
  ProviderConfig,
  DisplayEntry,
  FileTreeNode,
  GitWorkspaceDiff,
  SessionLoadedState,
  SessionSummary,
  TodoItem,
  UiPreferences,
} from "@/types/ipc";

export const MOCK_CWD = "E:/demo/pragent-sample";
export const MOCK_PROVIDER = "mock";
export const MOCK_MODEL = "mock-sonnet";
const BASE_TIME = Date.parse("2026-11-27T02:00:00Z");

export type MockScenario = "session" | "empty" | "long";
export type MockTheme = "light" | "dark";

export function readMockParams(): { scenario: MockScenario; theme: MockTheme } {
  const q = new URLSearchParams(window.location.search);
  const scenario = q.get("scenario");
  return {
    scenario: scenario === "empty" || scenario === "long" ? scenario : "session",
    theme: q.get("theme") === "light" ? "light" : "dark",
  };
}

const at = (offsetSec: number) => BASE_TIME + offsetSec * 1000;
const iso = (offsetSec: number) => new Date(at(offsetSec)).toISOString();

function assistant(id: string, t: number, content: any[], usageTokens = 1200): DisplayEntry {
  return {
    kind: "message",
    id,
    timestamp: iso(t),
    message: {
      role: "assistant",
      content,
      api: "anthropic-messages",
      provider: MOCK_PROVIDER,
      model: MOCK_MODEL,
      usage: { input: usageTokens, output: 320, cacheRead: 9000, cacheWrite: 0, totalTokens: usageTokens + 9320, durationMs: 4200, ttftMs: 640 },
      stopReason: "stop",
      timestamp: at(t),
    },
  };
}

function user(id: string, t: number, text: string): DisplayEntry {
  return { kind: "message", id, timestamp: iso(t), message: { role: "user", content: [{ type: "text", text }], timestamp: at(t) } };
}

function toolResult(id: string, t: number, toolCallId: string, toolName: string, text: string, details?: any): DisplayEntry {
  return {
    kind: "message",
    id,
    timestamp: iso(t),
    message: { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError: false, details, timestamp: at(t) },
  };
}

const EDIT_HUNKS = [
  {
    oldStart: 12,
    oldLines: 6,
    newStart: 12,
    newLines: 8,
    lines: [
      { kind: "context" as const, oldLine: 12, newLine: 12, content: "export function formatDuration(ms: number): string {" },
      { kind: "del" as const, oldLine: 13, content: "  if (ms < 1000) return ms + \"ms\";" },
      { kind: "add" as const, newLine: 13, content: "  if (!Number.isFinite(ms) || ms < 0) return \"—\";" },
      { kind: "add" as const, newLine: 14, content: "  if (ms < 1000) return `${Math.round(ms)}ms`;" },
      { kind: "context" as const, oldLine: 14, newLine: 15, content: "  const s = ms / 1000;" },
      { kind: "del" as const, oldLine: 15, content: "  return s.toFixed(1) + \"s\";" },
      { kind: "add" as const, newLine: 16, content: "  if (s < 60) return `${s.toFixed(1)}s`;" },
      { kind: "add" as const, newLine: 17, content: "  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;" },
      { kind: "context" as const, oldLine: 16, newLine: 18, content: "}" },
    ],
  },
];

export const LANDSCAPE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAFAAAAAwCAIAAAAJh2qgAAAAU0lEQVR4nO3PAQkAIBDAQMPZzxT2NIawP1iA3drnjmp9PwAGBgYGBgYeE3A94HrA9YDrAdcDrgdcD7gecD3gesD1gOsB1wOuB1wPuB5wPeB6wPUeahQJS92qcTEAAAAASUVORK5CYII=";
export const PORTRAIT_PNG = "iVBORw0KGgoAAAANSUhEUgAAADAAAABACAIAAADTQmMRAAAATUlEQVR4nO3OQQ0AIAwAselBDj7xiAuOR5MK6Jy9vjL5QEhISKgeCAkJCdUDISEhoXogJCQkVA+EhISE6oGQkJBQPRASEhKqB0JCQo9dknbsxJ+DfkUAAAAASUVORK5CYII=";

function sessionEntries(): DisplayEntry[] {
  if (new URLSearchParams(window.location.search).has("fileReference")) {
    return [
      user("u1", 0, '请阅读 @"docs/开发需求.md" 并制定开发方案。'),
      assistant("a1", 2, [{ type: "text", text: "已阅读开发需求文档。" }]),
    ];
  }
  if (new URLSearchParams(window.location.search).has("downloadsLink")) {
    return [
      user("u1", 0, "部署完成后把初始密码发给我"),
      assistant("a1", 2, [
        {
          type: "text",
          text: "初始密码文件已保存到 `下载\\TelBot-首次登录密码.txt`，传输校验通过。",
        },
      ]),
    ];
  }
  if (new URLSearchParams(window.location.search).has("chatImages")) {
    return [
      user("u1", 0, "查看图片"),
      assistant("a1", 1, [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "shots.png" } }]),
      { kind: "message", id: "r1", timestamp: iso(2), message: {
        role: "toolResult", toolCallId: "c1", toolName: "read", timestamp: at(2), isError: false,
        content: [
          { type: "image", data: "", mimeType: "image/png" },
          { type: "text", text: "第二张" },
          { type: "image", data: "", mimeType: "image/png" },
        ],
      } },
      assistant("a2", 3, [{ type: "text", text: [
        "![工作区图片](./preview.png)",
        `![内嵌图片](data:image/png;base64,${PORTRAIT_PNG})`,
        "[![外链图片](https://example.org/example.png)](https://example.org)",
        `![矢量图](data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"><rect width="32" height="24" fill="blue"/></svg>')})`,
        "![缺失图片](missing.png)",
      ].join("\n\n") }]),
    ];
  }
  const lineLinks = new URLSearchParams(window.location.search).get("lineLinks");
  return [
    user("u1", 0, "`formatDuration` 处理负数和超过一分钟的时长都不对，帮我修一下并补测试。"),
    assistant("a1", 4, [
      { type: "thinking", thinking: "先读实现，再看现有测试覆盖了哪些分支。" },
      { type: "text", text: lineLinks === "long" ? "[查看第 120–220 行](src/lib/format.ts#L120-L220)"
        : lineLinks !== null ? "[查看第 2–3 行](src/lib/format.ts#L2-L3) · [定位第 2 行](src/lib/format.ts:2)"
        : "我先看一下现在的实现。" },
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "src/lib/format.ts" } },
    ]),
    toolResult("r1", 5, "c1", "read", "export function formatDuration(ms: number): string {\n  if (ms < 1000) return ms + \"ms\";\n  const s = ms / 1000;\n  return s.toFixed(1) + \"s\";\n}", { path: "src/lib/format.ts", totalLines: 18 }),
    assistant("a2", 9, [
      { type: "text", text: "问题有两处：负数和 `NaN` 会原样输出，超过 60 秒仍然按秒显示。改成下面这样：" },
      { type: "toolCall", id: "c2", name: "edit", arguments: { path: "src/lib/format.ts" } },
    ]),
    toolResult("r2", 10, "c2", "edit", "Applied 1 edit to src/lib/format.ts", {
      path: "src/lib/format.ts",
      hunks: EDIT_HUNKS,
      addedLines: 4,
      removedLines: 2,
      firstChangedLine: 13,
      fileRewindId: new URLSearchParams(window.location.search).has("rewind") ? "mock-rewind-id" : undefined,
    }),
    assistant("a3", 12, [{ type: "toolCall", id: "c3", name: "bash", arguments: { command: "pnpm test" } }]),
    toolResult("r3", 18, "c3", "bash", "▶ formatDuration\n  ✔ handles negative input (0.4ms)\n  ✔ formats minutes (0.2ms)\n✔ 42 tests passed", {
      exitCode: 0,
      durationMs: 5800,
    }),
    assistant("a4", 22, [
      {
        type: "text",
        text:
          "修好了，测试全部通过。\n\n- 负数、`NaN`、`Infinity` 统一显示为 `—`\n- 60 秒以上显示为 `1m 5s` 这种格式\n\n```ts\nformatDuration(65_000) // \"1m 5s\"\n```\n\n| 修复 | 文件 |\n| --- | --- |\n| **boundaryGuard**：`NaN`、`Infinity` 与负数统一返回 `—`，避免界面出现无效计时 | `src/lib/format.ts` |\n| **minuteFormatting**：超过 `60s` 自动切换为 `Xm Ys` 分钟分段格式 | `src/lib/format.ts`、`tests/format.test.ts` |",
      },
    ]),
  ];
}

function longEntries(turns = 160): DisplayEntry[] {
  const out: DisplayEntry[] = [];
  for (let i = 0; i < turns; i++) {
    out.push(user(`lu${i}`, i * 20, `第 ${i + 1} 轮：检查 module-${i}.ts 的导出。`));
    out.push(
      assistant(`la${i}`, i * 20 + 6, [
        { type: "toolCall", id: `lc${i}`, name: "read", arguments: { path: `src/module-${i}.ts` } },
      ])
    );
    out.push(toolResult(`lr${i}`, i * 20 + 7, `lc${i}`, "read", `export const value${i} = ${i};`, { path: `src/module-${i}.ts` }));
    out.push(assistant(`lb${i}`, i * 20 + 10, [{ type: "text", text: `module-${i}.ts 只导出了 \`value${i}\`，没有问题。` }]));
  }
  return out;
}

export function contextStats(entries: number): ContextStats {
  const messagesTokens = Math.min(180_000, 1800 + entries * 950);
  return {
    estimatedTokens: messagesTokens + 16_000,
    contextWindow: 200_000,
    usageRatio: (messagesTokens + 16_000) / 200_000,
    compactionCount: 0,
    systemTokens: 16_000,
    systemPromptTokens: 6_400,
    toolsTokens: 9_600,
    messagesTokens,
    uncachedInputTokens: 1_200,
    cacheReadTokens: 9_000,
    cacheWriteTokens: 0,
    outputTokens: 320,
  };
}

export function buildSession(scenario: MockScenario): SessionLoadedState {
  let linearEntries = scenario === "empty" ? [] : scenario === "long" ? longEntries() : sessionEntries();
  let todoList: TodoItem[] | undefined;
  if (new URLSearchParams(window.location.search).get("todo") === "sample" && scenario !== "empty") {
    const todos: TodoItem[] = [
      { id: "inspect", content: "梳理现有对话与停靠条布局", status: "completed" },
      { id: "edit", content: "实现内置 todoList 停靠条与工具卡片", status: "in_progress" },
      { id: "verify", content: "补充测试并运行验证", status: "pending" },
    ];
    todoList = todos;
    const args = { todos };
    linearEntries = [
      ...linearEntries,
      assistant("todo-a1", 24, [
        { type: "toolCall", id: "todo-c1", name: "todo_write", arguments: args },
      ]),
      toolResult("todo-r1", 25, "todo-c1", "todo_write", JSON.stringify({ todos }), {
        todoList: { todos },
      }),
      assistant("todo-a2", 26, [{ type: "text", text: "待办清单已更新。" }]),
    ];
  }
  return {
    sessionId: `mock-${scenario}`,
    sessionPath: `${MOCK_CWD}/.pragent/sessions/mock-${scenario}.jsonl`,
    cwd: MOCK_CWD,
    name:
      scenario === "empty" || new URLSearchParams(window.location.search).has("fileReference")
        ? undefined
        : scenario === "long"
          ? "长会话压力测试"
          : "修复 formatDuration",
    activeLeafId: linearEntries.length ? linearEntries[linearEntries.length - 1].id : null,
    activeProvider: MOCK_PROVIDER,
    activeModelId: MOCK_MODEL,
    thinkingLevel: "medium",
    planMode: false,
    goalState: null,
    ...(todoList ? { todoList } : {}),
    timelineView: {
      trees: [],
      annotations: [],
      activeTreeId: null,
      reports: [],
      error: null,
    },
    teamView: {
      enabled: true,
      tasks: [],
    },
    linearEntries,
    totalEntries: linearEntries.length,
    contextStats: contextStats(linearEntries.length),
  };
}

export function buildSessionList(scenario: MockScenario): SessionSummary[] {
  const names = ["修复 formatDuration", "长会话压力测试", "重构侧边栏分组", "排查终端乱码", "补充 IPC 单测"];
  const fileReference = new URLSearchParams(window.location.search).has("fileReference");
  const fileReferenceTitle = '请阅读 @"docs/开发需求.md" 并制定开发方案。';
  return names.map((name, i) => ({
    sessionId: i === 0 ? `mock-${scenario === "long" ? "long" : "session"}` : `mock-other-${i}`,
    sessionPath: `${MOCK_CWD}/.pragent/sessions/${i === 0 ? `mock-${scenario === "long" ? "long" : "session"}` : `mock-other-${i}`}.jsonl`,
    cwd: i < 3 ? MOCK_CWD : "E:/demo/another-repo",
    name: fileReference && i === 0 ? undefined : name,
    previewText: fileReference && i === 0 ? fileReferenceTitle : name,
    updatedAt: iso(-i * 3600),
    entryCount: 8 + i,
    hasUserMessage: true,
  }));
}

export function buildConfig(theme: MockTheme): ConfigBundle {
  const uiPrefs: UiPreferences = {
    locale: "zh-CN",
    theme,
    fontSize: 14,
    sidebarCollapsed: false,
    sidebarWidth: 288,
    groupToolCalls: true,
    lastCwd: MOCK_CWD,
    recentCwds: [MOCK_CWD, "E:/demo/another-repo"],
  };
  const settings = { defaultProvider: MOCK_PROVIDER, defaultModel: MOCK_MODEL, defaultThinkingLevel: "medium" as const, permissionMode: "confirm" as const };
  const providers: Record<string, ProviderConfig> = {
    [MOCK_PROVIDER]: {
      name: "Mock",
      baseUrl: "https://example.invalid",
      api: "anthropic-messages",
      models: [{
        id: MOCK_MODEL,
        name: "Mock Sonnet",
        reasoning: true,
        compactionKeepRecentTokens: 6400,
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        reasoningLevels: [
          { level: "low", apiValue: "minimal" },
          { level: "high", apiValue: "high" },
        ],
      }],
    },
  };
  if (new URLSearchParams(window.location.search).has("multiProviders")) {
    providers["alpha-provider"] = {
      name: "Alpha Provider",
      baseUrl: "https://alpha.example/v1",
      api: "anthropic-messages",
      models: [],
    };
    providers["beta-provider"] = {
      name: "Beta Provider",
      baseUrl: "https://beta.example/v1",
      api: "anthropic-messages",
      disabled: true,
      models: [],
    };
  }
  return {
    agentDir: "C:/Users/demo/.pragent",
    globalSettings: settings,
    effectiveSettings: settings,
    modelsConfig: {
      providers,
    },
    resolvedProviders: [
      {
        id: MOCK_PROVIDER,
        name: "Mock",
        baseUrl: "https://example.invalid",
        api: "anthropic-messages",
        isBuiltin: true,
        models: [
          {
            id: MOCK_MODEL,
            name: "Mock Sonnet",
            provider: MOCK_PROVIDER,
            api: "anthropic-messages",
            baseUrl: "https://example.invalid",
            reasoning: true,
            supportsImage: true,
            contextWindow: 200_000,
            maxTokens: 32_000,
            headers: {},
          },
        ],
      },
    ],
    authStatuses: [{ provider: MOCK_PROVIDER, configured: true, source: "mock" }],
    webSearchStatuses: [],
    uiPrefs,
  };
}

export const FILE_TREE: FileTreeNode[] = [
  {
    name: "src",
    relPath: "src",
    isDir: true,
    children: [
      { name: "lib", relPath: "src/lib", isDir: true, children: [{ name: "format.ts", relPath: "src/lib/format.ts", isDir: false, size: 512 }] },
      { name: "main.ts", relPath: "src/main.ts", isDir: false, size: 230 },
    ],
  },
  { name: "tests", relPath: "tests", isDir: true, children: [{ name: "format.test.ts", relPath: "tests/format.test.ts", isDir: false, size: 880 }] },
  { name: "package.json", relPath: "package.json", isDir: false, size: 640 },
  { name: "README.md", relPath: "README.md", isDir: false, size: 1200 },
];

const FORMAT_DIFF = { path: "src/lib/format.ts", status: "M", addedLines: 4, removedLines: 2, hunks: EDIT_HUNKS };

export const GIT_DIFF: GitWorkspaceDiff = {
  isGitRepo: true,
  branch: "fix/format-duration",
  files: [FORMAT_DIFF],
  staged: [],
  unstaged: [FORMAT_DIFF],
};
