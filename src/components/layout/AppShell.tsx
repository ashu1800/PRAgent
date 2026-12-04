import React, { useEffect, useLayoutEffect, useRef } from "react";
import { DEFAULT_HOTKEYS, type HotkeyAction, useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { appToast } from "@/lib/toast";
import {
  canFitSessionPanel,
  DEFAULT_SESSION_PANEL_WIDTH,
  readCssPixelVar,
} from "@/lib/layout";
import { TitleBar } from "./TitleBar";
import { LeftSidebar } from "./LeftSidebar";
import { RightWorkbench } from "./RightWorkbench";
import { ChatView } from "@/components/chat/ChatView";
import { SessionPanel } from "@/components/chat/SessionPanel";
import { MascotWidget } from "@/components/chat/MascotWidget";
import { useBackgroundJobCallbacks } from "@/hooks/useBackgroundJobCallbacks";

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
  // Detached background jobs call the model back from here, regardless of which
  // conversation is on screen (the run updates its own session and unread badge).
  useBackgroundJobCallbacks();
  const mobileDrawerOpen = useAppStore((s) => s.mobileDrawerOpen);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const workbenchOpen = useAppStore((s) => s.workbenchOpen);
  const setWorkbenchOpen = useAppStore((s) => s.setWorkbenchOpen);
  const setTreeModalOpen = useAppStore((s) => s.setTreeModalOpen);
  const openSettings = useAppStore((s) => s.openSettings);
  const setSessionPanelFits = useAppStore((s) => s.setSessionPanelFits);
  const centerCanvasRef = useRef<HTMLDivElement>(null);

  const sessionPath = useSessionStore((s) => s.current?.sessionPath);
  const isEmptySession = useSessionStore(
    (s) => !s.current || (s.current.linearEntries.length === 0 && !s.streaming)
  );
  const hotkeys = useAppStore((s) => s.hotkeys);
  const recordSessionVisit = useAppStore((s) => s.recordSessionVisit);

  useEffect(() => {
    if (sessionPath) {
      recordSessionVisit(sessionPath);
    }
  }, [sessionPath, recordSessionVisit]);

  useEffect(() => {
    const resolved: Record<HotkeyAction, string> = {
      ...DEFAULT_HOTKEYS,
      ...(hotkeys as Partial<Record<HotkeyAction, string>>),
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const appState = useAppStore.getState();
      const sessState = useSessionStore.getState();
      const cfgBundle = useConfigStore.getState().bundle;
      const cwd = useWorkspaceStore.getState().projectCwd;
      const targetEl = e.target as HTMLElement | null;
      const inTerminal = Boolean(targetEl?.closest(".xterm"));
      const hasModal = Boolean(
        appState.settingsOpen ||
          appState.treeModalOpen ||
          appState.commandPaletteOpen ||
          appState.shortcutsOpen ||
          document.querySelector('[aria-modal="true"]')
      );
      const inEditable = Boolean(
        targetEl?.closest("input, textarea, select, [contenteditable='true']")
      );
      // Terminal toggle (Ctrl+`) still closes the terminal even while xterm has focus.
      if (!hasModal && matchesHotkey(e, resolved.toggleTerminalPane)) {
        e.preventDefault();
        if (appState.workbenchOpen && appState.activeWorkbenchTab === "terminal") {
          setWorkbenchOpen(false);
        } else {
          appState.setActiveWorkbenchTab("terminal");
        }
        return;
      }
      // The terminal owns every other key (vim, Ctrl+B in tmux, Ctrl+\ SIGQUIT, ...): never act on it.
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
        if (appState.treeModalOpen) {
          appState.setTreeModalOpen(false);
          return;
        }
      }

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

      const cycleModel = async (delta: 1 | -1) => {
        if (!cfgBundle) return;
        const allConfigured = cfgBundle.resolvedProviders.flatMap((p) => p.models);
        const scoped = cfgBundle.effectiveSettings.enabledModels;
        const candidates =
          scoped && scoped.length > 0
            ? allConfigured.filter((m) => {
                const full = `${m.provider}/${m.id}`.toLowerCase();
                const mid = m.id.toLowerCase();
                return scoped.some((raw) => {
                  const p = raw.trim().toLowerCase();
                  if (!p) return false;
                  if (p.endsWith("/*")) return m.provider.toLowerCase() === p.slice(0, -2);
                  return p.includes("/") ? full === p : mid === p;
                });
              })
            : allConfigured;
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

      if (matchesHotkey(e, resolved.toggleWorkbench)) {
        e.preventDefault();
        if (appState.workbenchOpen) {
          setWorkbenchOpen(false);
        } else if (appState.sessionStatusOpen) {
          appState.setSessionStatusOpen(false);
        } else {
          setWorkbenchOpen(true);
        }
      } else if (matchesHotkey(e, resolved.toggleDiffPane)) {
        e.preventDefault();
        if (appState.workbenchOpen && appState.activeWorkbenchTab === "changes") {
          setWorkbenchOpen(false);
        } else {
          appState.setActiveWorkbenchTab("changes");
        }
      } else if (matchesHotkey(e, resolved.toggleTranscriptView)) {
        e.preventDefault();
        appState.toggleTranscriptExpanded();
      } else if (
        !appState.settingsOpen &&
        !appState.treeModalOpen &&
        matchesHotkey(e, resolved.cycleModelBackward)
      ) {
        e.preventDefault();
        cycleModel(-1);
      } else if (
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
        e.preventDefault();
        sessState.togglePlanMode();
      } else if (matchesHotkey(e, resolved.toggleSidebar)) {
        e.preventDefault();
        appState.toggleSidebar();
      } else if (matchesHotkey(e, resolved.newSession) && cwd) {
        e.preventDefault();
        sessState.createNewSession(cwd);
      } else if (matchesHotkey(e, resolved.openTree) && sessState.current) {
        e.preventDefault();
        setTreeModalOpen(!appState.treeModalOpen);
      } else if (matchesHotkey(e, resolved.openSettings)) {
        e.preventDefault();
        openSettings("general");
      } else if (
        !inTerminal &&
        matchesHotkey(e, resolved.compactSession) &&
        sessState.current &&
        !sessState.isRunning
      ) {
        e.preventDefault();
        sessState.compactNow();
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
  }, [hotkeys, setWorkbenchOpen, setTreeModalOpen, openSettings]);

  useLayoutEffect(() => {
    const el = centerCanvasRef.current;
    if (!el) return;

    const measure = (width: number) => {
      if (width <= 0) {
        setSessionPanelFits(false);
        return;
      }
      const panelWidth = readCssPixelVar(
        document.documentElement,
        "--ui-details-w",
        DEFAULT_SESSION_PANEL_WIDTH
      );
      const currentFits = useAppStore.getState().sessionPanelFits;
      setSessionPanelFits(canFitSessionPanel(width, panelWidth, currentFits));
    };

    measure(el.clientWidth);

    if (typeof ResizeObserver === "undefined") {
      const onResize = () => measure(el.clientWidth);
      window.addEventListener("resize", onResize);
      return () => window.removeEventListener("resize", onResize);
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      const nextWidth = entry ? entry.contentRect.width : el.clientWidth;
      measure(nextWidth);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [setSessionPanelFits]);

  const isHeroPhase = isEmptySession;

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-sidebar text-tx-primary">
      {/* Frameless Custom Titlebar (36px) */}
      <TitleBar />

      {/* Main Body */}
      <div className="relative flex flex-1 min-h-0 overflow-hidden">
        {/* Desktop Left Sidebar */}
        <div className="relative z-10 hidden md:flex shrink-0">
          <LeftSidebar />
        </div>

        {/* Mobile Drawer Sidebar (<768px) */}
        {mobileDrawerOpen && (
          <div className="fixed inset-0 z-50 flex md:hidden">
            <div
              className="pragent-animate-backdrop fixed inset-0 bg-black/30 backdrop-blur-[1px]"
              onClick={() => setMobileDrawerOpen(false)}
            />
            <div className="pragent-animate-drawer relative z-10 flex h-full">
              <LeftSidebar forceExpanded onCloseDrawer={() => setMobileDrawerOpen(false)} />
            </div>
          </div>
        )}

        {/* Center Canvas (borderless against sidebar; background contrast only) */}
        <div
          ref={centerCanvasRef}
          className="relative flex flex-1 min-w-0 flex-col bg-canvas overflow-hidden"
        >
          <div className="flex min-h-0 min-w-0 flex-1">
            <ChatView isHeroPhase={isHeroPhase} />
            <SessionPanel />
          </div>
          <MascotWidget isHeroPhase={isHeroPhase} />
        </div>

        {/* Right Multi-tab Workbench kept mounted to preserve live PTY terminals */}
        <RightWorkbench visible={workbenchOpen} />
      </div>
    </div>
  );
};
