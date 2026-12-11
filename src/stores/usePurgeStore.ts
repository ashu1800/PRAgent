import { create } from "zustand";
import { api } from "@/lib/tauri";
import type { PurgeOverview, PurgeSettingsPatch } from "@/types/ipc";

interface PurgeState {
  overview: PurgeOverview | null;
  loading: boolean;
  saving: boolean;
  error: string | null;

  refresh: (sessionId?: string) => Promise<PurgeOverview | null>;
  updateSettings: (
    patch: PurgeSettingsPatch,
    sessionId?: string
  ) => Promise<PurgeOverview | null>;
}

/**
 * Runtime store for the session-scoped prompt purge switch (pi-purge port).
 *
 * The switch lives on the session branch: the store only mirrors whichever session asked,
 * so switching conversations must refresh with the new session id.
 *
 * Monotonic request ids: switching sessions fires several reads at once (the panel,
 * `/purge status`, the composer pill), and an older response must never overwrite the
 * newest one.
 */
let purgeRefreshSeq = 0;
let purgeSaveSeq = 0;

export const usePurgeStore = create<PurgeState>((set) => ({
  overview: null,
  loading: false,
  saving: false,
  error: null,

  async refresh(sessionId) {
    const seq = ++purgeRefreshSeq;
    const saveBaseline = purgeSaveSeq;
    set({ loading: true, error: null });
    try {
      const overview = await api.purgeGetState(sessionId);
      if (seq === purgeRefreshSeq) {
        set((s) => ({
          loading: false,
          overview: saveBaseline === purgeSaveSeq ? overview : s.overview,
        }));
      }
      return overview;
    } catch (err) {
      if (seq === purgeRefreshSeq) set({ loading: false, error: String(err) });
      return null;
    }
  },

  async updateSettings(patch, sessionId) {
    const seq = ++purgeSaveSeq;
    const refreshBaseline = purgeRefreshSeq;
    set({ saving: true, error: null });
    try {
      const overview = await api.purgeUpdateSettings(patch, sessionId);
      if (seq === purgeSaveSeq) {
        set((s) => ({
          overview: refreshBaseline === purgeRefreshSeq ? overview : s.overview,
          saving: false,
        }));
      }
      return overview;
    } catch (err) {
      if (seq === purgeSaveSeq) set({ saving: false, error: String(err) });
      return null;
    }
  },
}));
