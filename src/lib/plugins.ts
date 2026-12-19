import { invoke } from "@tauri-apps/api/core";
import type { I18nKey } from "./i18n";

/**
 * 与 Rust 宿主共享的本地插件契约。目录和 .pragent-plugin 包只安装 plugin.json、
 * bundle.mjs 与清单声明的 ui.html。富面板在独立的沙箱 iframe 中运行。
 */
export interface PluginCommandInfo {
  id: string;
  title: string;
}

export interface PluginPromptInfo {
  id: string;
  title: string;
  text: string;
}

export interface PluginPanelFieldInfo {
  id: string;
  label: string;
}

export interface PluginPanelActionInfo {
  command: string;
  label: string;
}

export type PluginRuntime = "command" | "service";
export type PluginPanelPlacement = "workbench" | "tool-tab" | "chat-dock" | "settings";
export type PluginToolTabId = `plugin:${string}:${string}`;

export interface PluginToolInfo {
  name: string;
  title?: string;
  description: string;
  parameters: Record<string, unknown>;
  mutating?: boolean;
  scope?: "root" | "subagent" | "all";
}

export interface PluginAgentInfo {
  systemPrompt?: string;
  workerSystemPrompt?: string;
  beforeTurn?: boolean;
  requestContext?: boolean;
  afterStep?: boolean;
}

export interface PluginPanelInfo {
  id: string;
  title: string;
  text?: string;
  fields?: PluginPanelFieldInfo[];
  actions: PluginPanelActionInfo[];
  ui?: string;
  placement?: PluginPanelPlacement;
}

export type PluginConfigScalar = string | number | boolean;
export type PluginConfigValues = Record<string, PluginConfigScalar>;

export type PluginConfigField = {
  key: string;
  title: string;
  description?: string;
  renamedFrom?: string;
} & (
  | { type: "string"; default: string; minLength?: number; maxLength?: number }
  | { type: "number"; default: number; min?: number; max?: number }
  | { type: "boolean"; default: boolean }
  | { type: "enum"; default: string; options: string[] }
);

/** 修改插件配置：仅提交改动项，或整体重置为清单默认值。 */
export type PluginConfigChange =
  | { patch: PluginConfigValues }
  | { reset: true };

/** 插件服务更新配置后广播给界面的载荷。 */
export interface PluginConfigChangedEvent {
  pluginId: string;
  config: PluginConfigValues;
}

export interface PluginManifest {
  apiVersion: 1;
  id: string;
  name: string;
  version: string;
  description?: string;
  commands?: PluginCommandInfo[];
  prompts?: PluginPromptInfo[];
  panels?: PluginPanelInfo[];
  runtime?: PluginRuntime;
  tools?: PluginToolInfo[];
  agent?: PluginAgentInfo;
  /** 受控能力声明；省略表示旧版插件不限，空数组表示不授予任何受控能力。 */
  permissions?: string[];
  minHostVersion?: string;
  minSdkVersion?: string;
  configuration?: PluginConfigField[];
}

/** 同 ID 更高版本插件包的升级预览信息，由 `plugin_inspect` 回传。 */
export interface PluginUpgradeInfo {
  installedVersion: string;
  installedDigest: string;
  installedEnabled: boolean;
  /** 相对已安装版本新增的有效能力权限。 */
  addedPermissions: string[];
  /** 原版本显式声明权限，新版本改为未声明（旧版不受限模式）。 */
  legacyPermissions: boolean;
  /** 升级后必须停用并重新启用确认（新增有效权限或转为旧模式）。 */
  requiresReenable: boolean;
}

/** Manifest fields flattened into the inventory record returned by the host. */
export interface PluginInfo extends PluginManifest {
  /** First-party plugins ship with the app and cannot be uninstalled. */
  isBuiltin?: boolean;
  /** An installation predating the built-in plugin reused its reserved ID. */
  legacyBuiltinIdConflict?: boolean;
  developmentPath?: string;
  enabled: boolean;
  /** 安装内容的 SHA-256 摘要，确认安装或升级时必须传回。 */
  digest?: string;
  /** 仅同 ID 更高版本插件包的 `plugin_inspect` 结果携带。 */
  upgrade?: PluginUpgradeInfo;
  error?: string;
}

/** 宿主与插件协议中的受控能力名称，与协议方法名一致。 */
export const PLUGIN_CAPABILITY_LABEL_KEYS = {
  "session/info": "plugins.capability.sessionInfo",
  "session/messages": "plugins.capability.sessionMessages",
  "session/entries": "plugins.capability.sessionEntries",
  "session/plugin-log": "plugins.capability.sessionPluginLog",
  "session/plugin-append": "plugins.capability.sessionPluginAppend",
  "session/enqueue": "plugins.capability.sessionEnqueue",
  "sessions/loaded": "plugins.capability.sessionsLoaded",
  "llm/complete": "plugins.capability.llmComplete",
  "ui/publish": "plugins.capability.uiPublish",
  "settings/get": "plugins.capability.settingsGet",
  "settings/set": "plugins.capability.settingsSet",
  "workspace/read-text": "plugins.capability.workspaceReadText",
  "event/notify": "plugins.capability.eventNotify",
  "session.sendPrompt": "plugins.capability.sessionSendPrompt",
  "shell.setMainView": "plugins.capability.shellSetMainView",
  "shell.openSettings": "plugins.capability.shellOpenSettings",
  "shell.toast": "plugins.capability.shellToast",
} as const satisfies Record<string, I18nKey>;

export type PluginCapability = keyof typeof PLUGIN_CAPABILITY_LABEL_KEYS;

/** 由 iframe 父窗直接执行的受控宿主 bridge 方法。 */
const CONTROLLED_HOST_METHODS: readonly string[] = [
  "session.sendPrompt",
  "shell.setMainView",
  "shell.openSettings",
  "shell.toast",
];

/** 旧版插件（未声明 permissions）不受限；plugin.call、host.getInit 等基础 bridge 始终可用。 */
export function pluginAllowsHostMethod(
  plugin: Pick<PluginInfo, "permissions">,
  method: string
): boolean {
  if (!CONTROLLED_HOST_METHODS.includes(method)) return true;
  return plugin.permissions === undefined || plugin.permissions.includes(method);
}

export function pluginCapabilityLabel(
  capability: string,
  translate: (key: I18nKey) => string
): string {
  const key = PLUGIN_CAPABILITY_LABEL_KEYS[capability as PluginCapability];
  return key ? translate(key) : capability;
}

export function pluginPermissionSummaryText(
  plugin: Pick<PluginInfo, "permissions">,
  translate: (key: I18nKey, vars?: Record<string, string | number>) => string
): string {
  if (plugin.permissions === undefined) return translate("plugins.permissions.legacy");
  if (plugin.permissions.length === 0) return translate("plugins.permissions.none");
  return plugin.permissions
    .map((capability) => pluginCapabilityLabel(capability, translate))
    .join(translate("plugins.permissions.listSeparator"));
}

export function pluginMinHostVersionLabel(
  plugin: Pick<PluginInfo, "minHostVersion">,
  translate: (key: I18nKey, vars?: Record<string, string | number>) => string
): string | null {
  return plugin.minHostVersion
    ? translate("plugins.permissions.minHostVersion", { version: plugin.minHostVersion })
    : null;
}

export const BUILTIN_TIMELINE_PLUGIN_ID = "pragent.timeline";
export const BUILTIN_PROGRESS_RULES_PLUGIN_ID = "pragent.progress-rules";
const BUILTIN_PLUGIN_STATE_KEY = "pragent-builtin-plugin-state";

const TIMELINE_CAPABILITIES: PluginCapability[] = [
  "session/info",
  "session/messages",
  "session/entries",
  "session/plugin-log",
  "session/plugin-append",
  "session/enqueue",
  "sessions/loaded",
  "llm/complete",
  "ui/publish",
  "settings/get",
  "settings/set",
  "workspace/read-text",
  "event/notify",
  "session.sendPrompt",
  "shell.setMainView",
  "shell.toast",
];
const PROGRESS_RULES_CAPABILITIES: PluginCapability[] = [
  "settings/get",
  "settings/set",
  "event/notify",
];

export const BUILTIN_PLUGINS: PluginInfo[] = [
  {
    apiVersion: 1,
    id: BUILTIN_TIMELINE_PLUGIN_ID,
    name: "Timeline",
    version: "2.0.0",
    description: "PRAgent's task trees, annotations, and progress reports SDK plugin.",
    runtime: "service",
    isBuiltin: true,
    enabled: true,
    permissions: TIMELINE_CAPABILITIES,
    panels: [
      { id: "timeline", title: "Timeline", actions: [], placement: "tool-tab", ui: "ui.html" },
      { id: "dock", title: "Task dock", actions: [], placement: "chat-dock", ui: "ui.html" },
      { id: "settings", title: "Timeline settings", actions: [], placement: "settings", ui: "ui.html" },
    ],
  },
  {
    apiVersion: 1,
    id: BUILTIN_PROGRESS_RULES_PLUGIN_ID,
    name: "Progress rules",
    version: "2.0.0",
    description: "PRAgent's built-in progress discipline rules as an SDK service plugin.",
    runtime: "service",
    isBuiltin: true,
    enabled: true,
    permissions: PROGRESS_RULES_CAPABILITIES,
    agent: { requestContext: true, afterStep: true },
    panels: [
      { id: "settings", title: "Progress rules", actions: [], placement: "settings", ui: "ui.html" },
    ],
  },
];

export function isBuiltinPluginId(id: string): boolean {
  return BUILTIN_PLUGINS.some((plugin) => plugin.id === id);
}

export function pluginToolTabId(pluginId: string, panelId: string): PluginToolTabId {
  return `plugin:${pluginId}:${panelId}`;
}

export function parsePluginToolTabId(value: string): { pluginId: string; panelId: string } | null {
  if (!value.startsWith("plugin:")) return null;
  const rest = value.slice("plugin:".length);
  const separator = rest.indexOf(":");
  if (separator <= 0 || separator === rest.length - 1 || rest.indexOf(":", separator + 1) !== -1) {
    return null;
  }
  return { pluginId: rest.slice(0, separator), panelId: rest.slice(separator + 1) };
}

export function isPluginToolTabId(value: string): value is PluginToolTabId {
  return parsePluginToolTabId(value) !== null;
}

export const TIMELINE_TOOL_TAB_ID = pluginToolTabId(BUILTIN_TIMELINE_PLUGIN_ID, "timeline");

export interface PluginToolTabInfo {
  id: PluginToolTabId;
  plugin: PluginInfo;
  panel: PluginPanelInfo;
}

export function listPluginToolTabs(plugins: readonly PluginInfo[]): PluginToolTabInfo[] {
  return plugins.flatMap((plugin) => {
    if (!plugin.enabled || plugin.error) return [];
    return (plugin.panels ?? [])
      .filter((panel) => panel.ui === "ui.html" && panel.placement === "tool-tab")
      .map((panel) => ({ id: pluginToolTabId(plugin.id, panel.id), plugin, panel }));
  });
}

export function pluginToolTabIdForPanel(
  plugin: PluginInfo,
  panel: PluginPanelInfo
): PluginToolTabId | null {
  const own = panel.ui === "ui.html" && panel.placement === "tool-tab";
  const target = own
    ? panel
    : (plugin.panels ?? []).find((item) => item.ui === "ui.html" && item.placement === "tool-tab");
  return target ? pluginToolTabId(plugin.id, target.id) : null;
}

export function pluginToolTabLabel(
  plugin: PluginInfo,
  panel: PluginPanelInfo,
  translate: (key: "plugins.timelineTabTitle") => string
): string {
  const key = builtinPluginKey(plugin);
  return key === "timeline" && panel.id === "timeline" ? translate("plugins.timelineTabTitle") : panel.title;
}

export type BuiltinPluginKey = "timeline" | "progressRules";

export function builtinPluginKey(plugin: PluginInfo): BuiltinPluginKey | null {
  if (!plugin.isBuiltin) return null;
  if (plugin.id === BUILTIN_TIMELINE_PLUGIN_ID) return "timeline";
  if (plugin.id === BUILTIN_PROGRESS_RULES_PLUGIN_ID) return "progressRules";
  return null;
}

function readBuiltinState(): Record<string, boolean> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(BUILTIN_PLUGIN_STATE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean")
    );
  } catch {
    return {};
  }
}

export function listBuiltinPlugins(): PluginInfo[] {
  const state = readBuiltinState();
  return BUILTIN_PLUGINS.map((plugin) => ({
    ...plugin,
    enabled: state[plugin.id] ?? plugin.enabled,
  }));
}

export function mergeBuiltinPlugins(inventory: PluginInfo[]): PluginInfo[] {
  const merged = inventory.map((plugin) => {
    const canonical = BUILTIN_PLUGINS.find((item) => item.id === plugin.id);
    if (!canonical) return plugin;
    if (!plugin.isBuiltin) return { ...plugin, legacyBuiltinIdConflict: true };
    // Built-in UI panels are host-owned: ignore stale manifest panels returned by an
    // older backend until it refreshes its copy.
    if (!canonical.panels) return plugin;
    return {
      ...plugin,
      panels: canonical.panels,
      ...(plugin.permissions === undefined && canonical.permissions
        ? { permissions: canonical.permissions }
        : {}),
    };
  });
  const missing = listBuiltinPlugins().filter(
    (plugin) => !inventory.some((item) => item.id === plugin.id)
  );
  return [...missing, ...merged];
}

export function setBuiltinPluginEnabled(id: string, enabled: boolean): PluginInfo {
  const plugin = BUILTIN_PLUGINS.find((item) => item.id === id);
  if (!plugin) throw new Error(`Unknown built-in plugin: ${id}`);
  const state = readBuiltinState();
  state[id] = enabled;
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(BUILTIN_PLUGIN_STATE_KEY, JSON.stringify(state));
  }
  return { ...plugin, enabled };
}

export type PluginRuntimeState = "idle" | "running" | "backoff";
export type PluginRuntimeErrorCategory =
  | "start"
  | "exited"
  | "protocol"
  | "transport"
  | "timeout"
  | "request";

/** 宿主内存中的插件运行诊断；不含原始 stderr 或调用参数。 */
export interface PluginRuntimeStatus {
  state: PluginRuntimeState;
  inFlight: number;
  lastDurationMs: number | null;
  restartCount: number;
  /** Unix 毫秒。 */
  lastRestartAt: number | null;
  /** 距离允许重试的毫秒数；backoff 到期后按需恢复。 */
  retryAfterMs: number;
  lastError: PluginRuntimeErrorCategory | null;
}

/** Result of one plugin command invocation. All fields are optional. */
export interface PluginInvokeResult {
  message?: string;
  prompt?: string;
  data?: unknown;
  /** 明确链接的开发插件 stderr，最多 4 KiB。 */
  debugLog?: string;
  debugError?: string;
}

export interface PluginInvocation {
  pluginId: string;
  pluginName: string;
  command: string;
  /** Session that was active when the command ran; used to guard prompt insertion. */
  sessionId?: string;
  result: PluginInvokeResult;
}

/** Composer syntax for an executable plugin command. */
export function pluginCommandSyntax(pluginId: string, commandId: string): string {
  return `/plugin:${pluginId}:${commandId}`;
}

/** Composer syntax for a plugin prompt template (resolved by the normal prompt path). */
export function pluginPromptSyntax(pluginId: string, promptId: string): string {
  return `/plugin:${pluginId}:prompt:${promptId}`;
}

/** True when the text is a plugin prompt template, which must not be intercepted as a command. */
export function isPluginPromptInvocation(text: string): boolean {
  return /^\/plugin:[^:\s]+:prompt:[^:\s]+(?:\s|$)/u.test(text);
}

export const pluginApi = {
  inspect(source: string): Promise<PluginInfo> {
    return invoke<PluginInfo>("plugin_inspect", { source });
  },
  install(source: string, expectedDigest: string): Promise<PluginInfo> {
    return invoke<PluginInfo>("plugin_install", { source, expectedDigest });
  },
  update(
    source: string,
    expectedDigest: string,
    installedDigest: string,
    expectedEnabled: boolean
  ): Promise<PluginInfo> {
    return invoke<PluginInfo>("plugin_update", {
      source,
      expectedDigest,
      installedDigest,
      expectedEnabled,
    });
  },
  linkDevelopment(source: string, expectedDigest: string): Promise<PluginInfo> {
    return invoke<PluginInfo>("plugin_link_development", { source, expectedDigest });
  },
  listDevelopment(): Promise<PluginInfo[]> {
    return invoke<PluginInfo[]>("plugin_list_development");
  },
  list(): Promise<PluginInfo[]> {
    return invoke<PluginInfo[]>("plugin_list");
  },
  setEnabled(id: string, enabled: boolean): Promise<PluginInfo> {
    return invoke<PluginInfo>("plugin_set_enabled", { id, enabled });
  },
  uninstall(id: string): Promise<void> {
    return invoke<void>("plugin_uninstall", { id });
  },
  configGet(id: string): Promise<PluginConfigValues> {
    return invoke<PluginConfigValues>("plugin_config_get", { id });
  },
  configSet(id: string, change: PluginConfigChange): Promise<PluginConfigValues> {
    return invoke<PluginConfigValues>("plugin_config_set", { id, change });
  },
  invoke(
    id: string,
    command: string,
    args: string,
    inputs: Record<string, string>,
    sessionId?: string
  ): Promise<PluginInvokeResult> {
    return invoke<PluginInvokeResult>("plugin_invoke", { id, command, args, inputs, sessionId });
  },
  uiState(pluginId: string, panelId: string, sessionId?: string): Promise<unknown> {
    return invoke<unknown>("plugin_ui_state", { pluginId, panelId, sessionId });
  },
  uiCall(
    pluginId: string,
    sessionId: string,
    method: string,
    params: unknown
  ): Promise<unknown> {
    return invoke<unknown>("plugin_ui_call", { pluginId, sessionId, method, params });
  },
  runtimeStatus(id: string): Promise<PluginRuntimeStatus> {
    return invoke<PluginRuntimeStatus>("plugin_runtime_status", { id });
  },
  restartService(id: string): Promise<PluginRuntimeStatus> {
    return invoke<PluginRuntimeStatus>("plugin_service_restart", { id });
  },
};
