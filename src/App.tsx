import React, { Suspense, lazy, useEffect, useState } from "react";
import { AlertTriangle, RotateCcw, X } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { ChatImagePreviewProvider } from "@/components/chat/ChatImage";
import { LocalFileLinkContextMenu } from "@/components/chat/LocalFileLinkContextMenu";
import { AppDialogHost } from "@/components/ui/AppDialog";
import { ToastHost } from "@/components/ui/ToastHost";
import { appToast } from "@/lib/toast";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { usePluginStore } from "@/stores/usePluginStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useSubagentStore } from "@/stores/useSubagentStore";
import { useUpdateStore } from "@/stores/useUpdateStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { api } from "@/lib/tauri";
import { initNotificationActionListener } from "@/lib/notifications";
import { useI18n } from "@/lib/i18n";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import type { CliStartupOptions, UiPreferences } from "@/types/ipc";

// Low-frequency surfaces (~190 KB source, 36 lucide icons): load on first open, not at
// startup. Each is gated by its own open flag below so a closed modal never triggers a load.
const SettingsModal = lazy(() =>
  import("@/components/settings/SettingsModal").then((m) => ({ default: m.SettingsModal }))
);
const ShortcutCheatsheetModal = lazy(() =>
  import("@/components/settings/ShortcutCheatsheetModal").then((m) => ({
    default: m.ShortcutCheatsheetModal,
  }))
);
const SessionTreeModal = lazy(() =>
  import("@/components/tree/SessionTreeModal").then((m) => ({ default: m.SessionTreeModal }))
);
const SessionImportModal = lazy(() =>
  import("@/components/session/SessionImportModal").then((m) => ({
    default: m.SessionImportModal,
  }))
);
const SubagentInspectorModal = lazy(() =>
  import("@/components/chat/SubagentInspectorModal").then((m) => ({
    default: m.SubagentInspectorModal,
  }))
);
const UpdateProgressModal = lazy(() =>
  import("@/components/settings/UpdateProgressModal").then((m) => ({
    default: m.UpdateProgressModal,
  }))
);
const CommandPalette = lazy(() =>
  import("@/components/layout/CommandPalette").then((m) => ({
    default: m.CommandPalette,
  }))
);

function DelayedModalHost({
  open,
  isOpen,
  children,
}: {
  open: boolean;
  isOpen: () => boolean;
  children: (onClosed: () => void) => React.ReactNode;
}) {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  return mounted ? (
    <>{children(() => {
      if (!isOpen()) setMounted(false);
    })}</>
  ) : null;
}

// 关闭后只保留本次退场。重新打开时复用原层，避免重复挂载和焦点跳动。
function SettingsHost() {
  const open = useAppStore((s) => s.settingsOpen);
  return (
    <DelayedModalHost open={open} isOpen={() => useAppStore.getState().settingsOpen}>
      {(onClosed) => <SettingsModal onClosed={onClosed} />}
    </DelayedModalHost>
  );
}

const GIT_DIFF_REFRESH_INTERVAL_MS = 2_000;

// Cache initial CLI startup flags across React StrictMode remounts & retries
let cachedStartupPromise: Promise<CliStartupOptions | null> | null = null;
function fetchStartupOptionsOnce(): Promise<CliStartupOptions | null> {
  if (!cachedStartupPromise) {
    cachedStartupPromise = api.configGetStartupOptions().catch(() => {
      // A failed read must not stay cached: the retry button should ask the backend again.
      cachedStartupPromise = null;
      return null;
    });
  }
  return cachedStartupPromise;
}

export const App: React.FC = () => {
  const { t } = useI18n();
  const activeMainView = useAppStore((s) => s.activeMainView);
  const enableContextMenu = useAppStore((s) => s.enableContextMenu);
  const autoCheckUpdates = useAppStore((s) => s.autoCheckUpdates);
  const autoReference = useAppStore((s) => s.autoUpdateFingerprintReference);
  const reference = useConfigStore((s) => s.fingerprintReference);
  const hydrateFromPrefs = useAppStore((s) => s.hydrateFromPrefs);
  const refreshConfig = useConfigStore((s) => s.refreshConfig);
  const loadSessionList = useSessionStore((s) => s.loadSessionList);
  const openSession = useSessionStore((s) => s.openSession);
  const createNewSession = useSessionStore((s) => s.createNewSession);
  const setCwd = useWorkspaceStore((s) => s.setCwd);
  const hasDevelopmentPlugins = usePluginStore((s) => s.plugins.some((plugin) => plugin.developmentPath));
  const shortcutsOpen = useAppStore((s) => s.shortcutsOpen);
  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen);
  const treeModalOpen = useAppStore((s) => s.treeModalOpen);
  const sessionImportOpen = useAppStore((s) => s.sessionImportOpen);
  const subagentInspectorOpen = useSubagentStore((s) => s.subagentInspectorTarget !== null);
  const updateModalOpen = useUpdateStore((s) => s.modalOpen);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    void usePluginStore.getState().ensureLoaded();
  }, []);

  useEffect(() => {
    if (!hasDevelopmentPlugins) return;
    const timer = window.setInterval(() => void usePluginStore.getState().refreshDevelopment(), 2_000);
    return () => window.clearInterval(timer);
  }, [hasDevelopmentPlugins]);

  useEffect(() => {
    let active = true;
    let dispose: (() => void) | undefined;
    void initNotificationActionListener((sessionPath) => {
      if (active) {
        void useSessionStore
          .getState()
          .openSession(sessionPath)
          .catch((err) => {
            appToast.error(err instanceof Error ? err.message : String(err));
          });
      }
    }).then((unlisten) => {
      if (active) {
        dispose = unlisten;
      } else {
        unlisten();
      }
    });

    let unlistenTrayNewSession: (() => void) | undefined;
    let unlistenTrayOpenSession: (() => void) | undefined;
    let unlistenPrefsSync: (() => void) | undefined;
    if (
      typeof window !== "undefined" &&
      "__TAURI_INTERNALS__" in window &&
      import.meta.env.VITE_MOCK_IPC !== "1"
    ) {
      void import("@tauri-apps/api/event")
        .then(async ({ listen }) => {
          const u1 = await listen("tray://new-session", () => {
            if (active) {
              const cwd = useWorkspaceStore.getState().projectCwd || undefined;
              if (!cwd) return;
              void useSessionStore
                .getState()
                .createNewSession(cwd)
                .catch((err) => {
                  appToast.error(err instanceof Error ? err.message : String(err));
                });
            }
          });
          const u2 = await listen<UiPreferences>("app://ui-prefs-updated", (event) => {
            if (active && event.payload) {
              useAppStore.getState().hydrateFromPrefs(event.payload);
            }
          });
          const u3 = await listen<string>("tray://open-session", (event) => {
            if (!active || !event.payload) return;
            void useSessionStore
              .getState()
              .openSession(event.payload)
              .then(() => {
                const app = useAppStore.getState();
                app.setActiveMainView("chat");
                app.setMobileDrawerOpen(false);
              })
              .catch((err) => {
                appToast.error(err instanceof Error ? err.message : String(err));
              });
          });
          if (!active) {
            u1();
            u2();
            u3();
          } else {
            unlistenTrayNewSession = u1;
            unlistenPrefsSync = u2;
            unlistenTrayOpenSession = u3;
          }
        })
        .catch((err) => {
          console.error("Failed to initialize app event listeners:", err);
        });
    }

    return () => {
      active = false;
      dispose?.();
      unlistenTrayNewSession?.();
      unlistenTrayOpenSession?.();
      unlistenPrefsSync?.();
    };
  }, []);


  useEffect(() => {
    const syncFocus = () => {
      if (typeof document === "undefined") return;
      if (document.hasFocus()) {
        document.documentElement.removeAttribute("data-window-blur");
      } else {
        document.documentElement.setAttribute("data-window-blur", "true");
      }
    };
    syncFocus();
    window.addEventListener("focus", syncFocus);
    window.addEventListener("blur", syncFocus);
    return () => {
      window.removeEventListener("focus", syncFocus);
      window.removeEventListener("blur", syncFocus);
    };
  }, []);

  useEffect(() => {
    const refreshVisibleGitDiff = () => {
      if (document.visibilityState !== "visible") return;
      const workspace = useWorkspaceStore.getState();
      if (activeMainView !== "changes" || !workspace.cwd || workspace.loadingGitDiff) return;
      void workspace.pollGitDiffSilent();
    };

    // 外部 Agent 和终端不会触发当前会话的 Git 刷新事件。
    const timer = window.setInterval(refreshVisibleGitDiff, GIT_DIFF_REFRESH_INTERVAL_MS);
    window.addEventListener("focus", refreshVisibleGitDiff);
    document.addEventListener("visibilitychange", refreshVisibleGitDiff);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshVisibleGitDiff);
      document.removeEventListener("visibilitychange", refreshVisibleGitDiff);
    };
  }, [activeMainView]);

  useEffect(() => {
    // 偏好与本地状态均已加载后再调度；长时间不退出应用也按上次检查时间更新。
    if (!autoReference || !reference) return;
    const day = 86_400_000;
    const delay = Math.min(day, Math.max(0, (reference.checkedAt ?? 0) + day - Date.now()));
    const timer = window.setTimeout(() => void useConfigStore.getState().checkReference("automatic"), delay);
    return () => window.clearTimeout(timer);
  }, [autoReference, reference]);

  useEffect(() => {
    if (!autoCheckUpdates) return;
    const runVisibleCheck = () => {
      if (document.visibilityState === "visible") {
        void useUpdateStore.getState().checkForUpdates(true);
      }
    };
    const initialTimer = window.setTimeout(runVisibleCheck, 2000);
    const intervalId = window.setInterval(runVisibleCheck, 120_000);
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      const last = useUpdateStore.getState().lastCheckedAt;
      // Coming back to the foreground after a long absence: catch up once.
      if (last === null || Date.now() - last > 10 * 60_000) {
        void useUpdateStore.getState().checkForUpdates(true);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [autoCheckUpdates]);

  useEffect(() => {
    if (enableContextMenu) return;
    const blockContextMenu = (e: MouseEvent) => {
      // Keep the native menu where it's needed for editing: inputs and selected text (copy/paste).
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest("input, textarea, [contenteditable]:not([contenteditable='false'])")) return;
      if (window.getSelection()?.toString()) return;
      e.preventDefault();
    };
    window.addEventListener("contextmenu", blockContextMenu, { capture: true });
    return () => {
      window.removeEventListener("contextmenu", blockContextMenu, { capture: true });
    };
  }, [enableContextMenu]);

  useEffect(() => {
    let cancelled = false;
    setBootstrapError(null);
    (async () => {
      try {
        // Startup options come first (no args, fastest) so config is fetched once, already
        // scoped to the target cwd: the old order fired a global fetch whose result the
        // project fetch inside setCwd would then discard via refreshSeq, leaving bundle=null.
        const startupOpts = await fetchStartupOptionsOnce();
        if (cancelled) return;
        // Apply backend UI preferences as soon as config lands; the session list keeps loading
        // in parallel and is awaited before its entries are read.
        const sessionListPromise = loadSessionList();
        const initialBundle = await refreshConfig(startupOpts?.cwd);
        if (cancelled) return;

        hydrateFromPrefs(initialBundle.uiPrefs);
        void useConfigStore.getState().checkReference("status");
        await sessionListPromise;
        if (cancelled) return;
        const sessions = useSessionStore.getState().sessions;
        const targetCwd = startupOpts?.cwd || initialBundle.uiPrefs.lastCwd;

        if (targetCwd) {
          // Don't block session load on the tree/git/config fan-out; openSession only needs `cwd`.
          void setCwd(targetCwd).catch(() => {});
        }

        let loadedAny = false;
        if (startupOpts?.sessionPath) {
          await openSession(startupOpts.sessionPath);
          if (cancelled) return;
          loadedAny = true;
        } else if (startupOpts?.forkFrom) {
          const q = startupOpts.forkFrom.toLowerCase();
          const match = sessions.find(
            (s) =>
              s.sessionPath === startupOpts.forkFrom ||
              s.sessionId.toLowerCase().startsWith(q) ||
              (s.name || "").toLowerCase().includes(q)
          );
          if (match) {
            const loaded = await openSession(match.sessionPath);
            if (cancelled) return;
            if (loaded?.activeLeafId) {
              await useSessionStore.getState().forkFrom(loaded.activeLeafId);
              if (cancelled) return;
            }
            loadedAny = true;
          }
        } else if (startupOpts?.resumeQuery != null) {
          const q = startupOpts.resumeQuery.trim().toLowerCase();
          const match = q
            ? sessions.find(
                (s) =>
                  s.sessionId.toLowerCase().startsWith(q) ||
                  (s.name || "").toLowerCase().includes(q) ||
                  s.previewText.toLowerCase().includes(q)
              )
            : sessions[0];
          if (match) {
            await openSession(match.sessionPath);
            if (cancelled) return;
            loadedAny = true;
          }
        } else if (targetCwd) {
          const targetKey = normalizeWorkspacePathKey(targetCwd);
          const list = sessions.filter((s) => normalizeWorkspacePathKey(s.projectCwd ?? s.cwd) === targetKey);
          if (list.length > 0 && !cancelled) {
            const loaded = await openSession(list[0].sessionPath).catch((err) => {
              if (!cancelled) {
                appToast.error(err instanceof Error ? err.message : String(err));
              }
              return null;
            });
            if (cancelled) return;
            if (loaded) loadedAny = true;
          } else if (startupOpts?.continueLatest && !cancelled) {
            await createNewSession(targetCwd);
            if (cancelled) return;
            loadedAny = true;
          }
        }

        if (!cancelled && startupOpts) {
          const st = useSessionStore.getState();
          if (!loadedAny && targetCwd && (startupOpts.planMode || startupOpts.goal || startupOpts.model || startupOpts.provider)) {
            await st.createNewSession(targetCwd);
            if (cancelled) return;
          }
          const latest = useSessionStore.getState();
          if (latest.current) {
            if (startupOpts.model || startupOpts.provider) {
              // Read as late as possible so setCwd's project-config refresh has had a chance to land.
              const effectiveBundle = useConfigStore.getState().bundle || initialBundle;
              const allModels = effectiveBundle.resolvedProviders.flatMap((p) => p.models);
              const wanted = (startupOpts.model || "").split(":")[0];
              const found = allModels.find((m) => {
                if (startupOpts.provider && m.provider !== startupOpts.provider) return false;
                if (!wanted) return true;
                return `${m.provider}/${m.id}` === wanted || m.id === wanted || m.name === wanted;
              });
              if (found) {
                await latest.setModel(found.provider, found.id);
                if (cancelled) return;
              }
            }
            if (startupOpts.thinking) {
              await latest.setThinkingLevel(startupOpts.thinking);
              if (cancelled) return;
            }
            if (startupOpts.planMode) {
              await latest.setPlanMode(true);
              if (cancelled) return;
            }
            if (startupOpts.goal) {
              await latest.runGoalAction("set", startupOpts.goal);
            }
          }
        }
      } catch (err) {
        if (!cancelled) {
          console.error("Bootstrap error:", err);
          setBootstrapError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retryTick]);

  return (
    <ChatImagePreviewProvider>
      {bootstrapError && (
        <div className="fixed top-10 left-1/2 -translate-x-1/2 z-50 flex items-center gap-2 rounded-xl border border-danger/35 bg-danger-bg px-3.5 py-2 text-xs text-danger shadow-lg">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span className="max-w-md truncate">{bootstrapError}</span>
          <button
            type="button"
            onClick={() => setRetryTick((n) => n + 1)}
            className="inline-flex items-center gap-1 rounded-md border border-danger/30 px-2 py-0.5 font-medium hover:bg-danger/10 cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            <span>{t("app.retry")}</span>
          </button>
          <button
            type="button"
            onClick={() => setBootstrapError(null)}
            className="p-0.5 rounded hover:bg-danger/10 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      <AppShell />
      {/* Closed modals return null anyway; gating here is what keeps their chunks unloaded. */}
      <Suspense fallback={null}>
        <SettingsHost />
        <DelayedModalHost open={shortcutsOpen} isOpen={() => useAppStore.getState().shortcutsOpen}>
          {(onClosed) => <ShortcutCheatsheetModal onClosed={onClosed} />}
        </DelayedModalHost>
        <DelayedModalHost open={commandPaletteOpen} isOpen={() => useAppStore.getState().commandPaletteOpen}>
          {(onClosed) => <CommandPalette onClosed={onClosed} />}
        </DelayedModalHost>
        <DelayedModalHost open={treeModalOpen} isOpen={() => useAppStore.getState().treeModalOpen}>
          {(onClosed) => <SessionTreeModal onClosed={onClosed} />}
        </DelayedModalHost>
        <DelayedModalHost open={sessionImportOpen} isOpen={() => useAppStore.getState().sessionImportOpen}>
          {(onClosed) => <SessionImportModal onClosed={onClosed} />}
        </DelayedModalHost>
        {subagentInspectorOpen && <SubagentInspectorModal />}
        <DelayedModalHost open={updateModalOpen} isOpen={() => useUpdateStore.getState().modalOpen}>
          {(onClosed) => <UpdateProgressModal onClosed={onClosed} />}
        </DelayedModalHost>
      </Suspense>
      <AppDialogHost />
      <ToastHost />
      <LocalFileLinkContextMenu />
    </ChatImagePreviewProvider>
  );
};

export default App;
