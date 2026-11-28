import React, { useEffect, useState } from "react";
import { AlertTriangle, RotateCcw, X } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { SettingsModal } from "@/components/settings/SettingsModal";
import { ShortcutCheatsheetModal } from "@/components/settings/ShortcutCheatsheetModal";
import { SessionTreeModal } from "@/components/tree/SessionTreeModal";
import { SubagentInspectorModal } from "@/components/chat/SubagentInspectorModal";
import { UpdateProgressModal } from "@/components/settings/UpdateProgressModal";
import { AppDialogHost } from "@/components/ui/AppDialog";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useUpdateStore } from "@/stores/useUpdateStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import type { CliStartupOptions } from "@/types/ipc";

// Cache initial CLI startup flags across React StrictMode remounts & retries
let cachedStartupPromise: Promise<CliStartupOptions | null> | null = null;
function fetchStartupOptionsOnce(): Promise<CliStartupOptions | null> {
  if (!cachedStartupPromise) {
    cachedStartupPromise = api.configGetStartupOptions().catch(() => null);
  }
  return cachedStartupPromise;
}

export const App: React.FC = () => {
  const { t } = useI18n();
  const enableContextMenu = useAppStore((s) => s.enableContextMenu);
  const autoCheckUpdates = useAppStore((s) => s.autoCheckUpdates);
  const hydrateFromPrefs = useAppStore((s) => s.hydrateFromPrefs);
  const refreshConfig = useConfigStore((s) => s.refreshConfig);
  const loadSessionList = useSessionStore((s) => s.loadSessionList);
  const openSession = useSessionStore((s) => s.openSession);
  const createNewSession = useSessionStore((s) => s.createNewSession);
  const setCwd = useWorkspaceStore((s) => s.setCwd);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    if (!autoCheckUpdates) return;
    const initialTimer = window.setTimeout(() => {
      void useUpdateStore.getState().checkForUpdates(true);
    }, 2000);
    const intervalId = window.setInterval(() => {
      void useUpdateStore.getState().checkForUpdates(true);
    }, 120_000);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(intervalId);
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
        // Load config, CLI startup options, and session list concurrently
        const [initialBundle, startupOpts] = await Promise.all([
          refreshConfig(),
          fetchStartupOptionsOnce(),
          loadSessionList(),
        ]);
        if (cancelled) return;

        hydrateFromPrefs(initialBundle.uiPrefs);
        const sessions = useSessionStore.getState().sessions;
        const targetCwd = startupOpts?.cwd || initialBundle.uiPrefs.lastCwd;

        if (targetCwd) {
          await setCwd(targetCwd).catch(() => {});
          if (cancelled) return;
        }
        const effectiveBundle = useConfigStore.getState().bundle || initialBundle;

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
          const list = sessions.filter((s) => normalizeWorkspacePathKey(s.cwd) === targetKey);
          if (list.length > 0 && !cancelled) {
            await openSession(list[0].sessionPath).catch(() => {});
            if (cancelled) return;
            loadedAny = true;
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
    <>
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
      <SettingsModal />
      <ShortcutCheatsheetModal />
      <SessionTreeModal />
      <SubagentInspectorModal />
      <UpdateProgressModal />
      <AppDialogHost />
    </>
  );
};

export default App;
