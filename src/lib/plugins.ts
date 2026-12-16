import { invoke } from "@tauri-apps/api/core";

/**
 * Local plugin contract shared with the Rust host.
 *
 * A plugin is a local directory containing `plugin.json` (manifest) and `bundle.mjs`
 * (Node.js entry). The host only copies those two files; the frontend never injects
 * third-party DOM or scripts and only renders plain text returned over IPC.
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
}

/** Manifest fields flattened into the inventory record returned by the host. */
export interface PluginInfo extends PluginManifest {
  /** First-party plugins ship with the app and cannot be uninstalled. */
  isBuiltin?: boolean;
  /** An installation predating the built-in plugin reused its reserved ID. */
  legacyBuiltinIdConflict?: boolean;
  developmentPath?: string;
  enabled: boolean;
  /** sha256 of the install source; required by `plugin_install`. */
  digest?: string;
  error?: string;
}

export const BUILTIN_TIMELINE_PLUGIN_ID = "pragent.timeline";
export const BUILTIN_PROGRESS_RULES_PLUGIN_ID = "pragent.progress-rules";
const BUILTIN_PLUGIN_STATE_KEY = "pragent-builtin-plugin-state";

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
    return { ...plugin, panels: canonical.panels };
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
};
