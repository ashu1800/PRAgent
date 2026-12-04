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
  modalOpen: boolean;

  checkForUpdates: (silent?: boolean) => Promise<UpdateCheckResult | null>;
  installUpdate: () => Promise<boolean>;
  startUpdateFlow: () => Promise<void>;
  relaunchApp: () => Promise<void>;
  openUpdateModal: () => void;
  closeUpdateModal: () => void;
  dismissBanner: () => void;
}

const DEFAULT_RELEASES_URL = "https://github.com/ashu1800/PRAgent/releases";
let updateCheckInFlight = false;
let updateCheckSeq = 0;
let relaunchTimer: number | null = null;

export const useUpdateStore = create<UpdateStoreState>((set, get) => ({
  status: "idle",
  currentVersion: "0.4.27",
  releaseUrl: DEFAULT_RELEASES_URL,
  availableUpdate: null,
  downloadedBytes: 0,
  totalBytes: null,
  progressPct: 0,
  error: null,
  lastCheckedAt: null,
  dismissedVersion: null,
  modalOpen: false,

  async checkForUpdates(silent = false) {
    const curStatus = get().status;
    if (updateCheckInFlight || curStatus === "checking" || curStatus === "downloading" || curStatus === "installed") {
      return null;
    }
    // Background polling is throttled; an explicit user check always goes through.
    const lastCheckedAt = get().lastCheckedAt;
    if (silent && lastCheckedAt !== null && Date.now() - lastCheckedAt < 60_000) {
      return null;
    }
    updateCheckInFlight = true;
    const seq = ++updateCheckSeq;
    if (!silent) {
      set({ status: "checking", error: null });
    }
    try {
      const res = await api.appCheckUpdate();
      if (seq !== updateCheckSeq) return null;
      const latestStatus = get().status;
      if (latestStatus === "downloading" || latestStatus === "installed") {
        return res;
      }
      if (res.available && res.version) {
        const dismissed = get().dismissedVersion;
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
          dismissedVersion: dismissed && dismissed !== res.version ? null : dismissed,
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
      if (seq !== updateCheckSeq) return null;
      const msg = err instanceof Error ? err.message : String(err);
      if (silent) {
        // Keep silent background checks non-intrusive on offline/unreleased environments.
        // Still record the attempt so the throttle also covers repeated offline failures.
        set({ lastCheckedAt: Date.now() });
        return null;
      }
      if (get().status !== "downloading" && get().status !== "installed") {
        set({
          status: "error",
          error: msg,
          lastCheckedAt: Date.now(),
        });
      }
      return null;
    } finally {
      if (seq === updateCheckSeq) updateCheckInFlight = false;
    }
  },

  async installUpdate() {
    if (get().status === "downloading" || get().status === "installed") return false;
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

  async startUpdateFlow() {
    set({ modalOpen: true });
    const state = get();
    if (state.status === "installed") {
      await state.relaunchApp();
      return;
    }
    if (state.status === "downloading") {
      return;
    }
    const ok = await state.installUpdate();
    if (ok) {
      if (relaunchTimer !== null) {
        window.clearTimeout(relaunchTimer);
      }
      relaunchTimer = window.setTimeout(() => {
        relaunchTimer = null;
        // The user may have closed the progress modal during the grace period; do not relaunch
        // underneath them, the modal's "Relaunch" button still calls startUpdateFlow again.
        if (get().modalOpen) void get().relaunchApp();
      }, 800);
    }
  },

  async relaunchApp() {
    try {
      await api.appRelaunch();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ status: "error", error: msg });
    }
  },

  openUpdateModal() {
    set({ modalOpen: true });
  },

  closeUpdateModal() {
    if (relaunchTimer !== null) {
      window.clearTimeout(relaunchTimer);
      relaunchTimer = null;
    }
    set({ modalOpen: false });
  },

  dismissBanner() {
    const v = get().availableUpdate?.version;
    if (v) {
      set({ dismissedVersion: v });
    }
  },
}));
