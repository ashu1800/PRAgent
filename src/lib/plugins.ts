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

export interface PluginPanelInfo {
  id: string;
  title: string;
  text?: string;
  fields?: PluginPanelFieldInfo[];
  actions: PluginPanelActionInfo[];
  /** Host-rendered panel supplied by a first-party plugin. */
  builtinPanel?: "timeline";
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
}

/** Manifest fields flattened into the inventory record returned by the host. */
export interface PluginInfo extends PluginManifest {
  /** First-party panels are rendered by the host and have no Node bundle. */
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
const BUILTIN_PLUGIN_STATE_KEY = "pragent-builtin-plugin-state";

export const BUILTIN_PLUGINS: PluginInfo[] = [
  {
    apiVersion: 1,
    id: BUILTIN_TIMELINE_PLUGIN_ID,
    name: "Timeline",
    version: "1.0.0",
    description: "PRAgent's built-in task trees, annotations, and progress reports.",
    isBuiltin: true,
    enabled: true,
    panels: [{ id: "timeline", title: "Timeline", actions: [], builtinPanel: "timeline" }],
  },
];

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
  const legacyConflict = inventory.find((plugin) => plugin.id === BUILTIN_TIMELINE_PLUGIN_ID);
  if (legacyConflict) {
    return [
      { ...legacyConflict, legacyBuiltinIdConflict: true },
      ...inventory.filter((plugin) => plugin.id !== BUILTIN_TIMELINE_PLUGIN_ID),
    ];
  }
  return [...listBuiltinPlugins(), ...inventory];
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
    inputs: Record<string, string>
  ): Promise<PluginInvokeResult> {
    return invoke<PluginInvokeResult>("plugin_invoke", { id, command, args, inputs });
  },
};
