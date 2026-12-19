import { create } from "zustand";
import {
  listBuiltinPlugins,
  mergeBuiltinPlugins,
  pluginApi,
  setBuiltinPluginEnabled,
  type PluginInfo,
  type PluginInvocation,
} from "@/lib/plugins";
import { useConfigStore } from "@/stores/useConfigStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";

interface PluginStoreState {
  plugins: PluginInfo[];
  loading: boolean;
  /** True after the first successful inventory read; failed reads stay false so we retry. */
  loaded: boolean;
  error: string | null;
  results: ReadonlyMap<string | undefined, PluginInvocation>;

  refresh: () => Promise<void>;
  refreshDevelopment: () => Promise<void>;
  ensureLoaded: () => Promise<void>;
  inspect: (source: string) => Promise<PluginInfo>;
  install: (source: string, expectedDigest: string) => Promise<PluginInfo>;
  update: (
    source: string,
    expectedDigest: string,
    installedDigest: string,
    expectedEnabled: boolean
  ) => Promise<PluginInfo>;
  linkDevelopment: (source: string, expectedDigest: string) => Promise<PluginInfo>;
  setEnabled: (id: string, enabled: boolean) => Promise<PluginInfo>;
  uninstall: (id: string) => Promise<void>;
  invoke: (
    id: string,
    command: string,
    args: string,
    inputs: Record<string, string>,
    sessionId?: string
  ) => Promise<PluginInvocation | null>;
  clearResult: (sessionId?: string) => void;
}

let refreshSeq = 0;
let refreshPromise: Promise<void> | null = null;
let refreshingDevelopment = false;
const MAX_RESULT_SCOPES = 16;
const activation = new Map<string, object>();

function discardResults(results: PluginStoreState["results"], id: string) {
  activation.delete(id);
  return new Map([...results].filter(([, result]) => result.pluginId !== id));
}

/** Mutations win over any list read that was already in flight. */
function invalidateRefresh(): void {
  refreshSeq += 1;
}

function upsert(plugins: PluginInfo[], next: PluginInfo): PluginInfo[] {
  const index = plugins.findIndex((plugin) => plugin.id === next.id);
  if (index === -1) return [...plugins, next].sort((a, b) => a.name.localeCompare(b.name));
  const copy = plugins.slice();
  copy[index] = next;
  return copy;
}

function developmentPromptKey(plugins: PluginInfo[]): string {
  return JSON.stringify(
    plugins
      .filter((plugin) => plugin.developmentPath && plugin.enabled && !plugin.error && plugin.prompts?.length)
      .map((plugin) => [plugin.id, plugin.developmentPath, plugin.prompts])
  );
}

function reconcileInventory(previous: PluginStoreState, inventory: PluginInfo[]) {
  const byId = new Map(previous.plugins.map((plugin) => [plugin.id, plugin]));
  const plugins = inventory
    .map((plugin) => {
      const prior = byId.get(plugin.id);
      // Development inventory has no digest. Keep the current object on an identical manifest,
      // which preserves a completed call's debugError while a rebuild is being picked up.
      if (
        prior && plugin.developmentPath &&
        prior.developmentPath === plugin.developmentPath &&
        prior.enabled === plugin.enabled &&
        prior.error === plugin.error &&
        JSON.stringify(prior.commands) === JSON.stringify(plugin.commands) &&
        JSON.stringify(prior.prompts) === JSON.stringify(plugin.prompts) &&
        JSON.stringify(prior.panels) === JSON.stringify(plugin.panels) &&
        prior.name === plugin.name && prior.version === plugin.version && prior.description === plugin.description
      ) return prior;
      return plugin;
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

  const nextById = new Map(plugins.map((plugin) => [plugin.id, plugin]));
  let results = previous.results;
  for (const plugin of previous.plugins) {
    if (!plugin.enabled) continue;
    const next = nextById.get(plugin.id);
    if (
      !next?.enabled || next.developmentPath !== plugin.developmentPath ||
      (!plugin.developmentPath && next.digest !== plugin.digest)
    ) results = discardResults(results, plugin.id);
  }

  const changed = plugins.length !== previous.plugins.length ||
    plugins.some((plugin, index) => plugin !== previous.plugins[index]);
  return { plugins: changed ? plugins : previous.plugins, results };
}

/** 插件提示模板由资源系统统一提供。 */
async function refreshPromptResources(): Promise<void> {
  const cwd = useWorkspaceStore.getState().cwd;
  if (!cwd) return;
  try {
    await useConfigStore.getState().refreshResources(cwd);
  } catch {
    // A stale prompt list must not turn a successful install/toggle into a failure.
  }
}

export const usePluginStore = create<PluginStoreState>((set, get) => ({
  plugins: listBuiltinPlugins(),
  loading: false,
  loaded: false,
  error: null,
  results: new Map(),

  async refresh() {
    const seq = ++refreshSeq;
    set({ loading: true, error: null });
    const run = (async () => {
      try {
        const plugins = await pluginApi.list();
        if (seq !== refreshSeq) return;
        const previous = get();
        const linkedIds = new Set(previous.plugins.filter((plugin) => plugin.developmentPath).map((plugin) => plugin.id));
        const inventory = reconcileInventory(previous, mergeBuiltinPlugins(plugins).map((plugin) => {
          const prior = previous.plugins.find((item) => item.id === plugin.id);
          if (linkedIds.has(plugin.id) && prior?.developmentPath) {
            return {
              ...plugin,
              developmentPath: prior.developmentPath,
              error: prior.error,
              commands: prior.commands,
              prompts: prior.prompts,
              panels: prior.panels,
              name: prior.name,
              version: prior.version,
              description: prior.description,
            };
          }
          return plugin;
        }));
        set({ ...inventory, loaded: true, loading: false });
        if (developmentPromptKey(previous.plugins) !== developmentPromptKey(inventory.plugins)) {
          await refreshPromptResources();
        }
      } catch (e) {
        if (seq !== refreshSeq) return;
        set({ loading: false, error: String(e) });
      }
    })();
    refreshPromise = run;
    try {
      await run;
    } finally {
      if (refreshPromise === run) refreshPromise = null;
    }
  },

  async refreshDevelopment() {
    if (refreshPromise || refreshingDevelopment || !get().plugins.some((plugin) => plugin.developmentPath)) return;
    const seq = refreshSeq;
    refreshingDevelopment = true;
    try {
      const linked = await pluginApi.listDevelopment();
      if (seq !== refreshSeq) return;
      const previous = get();
      const linkedById = new Map(linked.map((plugin) => [plugin.id, plugin]));
      const merged = [
        ...previous.plugins.filter((plugin) => !plugin.isBuiltin && !plugin.developmentPath && !linkedById.has(plugin.id)),
        ...linked.map((plugin) => {
          const prior = previous.plugins.find((item) => item.id === plugin.id);
          // Broken development bundles have no inventory digest. Keep the latest invocation error
          // until a valid manifest appears or the user explicitly disconnects the source.
          if (prior?.developmentPath && plugin.error && prior.developmentPath === plugin.developmentPath && prior.enabled === plugin.enabled) {
            return { ...plugin, error: prior.error };
          }
          return plugin;
        }),
      ];
      const inventory = reconcileInventory(previous, mergeBuiltinPlugins(merged));
      if (inventory.plugins === previous.plugins) return;
      set(inventory);
      if (developmentPromptKey(previous.plugins) !== developmentPromptKey(inventory.plugins)) {
        await refreshPromptResources();
      }
    } catch {
      // 保留当前清单，等待下一轮重试。
    } finally {
      refreshingDevelopment = false;
    }
  },

  async ensureLoaded() {
    if (refreshPromise) await refreshPromise;
    if (get().loaded) return;
    if (get().loading) {
      if (refreshPromise) await refreshPromise;
      return;
    }
    await get().refresh();
  },

  async inspect(source) {
    set({ error: null });
    try {
      return await pluginApi.inspect(source);
    } catch (e) {
      set({ error: String(e) });
      throw e;
    }
  },

  async install(source, expectedDigest) {
    set({ error: null });
    try {
      const plugin = await pluginApi.install(source, expectedDigest);
      invalidateRefresh();
      set({ plugins: upsert(get().plugins, plugin), loaded: true, loading: false });
      await refreshPromptResources();
      return plugin;
    } catch (e) {
      set({ error: String(e) });
      throw e;
    }
  },

  async update(source, expectedDigest, installedDigest, expectedEnabled) {
    set({ error: null });
    try {
      const plugin = await pluginApi.update(
        source,
        expectedDigest,
        installedDigest,
        expectedEnabled
      );
      invalidateRefresh();
      set((state) => ({
        plugins: upsert(state.plugins, plugin),
        loaded: true,
        loading: false,
        results: discardResults(state.results, plugin.id),
      }));
      await refreshPromptResources();
      return plugin;
    } catch (e) {
      set({ error: String(e) });
      throw e;
    }
  },

  async linkDevelopment(source, expectedDigest) {
    set({ error: null });
    try {
      const plugin = await pluginApi.linkDevelopment(source, expectedDigest);
      invalidateRefresh();
      set({ plugins: upsert(get().plugins, plugin), loaded: true, loading: false });
      return plugin;
    } catch (e) {
      set({ error: String(e) });
      throw e;
    }
  },

  async setEnabled(id, enabled) {
    const currentPlugin = get().plugins.find((plugin) => plugin.id === id);
    if (currentPlugin?.isBuiltin && !currentPlugin.runtime) {
      const plugin = setBuiltinPluginEnabled(id, enabled);
      set((state) => ({
        plugins: upsert(state.plugins, plugin),
        loaded: true,
        loading: false,
      }));
      return plugin;
    }
    set({ error: null });
    try {
      const plugin = await pluginApi.setEnabled(id, enabled);
      invalidateRefresh();
      set((state) => ({
        plugins: upsert(state.plugins, plugin),
        loaded: true,
        loading: false,
        results: discardResults(state.results, id),
      }));
      await refreshPromptResources();
      return plugin;
    } catch (e) {
      set({ error: String(e) });
      throw e;
    }
  },

  async uninstall(id) {
    if (get().plugins.find((plugin) => plugin.id === id)?.isBuiltin) {
      throw new Error("Built-in plugins cannot be uninstalled");
    }
    set({ error: null });
    try {
      await pluginApi.uninstall(id);
      invalidateRefresh();
      set((state) => ({
        plugins: mergeBuiltinPlugins(state.plugins.filter((plugin) => plugin.id !== id)),
        loading: false,
        results: discardResults(state.results, id),
      }));
      await refreshPromptResources();
    } catch (e) {
      await Promise.all([get().refresh(), refreshPromptResources()]);
      set({ error: String(e) });
      throw e;
    }
  },

  async invoke(id, command, args, inputs, sessionId) {
    const origin = activation.get(id) ?? {};
    activation.set(id, origin);
    const current = get().plugins.find((entry) => entry.id === id);
    let result;
    try {
      result = await pluginApi.invoke(id, command, args, inputs, sessionId);
    } catch (e) {
      const plugin = current ?? get().plugins.find((entry) => entry.id === id);
      if (!plugin?.developmentPath) throw e;
      result = { debugError: String(e).slice(-4_096) };
    }
    const { plugins, results } = get();
    const plugin = plugins.find((entry) => entry.id === id);
    if (!plugin?.enabled || activation.get(id) !== origin) return null;

    const invocation = { pluginId: id, pluginName: plugin.name, command, sessionId, result };
    const next = new Map(results);
    next.delete(sessionId);
    next.set(sessionId, invocation);
    if (next.size > MAX_RESULT_SCOPES) next.delete(next.keys().next().value);
    set({ results: next });
    return invocation;
  },

  clearResult(sessionId) {
    const results = new Map(get().results);
    if (results.delete(sessionId)) set({ results });
  },
}));
