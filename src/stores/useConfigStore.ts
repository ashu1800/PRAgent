import { create } from "zustand";
import { api } from "@/lib/tauri";
import type {
  ConfigBundle,
  ModelsConfig,
  PiSettings,
  ResourcesBundle,
} from "@/types/ipc";

interface ConfigStoreState {
  bundle: ConfigBundle | null;
  resources: ResourcesBundle;
  loading: boolean;

  refreshConfig: (cwd?: string) => Promise<ConfigBundle>;
  refreshResources: (cwd: string) => Promise<void>;
  saveSettings: (settings: PiSettings, scope: "global" | "project", cwd?: string) => Promise<void>;
  saveModels: (models: ModelsConfig, cwd?: string) => Promise<void>;
  saveAuthKey: (provider: string, apiKey: string | null, cwd?: string) => Promise<void>;
}

let refreshSeq = 0;
let resourcesSeq = 0;
const EMPTY_RESOURCES: ResourcesBundle = { skills: [], promptTemplates: [], agentsMdFiles: [] };

export const useConfigStore = create<ConfigStoreState>((set, get) => ({
  bundle: null,
  resources: EMPTY_RESOURCES,
  loading: false,

  async refreshConfig(cwd) {
    const seq = ++refreshSeq;
    set({ loading: true });
    try {
      const bundle = await api.configGetState(cwd);
      if (seq === refreshSeq) {
        set({ bundle, loading: false });
      }
      return bundle;
    } catch (e) {
      if (seq === refreshSeq) {
        set({ loading: false });
      }
      throw e;
    }
  },

  async refreshResources(cwd) {
    const seq = ++resourcesSeq;
    set({ resources: EMPTY_RESOURCES });
    if (!cwd) return;
    try {
      const resources = await api.resourcesList(cwd);
      if (seq === resourcesSeq) set({ resources });
    } catch {
      // Ignore if directory invalid
    }
  },

  async saveSettings(settings, scope, cwd) {
    await api.configSaveSettings(settings, scope, cwd);
    await get().refreshConfig(cwd);
  },

  async saveModels(models, cwd) {
    await api.configSaveModels(models);
    await get().refreshConfig(cwd);
  },

  async saveAuthKey(provider, apiKey, cwd) {
    await api.configSaveAuthKey(provider, apiKey);
    await get().refreshConfig(cwd);
  },
}));
