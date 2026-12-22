import React, { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { DEFAULT_HOTKEYS, type HotkeyAction, useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionLive, useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { focusComposer } from "@/lib/composerDraft";
import { appToast } from "@/lib/toast";
import { filterScopedModels } from "@/lib/agentHelpers";
import { TitleBar } from "./TitleBar";
import { LeftSidebar } from "./LeftSidebar";
import { MainViewHost } from "./MainViewHost";
import { useCanvasScene } from "./useCanvasScene";
import { useCanvasOutline } from "./useCanvasOutline";
import { ChatSurface } from "@/components/chat/ChatSurface";
import { useBackgroundJobCallbacks } from "@/hooks/useBackgroundJobCallbacks";
import { useFullscreenHotkey } from "@/hooks/useFullscreenHotkey";

const SessionSettingsDialog = lazy(() =>
  import("@/components/settings/SessionSettingsDialog").then((m) => ({ default: m.SessionSettingsDialog }))
);
const RemoteWorkspaceDialog = lazy(() => import("@/components/workbench/RemoteWorkspaceDialog"));

function matchesHotkey(e: KeyboardEvent, combo: string): boolean {
  if (!combo) return false;
  const parts = combo.split("+").map((p) => p.trim().toLowerCase());
  const keyTarget = parts[parts.length - 1];
  const wantMod = parts.includes("mod");
  const wantCtrl = parts.includes("ctrl");
  const wantShift = parts.includes("shift");
  const wantAlt = parts.includes("alt");

  const hasMod = e.ctrlKey || e.metaKey;
  if (wantMod !== hasMod && !(wantCtrl && e.ctrlKey)) return false;
  if (wantCtrl && !e.ctrlKey) return false;
  if (wantShift !== e.shiftKey) return false;
  if (wantAlt !== e.altKey) return false;

  const actual = e.key.toLowerCase();
  if (keyTarget === "escape") return actual === "escape";
  if (keyTarget === "tab") return actual === "tab" || e.code === "Tab";
  if (keyTarget === "`" && e.code === "Backquote") return true;
  return actual === keyTarget;
}

export const AppShell: React.FC = () => {
  const [remoteWorkspace, setRemoteWorkspace] = useState<"ssh" | "wsl">();
  const canvasRef = useRef<HTMLDivElement>(null);
  const outlineRef = useRef<SVGPathElement>(null);
  useCanvasOutline(canvasRef, outlineRef);
  // Detached background jobs call the model back from here, regardless of which
  // conversation is on screen (the run updates its own session and unread badge).
  useBackgroundJobCallbacks();
  useFullscreenHotkey();
  const sessionSettingsOpen = useAppStore((s) => s.sessionSettingsOpen);
  const mobileDrawerOpen = useAppStore((s) => s.mobileDrawerOpen);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const requestedView = useAppStore((s) => s.activeMainView);
  const setCurrentSessionId = useAppStore((s) => s.setCurrentSessionId);
  const setTreeModalOpen = useAppStore((s) => s.setTreeModalOpen);
  const openSettings = useAppStore((s) => s.openSettings);

  const sessionPath = useSessionStore((s) => s.current?.sessionPath);
  const currentSessionId = useSessionStore((s) => s.current?.sessionId ?? null);
  const hasNoEntries = useSessionStore((s) => !s.current?.linearEntries.length);
  const streaming = useSessionLive((s) => Boolean(s.streaming), hasNoEntries);
  const isEmptySession = hasNoEntries && !streaming;
  const hotkeys = useAppStore((s) => s.hotkeys);
  const recordSessionVisit = useAppStore((s) => s.recordSessionVisit);

  useLayoutEffect(() => {
    setCurrentSessionId(currentSessionId);
  }, [currentSessionId, setCurrentSessionId]);

  useEffect(() => {
    if (sessionPath) {
      recordSessionVisit(sessionPath);
    }
  }, [sessionPath, recordSessionVisit]);

  useLayoutEffect(() => {
    const resolved: Record<HotkeyAction, string> = {
      ...DEFAULT_HOTKEYS,
      ...(hotkeys as Partial<Record<HotkeyAction, string>>),
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const appState = useAppStore.getState();
      const targetEl = e.target as HTMLElement | null;
      const inTerminal = Boolean(targetEl?.closest(".xterm"));
      const inEditable = Boolean(
        targetEl?.closest("input, textarea, select, [contenteditable='true']")
      );
      // xterm 和编辑器优先处理自己的组合键。
      if (inTerminal) return;
      const inComposerInput = Boolean(targetEl?.closest("[data-composer-input]"));
      const isNonPrintablePlanHotkey =
        inComposerInput &&
        !appState.settingsOpen &&
        !appState.treeModalOpen &&
        (e.key.length > 1 || e.ctrlKey || e.metaKey || e.altKey) &&
        matchesHotkey(e, resolved.togglePlanMode);
      if (
        inEditable &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        e.key !== "Escape" &&
        !isNonPrintablePlanHotkey
      ) {
        return;
      }

      if (e.key === "Escape") {
        if (appState.commandPaletteOpen) {
          appState.setCommandPaletteOpen(false);
          return;
        }
        if (appState.shortcutsOpen) {
          appState.setShortcutsOpen(false);
          return;
        }
        if (appState.settingsOpen) {
          appState.closeSettings();
          return;
        }
        if (appState.sessionSettingsOpen) {
          appState.setSessionSettingsOpen(false);
          return;
        }
        if (appState.treeModalOpen) {
          appState.setTreeModalOpen(false);
          return;
        }
      }

      if (inEditable && !inComposerInput) return;

      // 先让编辑器处理普通按键，避免每输入一个字都在整页历史中查找弹窗。
      const hasModal = Boolean(
        appState.settingsOpen ||
          appState.treeModalOpen ||
          appState.commandPaletteOpen ||
          appState.shortcutsOpen ||
          appState.sessionSettingsOpen ||
          document.querySelector('[aria-modal="true"]')
      );

      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        if (hasModal && !appState.commandPaletteOpen) return;
        e.preventDefault();
        appState.toggleCommandPalette();
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === "/") {
        if (hasModal && !appState.shortcutsOpen) return;
        e.preventDefault();
        appState.toggleShortcuts();
        return;
      }

      if (hasModal) return;

      const sessState = useSessionStore.getState();
      const cfgBundle = useConfigStore.getState().bundle;
      const cwd = useWorkspaceStore.getState().projectCwd;
      const cycleModel = async (delta: 1 | -1) => {
        if (!cfgBundle) return;
        const allConfigured = cfgBundle.resolvedProviders.flatMap((p) => p.models);
        const candidates = filterScopedModels(
          allConfigured,
          cfgBundle.effectiveSettings.enabledModels
        );
        if (candidates.length === 0) return;
        const curIdx = candidates.findIndex(
          (m) =>
            m.provider === sessState.current?.activeProvider &&
            m.id === sessState.current?.activeModelId
        );
        const nextIdx =
          curIdx < 0
            ? 0
            : (curIdx + delta + candidates.length) % candidates.length;
        const target = candidates[nextIdx];
        if (!sessState.current && cwd) {
          await sessState.createNewSession(cwd, target.provider, target.id);
        } else if (sessState.current) {
          await sessState.setModel(target.provider, target.id);
        }
      };

      if (
        !inEditable &&
        !appState.settingsOpen &&
        !appState.treeModalOpen &&
        e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        (e.key === "ArrowLeft" || e.key === "ArrowRight")
      ) {
        const targetPath = appState.navigateSessionHistory(e.key === "ArrowLeft" ? -1 : 1);
        if (targetPath) {
          e.preventDefault();
          void sessState.openSession(targetPath).catch((err) => {
            appToast.error(err instanceof Error ? err.message : String(err));
          });
        }
        return;
      }

      if (!inEditable && matchesHotkey(e, resolved.toggleTerminalPane)) {
        e.preventDefault();
        appState.setActiveMainView("terminal");
      } else if (!inEditable && matchesHotkey(e, resolved.toggleWorkbench)) {
        e.preventDefault();
        appState.toggleRecentToolView();
      } else if (!inEditable && matchesHotkey(e, resolved.toggleDiffPane)) {
        e.preventDefault();
        appState.setActiveMainView("changes");
      } else if (
        !inEditable &&
        appState.activeMainView === "chat" &&
        matchesHotkey(e, resolved.toggleTranscriptView)
      ) {
        e.preventDefault();
        appState.toggleTranscriptExpanded();
      } else if (
        !inEditable &&
        !appState.settingsOpen &&
        !appState.treeModalOpen &&
        matchesHotkey(e, resolved.cycleModelBackward)
      ) {
        e.preventDefault();
        cycleModel(-1);
      } else if (
        !inEditable &&
        !appState.settingsOpen &&
        !appState.treeModalOpen &&
        matchesHotkey(e, resolved.cycleModelForward)
      ) {
        e.preventDefault();
        cycleModel(1);
      } else if (
        !inTerminal &&
        !appState.settingsOpen &&
        !appState.treeModalOpen &&
        matchesHotkey(e, resolved.togglePlanMode)
      ) {
        // 回看消息、切换导航焦点时，Shift+Tab 应退回上一个控件。
        if (e.key === "Tab" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey &&
            targetEl?.closest("[data-turn-id], [data-titlebar-chrome], aside, [data-sidebar-menu]")) return;
        e.preventDefault();
        sessState.togglePlanMode();
      } else if (!inEditable && matchesHotkey(e, resolved.toggleSidebar)) {
        e.preventDefault();
        appState.toggleSidebar();
      } else if (!inEditable && matchesHotkey(e, resolved.newSession) && cwd) {
        e.preventDefault();
        sessState.createNewSession(cwd);
      } else if (!inEditable && matchesHotkey(e, resolved.openTree) && sessState.current) {
        e.preventDefault();
        setTreeModalOpen(!appState.treeModalOpen);
      } else if (!inEditable && matchesHotkey(e, resolved.openSettings)) {
        e.preventDefault();
        openSettings("general");
      } else if (
        !inEditable &&
        !inTerminal &&
        matchesHotkey(e, resolved.compactSession) &&
        sessState.current &&
        !sessState.isRunning
      ) {
        e.preventDefault();
        sessState.compactNow();
      } else if (!inEditable && matchesHotkey(e, resolved.focusComposer)) {
        e.preventDefault();
        focusComposer();
      } else if (
        // Esc inside a secondary input (title rename, inline editors) means
        // "cancel that edit", not "abort the agent run". The main composer
        // keeps Esc-to-abort.
        !(
          inEditable &&
          e.key === "Escape" &&
          !targetEl?.closest("[data-composer-input]")
        ) &&
        !e.defaultPrevented &&
        matchesHotkey(e, resolved.abortRun) &&
        sessState.isRunning
      ) {
        e.preventDefault();
        sessState.abortRun();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hotkeys, setTreeModalOpen, openSettings]);

  const { view: activeMainView, home: isHeroPhase } = useCanvasScene(requestedView, isEmptySession);

  return (
    <div className="relative flex h-screen w-screen flex-col overflow-hidden bg-sidebar text-tx-primary">
      <svg aria-hidden="true" className="pragent-canvas-outline pointer-events-none absolute inset-0 h-full w-full">
        <path ref={outlineRef} strokeWidth={1} />
      </svg>
      {/* Frameless Custom Titlebar (40px) */}
      <TitleBar />
      {sessionSettingsOpen && <Suspense fallback={null}><SessionSettingsDialog /></Suspense>}
      {remoteWorkspace && (
        <Suspense fallback={null}>
          <RemoteWorkspaceDialog
            key={remoteWorkspace}
            mode={remoteWorkspace}
            onClose={() => setRemoteWorkspace(undefined)}
          />
        </Suspense>
      )}

      {/* Main Body */}
      <div className="relative flex flex-1 min-h-0 overflow-hidden">
        {/* Desktop Left Sidebar */}
        <div className="pragent-desktop-sidebar relative z-10 hidden md:flex shrink-0">
          <LeftSidebar onOpenRemoteWorkspace={setRemoteWorkspace} />
        </div>

        {/* Mobile Drawer Sidebar (<768px) */}
        {mobileDrawerOpen && (
          <div className="fixed inset-0 z-50 flex md:hidden">
            <div
              className="pragent-animate-backdrop fixed inset-0 bg-black/30 backdrop-blur-[1px]"
              onClick={() => setMobileDrawerOpen(false)}
            />
            <div className="pragent-animate-drawer relative z-10 flex h-full">
              <LeftSidebar
                forceExpanded
                onCloseDrawer={() => setMobileDrawerOpen(false)}
                onOpenRemoteWorkspace={setRemoteWorkspace}
              />
            </div>
          </div>
        )}

        {/* Center Canvas: inset card floating on the app backdrop (gutter + rounded corners + hairline border) */}
        <div className="relative flex flex-1 min-w-0 flex-col p-2 pt-0">
          <div ref={canvasRef} className="pragent-main-canvas relative flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden rounded-[var(--ui-radius-canvas)] border border-transparent">
            {/* 保留实际尺寸，避免隐藏时滚动锚点和输入框被重新测量为零。 */}
            <div
              id="main-view-chat"
              role="tabpanel"
              aria-labelledby="main-tab-chat"
              inert={activeMainView !== "chat"}
              className={`absolute inset-0 flex min-h-0 min-w-0 ${activeMainView === "chat" ? "" : "invisible"}`}
            >
              <ChatSurface isHeroPhase={isHeroPhase} />
            </div>
            <MainViewHost activeView={activeMainView} />
          </div>
        </div>
      </div>
    </div>
  );
};
