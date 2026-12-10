import { create } from "zustand";
import { api } from "@/lib/tauri";
import { useAppStore } from "@/stores/useAppStore";
import type { UpdateCheckResult } from "@/types/ipc";

export type UpdateStatus =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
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
  downloadedVersion: string | null;
  downloadingVersion: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
  progressPct: number;
  error: string | null;
  lastCheckedAt: number | null;
  dismissedVersion: string | null;
  modalOpen: boolean;

  checkForUpdates: (silent?: boolean) => Promise<UpdateCheckResult | null>;
  downloadUpdate: (version?: string, automatic?: boolean) => Promise<boolean>;
  confirmUpdate: () => Promise<void>;
  openUpdateModal: () => void;
  closeUpdateModal: () => void;
  dismissBanner: () => void;
}

const DEFAULT_RELEASES_URL = "https://github.com/ashu1800/PRAgent/releases";
let updateCheckInFlight = false;
let updateCheckSeq = 0;
let downloadInFlight = false;
// A deterministic download failure must not trigger a full retry every poll interval.
// Manual retries and newly published versions clear this guard.
let autoDownloadFailedVersion: string | null = null;

function deferredDownload(version: string) {
  if (autoDownloadFailedVersion === version) return;
  // Let the check command release its in-flight guard before starting the download.
  window.setTimeout(() => {
    void useUpdateStore.getState().downloadUpdate(version, true);
  }, 0);
}

export const useUpdateStore = create<UpdateStoreState>((set, get) => ({
  status: "idle",
  currentVersion: __APP_VERSION__,
  releaseUrl: DEFAULT_RELEASES_URL,
  availableUpdate: null,
  downloadedVersion: null,
  downloadingVersion: null,
  downloadedBytes: 0,
  totalBytes: null,
  progressPct: 0,
  error: null,
  lastCheckedAt: null,
  dismissedVersion: null,
  modalOpen: false,

  async checkForUpdates(silent = false) {
    const curStatus = get().status;
    if (
      updateCheckInFlight ||
      curStatus === "checking" ||
      curStatus === "downloading" ||
      curStatus === "installing"
    ) {
      return null;
    }
    // Background polling is throttled; an explicit user check always goes through.
    const lastCheckedAt = get().lastCheckedAt;
    if (silent && lastCheckedAt !== null && Date.now() - lastCheckedAt < 60_000) {
      return null;
    }
    if (!silent) autoDownloadFailedVersion = null;
    updateCheckInFlight = true;
    const seq = ++updateCheckSeq;
    if (!silent && curStatus !== "ready") {
      set({ status: "checking", error: null });
    }
    try {
      const res = await api.appCheckUpdate();
      if (seq !== updateCheckSeq) return null;
      const latest = get();
      if (latest.status === "downloading" || latest.status === "installing") {
        return res;
      }
      if (res.available && res.version) {
        const dismissed = latest.dismissedVersion;
        const info: AvailableUpdateInfo = {
          version: res.version,
          date: res.date,
          notes: res.notes,
          releaseUrl: res.releaseUrl || DEFAULT_RELEASES_URL,
        };
        if (latest.status === "ready" && latest.downloadedVersion === res.version) {
          // Already downloaded and still the newest release: keep the confirmation state.
          set({
            currentVersion: res.currentVersion,
            releaseUrl: info.releaseUrl,
            availableUpdate: info,
            dismissedVersion: dismissed && dismissed !== res.version ? null : dismissed,
            error: null,
            lastCheckedAt: Date.now(),
          });
          return res;
        }

        if (autoDownloadFailedVersion === res.version) {
          // Keep the failure visible and let the user retry explicitly instead of hammering
          // GitHub every two minutes with the same failing package.
          set({
            status: "error",
            currentVersion: res.currentVersion,
            releaseUrl: info.releaseUrl,
            availableUpdate: info,
            lastCheckedAt: Date.now(),
          });
          return res;
        }
        set({
          status: "available",
          currentVersion: res.currentVersion,
          releaseUrl: info.releaseUrl,
          availableUpdate: info,
          dismissedVersion: dismissed && dismissed !== res.version ? null : dismissed,
          error: null,
          lastCheckedAt: Date.now(),
        });
        // Any newly discovered release is downloaded immediately. When a previously downloaded
        // package is still waiting for confirmation, this replaces it with the latest release.
        deferredDownload(res.version);
        return res;
      }

      if (latest.status === "ready") {
        // Keep the verified package ready even if the manifest is temporarily unavailable.
        set({
          currentVersion: res.currentVersion,
          releaseUrl: res.releaseUrl || DEFAULT_RELEASES_URL,
          error: null,
          lastCheckedAt: Date.now(),
        });
        return res;
      }
      set({
        status: "up_to_date",
        currentVersion: res.currentVersion,
        releaseUrl: res.releaseUrl || DEFAULT_RELEASES_URL,
        availableUpdate: null,
        downloadedVersion: null,
        downloadingVersion: null,
        error: null,
        lastCheckedAt: Date.now(),
      });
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
      if (get().status !== "downloading" && get().status !== "installing") {
        if (get().status === "ready") {
          set({ error: msg, lastCheckedAt: Date.now() });
        } else {
          set({
            status: "error",
            error: msg,
            lastCheckedAt: Date.now(),
          });
        }
      }
      return null;
    } finally {
      if (seq === updateCheckSeq) updateCheckInFlight = false;
    }
  },

  async downloadUpdate(version, automatic = false) {
    const target = version ?? get().availableUpdate?.version;
    if (!target) return false;
    if (!automatic) autoDownloadFailedVersion = null;
    const state = get();
    if (downloadInFlight || state.status === "downloading" || state.status === "installing") {
      return false;
    }
    if (state.status === "ready" && state.downloadedVersion === target) {
      return true;
    }

    downloadInFlight = true;
    set({
      status: "downloading",
      downloadingVersion: target,
      downloadedBytes: 0,
      totalBytes: null,
      progressPct: 0,
      error: null,
    });
    try {
      const result = await api.appDownloadUpdate((ev) => {
        if (ev.event === "started") {
          const current = get().availableUpdate;
          set({
            downloadingVersion: ev.version,
            availableUpdate: current ? { ...current, version: ev.version } : current,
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
      autoDownloadFailedVersion = null;
      set({
        status: "ready",
        availableUpdate: {
          version: result.version,
          date: result.date,
          notes: result.notes,
          releaseUrl: result.releaseUrl || DEFAULT_RELEASES_URL,
        },
        downloadedVersion: result.version,
        downloadingVersion: null,
        progressPct: 100,
        error: null,
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (automatic) autoDownloadFailedVersion = target;
      set({
        status: "error",
        downloadingVersion: null,
        error: msg,
      });
      return false;
    } finally {
      downloadInFlight = false;
    }
  },

  async confirmUpdate() {
    const state = get();
    // A failed download of a newer package keeps the previous verified package cached.
    // Allow installing that fallback from the error view.
    if ((state.status !== "ready" && state.status !== "error") || !state.downloadedVersion) return;
    set({ status: "installing", error: null });
    try {
      // Windows terminates this process inside install; anything still queued here
      // (for example a just-archived session) would be lost before it reaches disk.
      await useAppStore.getState().flushPrefs();
      await api.appInstallUpdate();
      // On Windows the installer exits the process before this resolves. On macOS/Linux the
      // package is installed in place, so gracefully restart to boot the new version.
      await api.appRelaunch();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ status: "ready", error: msg });
    }
  },

  openUpdateModal() {
    set({ modalOpen: true });
  },

  closeUpdateModal() {
    set({ modalOpen: false });
  },

  dismissBanner() {
    const v = get().availableUpdate?.version;
    if (v) {
      set({ dismissedVersion: v });
    }
  },
}));
