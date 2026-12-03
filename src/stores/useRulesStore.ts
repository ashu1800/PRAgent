import { create } from "zustand";
import { api } from "@/lib/tauri";
import type { RulesOverview, RulesSettingsPatch } from "@/types/ipc";

interface RulesState {
  overview: RulesOverview | null;
  loading: boolean;
  saving: boolean;
  error: string | null;

  refresh: (cwd?: string, sessionId?: string) => Promise<RulesOverview | null>;
  updateSettings: (
    patch: RulesSettingsPatch,
    cwd?: string,
    sessionId?: string
  ) => Promise<RulesOverview | null>;
  saveRuleSet: (
    id: string,
    name: string,
    description: string,
    content: string,
    cwd?: string,
    sessionId?: string
  ) => Promise<RulesOverview | null>;
  deleteRuleSet: (
    id: string,
    cwd?: string,
    sessionId?: string
  ) => Promise<RulesOverview | null>;
}

/**
 * Runtime store for hot-toggleable custom rules, workspace instruction selection,
 * and capability routing policy (`fallback` / `strict` / `always`).
 *
 * Rules are per session: the store mirrors the rule-set library plus the rules state of
 * whichever session asked, so switching sessions must refresh with the new session id.
 */
/**
 * Monotonic request id: switching sessions fires several rules reads at once (TitleBar,
 * the panel, `/rules`), and an older response must never overwrite the newest one.
 */
let rulesRequestSeq = 0;

export const useRulesStore = create<RulesState>((set) => ({
  overview: null,
  loading: false,
  saving: false,
  error: null,

  async refresh(cwd, sessionId) {
    const seq = ++rulesRequestSeq;
    set({ loading: true, error: null });
    try {
      const overview = await api.rulesGetState(cwd, sessionId);
      if (seq === rulesRequestSeq) set({ overview, loading: false });
      return overview;
    } catch (err) {
      if (seq === rulesRequestSeq) set({ loading: false, error: String(err) });
      return null;
    }
  },

  async updateSettings(patch, cwd, sessionId) {
    const seq = ++rulesRequestSeq;
    set({ saving: true, error: null });
    try {
      const overview = await api.rulesUpdateSettings(patch, cwd, sessionId);
      if (seq === rulesRequestSeq) set({ overview, saving: false });
      return overview;
    } catch (err) {
      if (seq === rulesRequestSeq) set({ saving: false, error: String(err) });
      return null;
    }
  },

  async saveRuleSet(id, name, description, content, cwd, sessionId) {
    const seq = ++rulesRequestSeq;
    set({ saving: true, error: null });
    try {
      const overview = await api.rulesSaveRuleset(id, name, description, content, cwd, sessionId);
      if (seq === rulesRequestSeq) set({ overview, saving: false });
      return overview;
    } catch (err) {
      if (seq === rulesRequestSeq) set({ saving: false, error: String(err) });
      return null;
    }
  },

  async deleteRuleSet(id, cwd, sessionId) {
    const seq = ++rulesRequestSeq;
    set({ saving: true, error: null });
    try {
      const overview = await api.rulesDeleteRuleset(id, cwd, sessionId);
      if (seq === rulesRequestSeq) set({ overview, saving: false });
      return overview;
    } catch (err) {
      if (seq === rulesRequestSeq) set({ saving: false, error: String(err) });
      return null;
    }
  },
}));
