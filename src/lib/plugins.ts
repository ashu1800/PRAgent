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
  developmentPath?: string;
  enabled: boolean;
  /** sha256 of the install source; required by `plugin_install`. */
  digest?: string;
  error?: string;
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
