import { create } from "zustand";
import { api } from "@/lib/tauri";
import type { RulesOverview, RulesSettingsPatch } from "@/types/ipc";

interface RulesState {
  overview: RulesOverview | null;
  loading: boolean;
  saving: boolean;
  error: string | null;

  refresh: (cwd?: string) => Promise<RulesOverview | null>;
  updateSettings: (patch: RulesSettingsPatch, cwd?: string) => Promise<RulesOverview | null>;
  saveRuleSet: (
    id: string,
    name: string,
    description: string,
    content: string,
    cwd?: string
  ) => Promise<RulesOverview | null>;
  deleteRuleSet: (id: string, cwd?: string) => Promise<RulesOverview | null>;
}

/**
 * Runtime store for hot-toggleable custom rules, workspace instruction selection,
 * and capability routing policy (`fallback` / `strict` / `always`).
 */
export const useRulesStore = create<RulesState>((set) => ({
  overview: null,
  loading: false,
  saving: false,
  error: null,

  async refresh(cwd) {
    set({ loading: true, error: null });
    try {
      const overview = await api.rulesGetState(cwd);
      set({ overview, loading: false });
      return overview;
    } catch (err) {
      set({ loading: false, error: String(err) });
      return null;
    }
  },

  async updateSettings(patch, cwd) {
    set({ saving: true, error: null });
    try {
      const overview = await api.rulesUpdateSettings(patch, cwd);
      set({ overview, saving: false });
      return overview;
    } catch (err) {
      set({ saving: false, error: String(err) });
      return null;
    }
  },

  async saveRuleSet(id, name, description, content, cwd) {
    set({ saving: true, error: null });
    try {
      const overview = await api.rulesSaveRuleset(id, name, description, content, cwd);
      set({ overview, saving: false });
      return overview;
    } catch (err) {
      set({ saving: false, error: String(err) });
      return null;
    }
  },

  async deleteRuleSet(id, cwd) {
    set({ saving: true, error: null });
    try {
      const overview = await api.rulesDeleteRuleset(id, cwd);
      set({ overview, saving: false });
      return overview;
    } catch (err) {
      set({ saving: false, error: String(err) });
      return null;
    }
  },
}));
