import { create } from "zustand";
import { modelKeyProfile } from "@/components/settings/providerConfig";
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
  fingerprintTest: { provider: string; modelId: string; progress: FingerprintProgress | null } | null;
  testModelFingerprint: (model: ResolvedModel) => Promise<ModelFingerprint>;

  refreshConfig: (cwd?: string) => Promise<ConfigBundle>;
  refreshResources: (cwd: string) => Promise<void>;
  saveSettings: (settings: PiSettings, scope: "global" | "project", cwd?: string) => Promise<void>;
  saveModels: <T>(update: (models: ModelsConfig) => T) => Promise<T>;
  saveAuthKey: (provider: string, apiKey: string | null, cwd?: string, keyId?: string | null) => Promise<void>;
}

let refreshSeq = 0;
let resourcesSeq = 0;
let modelsSaveQueue = Promise.resolve();
const EMPTY_RESOURCES: ResourcesBundle = { skills: [], promptTemplates: [] };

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
    const { provider, id: modelId } = model;
    const { bundle } = get();
    let task: NonNullable<ConfigStoreState["fingerprintTest"]> = { provider, modelId, progress: null };
    set({ fingerprintTest: task });
    try {
      const config = bundle?.modelsConfig.providers[provider];
      const binding = config?.models.find((entry) => entry.id === modelId)?.apiKeyId;
      const keyId = binding ?? modelKeyProfile(config?.apiKeys ?? [])?.id ?? "default";
      const result = await api.testModelFingerprint(provider, modelId, keyId, model.api, (progress) => {
        // 迟到的通道消息不能串到下一次复测。
        if (get().fingerprintTest !== task) return;
        task = { ...task, progress };
        set({ fingerprintTest: task });
      });
      if (bundle && get().bundle === bundle && !get().loading) {
        const others = (bundle.modelFingerprints ?? []).filter(
          (r) => r.provider !== provider || r.modelId !== modelId
        );
        set({ bundle: { ...bundle, modelFingerprints: [...others, result] } });
      } else {
        // 期间可能切换工作区或编辑连接，交由后端按当前配置筛选已保存的记录。
        // 配置重载失败不改变已保存的测试结果。
        void get().refreshConfig(effectiveConfigCwd()).catch(() => {});
      }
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

  async saveAuthKey(provider, apiKey, cwd, keyId) {
    const targetCwd = effectiveConfigCwd(cwd);
    await api.configSaveAuthKey(provider, apiKey, keyId);
    if (effectiveConfigCwd() === targetCwd) {
      await get().refreshConfig(targetCwd);
    }
  },
}));
