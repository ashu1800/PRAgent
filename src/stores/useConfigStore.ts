import { create } from "zustand";
import { api } from "@/lib/tauri";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import type {
  ConfigBundle,
  FingerprintProgress,
  FingerprintReference,
  ModelFingerprint,
  ModelsConfig,
  PiSettings,
  ResolvedModel,
  ResourcesBundle,
} from "@/types/ipc";

interface ConfigStoreState {
  bundle: ConfigBundle | null;
  resources: ResourcesBundle;
  loading: boolean;
  fingerprintReference: FingerprintReference | null;
  checkingReference: boolean;
  checkReference: (action: "status" | "automatic" | "manual") => Promise<void>;
  fingerprintTest: { name: string; progress: FingerprintProgress | null } | null;
  testModelFingerprint: (model: ResolvedModel) => Promise<ModelFingerprint>;

  refreshConfig: (cwd?: string) => Promise<ConfigBundle>;
  refreshResources: (cwd: string) => Promise<void>;
  saveSettings: (settings: PiSettings, scope: "global" | "project", cwd?: string) => Promise<void>;
  saveModels: <T>(update: (models: ModelsConfig) => T) => Promise<T>;
  saveAuthKey: (provider: string, apiKey: string | null, cwd?: string) => Promise<void>;
}

let refreshSeq = 0;
let resourcesSeq = 0;
let modelsSaveQueue = Promise.resolve();
const EMPTY_RESOURCES: ResourcesBundle = { skills: [], promptTemplates: [], agentsMdFiles: [] };

function effectiveConfigCwd(cwd?: string): string | undefined {
  if (cwd !== undefined) return cwd || undefined;
  const ws = useWorkspaceStore.getState();
  return (ws.cwd || ws.projectCwd) || undefined;
}

export const useConfigStore = create<ConfigStoreState>((set, get) => ({
  bundle: null,
  resources: EMPTY_RESOURCES,
  loading: false,
  fingerprintReference: null,
  checkingReference: false,
  fingerprintTest: null,

  async checkReference(action) {
    if (get().checkingReference) return;
    set({ checkingReference: true });
    try {
      const fingerprintReference = await api.fingerprintReference(action);
      set({ fingerprintReference });
    } catch {
      const previous = get().fingerprintReference;
      set({ fingerprintReference: {
        builtAt: previous?.builtAt ?? null, modelCount: previous?.modelCount ?? 0,
        checkedAt: Date.now(), failed: true,
      } });
    } finally {
      set({ checkingReference: false });
    }
  },

  async testModelFingerprint(model) {
    if (get().fingerprintTest) throw new Error("busy");
    const { provider, id, name } = model;
    set({ fingerprintTest: { name, progress: null } });
    try {
      const result = await api.testModelFingerprint(provider, id, (progress) => {
        if (get().fingerprintTest) set({ fingerprintTest: { name, progress } });
      });
      await get().refreshConfig();
      return result;
    } finally {
      set({ fingerprintTest: null });
      if (!get().fingerprintReference?.builtAt) void get().checkReference("status");
    }
  },

  async refreshConfig(cwd) {
    const seq = ++refreshSeq;
    set({ loading: true });
    try {
      const bundle = await api.configGetState(cwd);
      if (seq === refreshSeq) {
        set({ bundle, loading: false });
        return bundle;
      }
      return get().bundle ?? bundle;
    } catch (e) {
      if (seq === refreshSeq) {
        set({ loading: false });
      }
      throw e;
    }
  },

  async refreshResources(cwd) {
    const seq = ++resourcesSeq;
    if (!cwd) {
      set({ resources: EMPTY_RESOURCES });
      return;
    }
    try {
      const resources = await api.resourcesList(cwd);
      if (seq === resourcesSeq) set({ resources });
    } catch {
      if (seq === resourcesSeq) set({ resources: EMPTY_RESOURCES });
    }
  },

  async saveSettings(settings, scope, cwd) {
    const targetCwd = effectiveConfigCwd(cwd);
    // IPC 会省略 undefined；补丁中显式的 undefined 表示删除该字段、恢复默认值。
    const patch: PiSettings = scope === "global"
      ? JSON.parse(JSON.stringify(settings, (_key, value) => value === undefined ? null : value))
      : settings;
    await api.configSaveSettings(patch, scope, cwd);
    if (effectiveConfigCwd() === targetCwd) {
      await get().refreshConfig(targetCwd);
    }
  },

  saveModels(update) {
    const save = modelsSaveQueue.then(async () => {
      const bundle = get().bundle ?? await get().refreshConfig(effectiveConfigCwd());
      const models = structuredClone(bundle.modelsConfig);
      const result = update(models);
      await api.configSaveModels(models);
      set((state) => ({ bundle: { ...(state.bundle ?? bundle), modelsConfig: models } }));
      await get().refreshConfig(effectiveConfigCwd());
      return result;
    });
    modelsSaveQueue = save.then(() => {}, () => {});
    return save;
  },

  async saveAuthKey(provider, apiKey, cwd) {
    const targetCwd = effectiveConfigCwd(cwd);
    await api.configSaveAuthKey(provider, apiKey);
    if (effectiveConfigCwd() === targetCwd) {
      await get().refreshConfig(targetCwd);
    }
  },
}));
