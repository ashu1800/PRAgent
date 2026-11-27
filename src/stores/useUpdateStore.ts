import { create } from "zustand";
import { api } from "@/lib/tauri";
import type { UpdateCheckResult } from "@/types/ipc";

export type UpdateStatus =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "installed"
  | "error";

export interface AvailableUpdateInfo {
  version: string;
  date?: string;
  notes?: string;
  releaseUrl: string;
}

interface UpdateStoreState {
  status: UpdateStatus;
  currentVersion: string;
  releaseUrl: string;
  availableUpdate: AvailableUpdateInfo | null;
  downloadedBytes: number;
  totalBytes: number | null;
  progressPct: number;
  error: string | null;
  lastCheckedAt: number | null;
  dismissedVersion: string | null;

  checkForUpdates: (silent?: boolean) => Promise<UpdateCheckResult | null>;
  installUpdate: () => Promise<boolean>;
  relaunchApp: () => Promise<void>;
  dismissBanner: () => void;
}

const DEFAULT_RELEASES_URL = "https://github.com/ashu1800/PRAgent/releases";

export const useUpdateStore = create<UpdateStoreState>((set, get) => ({
  status: "idle",
  currentVersion: "0.2.0",
  releaseUrl: DEFAULT_RELEASES_URL,
  availableUpdate: null,
  downloadedBytes: 0,
  totalBytes: null,
  progressPct: 0,
  error: null,
  lastCheckedAt: null,
  dismissedVersion: null,

  async checkForUpdates(silent = false) {
    const curStatus = get().status;
    if (curStatus === "checking" || curStatus === "downloading") {
      return null;
    }
    if (!silent) {
      set({ status: "checking", error: null });
    }
    try {
      const res = await api.appCheckUpdate();
      if (res.available && res.version) {
        set({
          status: "available",
          currentVersion: res.currentVersion,
          releaseUrl: res.releaseUrl || DEFAULT_RELEASES_URL,
          availableUpdate: {
            version: res.version,
            date: res.date,
            notes: res.notes,
            releaseUrl: res.releaseUrl || DEFAULT_RELEASES_URL,
          },
          error: null,
          lastCheckedAt: Date.now(),
        });
      } else {
        set({
          status: "up_to_date",
          currentVersion: res.currentVersion,
          releaseUrl: res.releaseUrl || DEFAULT_RELEASES_URL,
          availableUpdate: null,
          error: null,
          lastCheckedAt: Date.now(),
        });
      }
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (silent) {
        // Keep silent startup checks non-intrusive on offline/unreleased environments.
        return null;
      }
      set({
        status: "error",
        error: msg,
        lastCheckedAt: Date.now(),
      });
      return null;
    }
  },

  async installUpdate() {
    if (get().status === "downloading") return false;
    set({
      status: "downloading",
      downloadedBytes: 0,
      totalBytes: null,
      progressPct: 0,
      error: null,
    });
    try {
      await api.appDownloadAndInstallUpdate((ev) => {
        if (ev.event === "started") {
          set({
            totalBytes: ev.contentLength ?? null,
            downloadedBytes: 0,
            progressPct: 0,
          });
        } else if (ev.event === "progress") {
          const total = ev.total ?? get().totalBytes;
          const pct =
            total && total > 0
              ? Math.min(100, Math.round((ev.downloaded / total) * 100))
              : get().progressPct;
          set({
            downloadedBytes: ev.downloaded,
            totalBytes: total,
            progressPct: pct,
          });
        } else if (ev.event === "finished") {
          set({ progressPct: 100 });
        }
      });
      set({ status: "installed", progressPct: 100, error: null });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ status: "error", error: msg });
      return false;
    }
  },

  async relaunchApp() {
    await api.appRelaunch();
  },

  dismissBanner() {
    const v = get().availableUpdate?.version;
    if (v) {
      set({ dismissedVersion: v });
    }
  },
}));
