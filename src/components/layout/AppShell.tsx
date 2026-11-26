import React, { useEffect } from "react";
import { PanelLeft, PanelRight, GitBranch, MoreHorizontal, ListTree } from "lucide-react";
import { DEFAULT_HOTKEYS, type HotkeyAction, useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useI18n } from "@/lib/i18n";
import { TitleBar } from "./TitleBar";
import { LeftSidebar } from "./LeftSidebar";
import { RightWorkbench } from "./RightWorkbench";
import { ChatView } from "@/components/chat/ChatView";
import { SessionPanel } from "@/components/chat/SessionPanel";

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
  return actual === keyTarget;
}

export const AppShell: React.FC = () => {
  const mobileDrawerOpen = useAppStore((s) => s.mobileDrawerOpen);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const workbenchOpen = useAppStore((s) => s.workbenchOpen);
  const setWorkbenchOpen = useAppStore((s) => s.setWorkbenchOpen);
  const sessionPanelOpen = useAppStore((s) => s.sessionPanelOpen);
  const setSessionPanelOpen = useAppStore((s) => s.setSessionPanelOpen);
  const setTreeModalOpen = useAppStore((s) => s.setTreeModalOpen);
  const openSettings = useAppStore((s) => s.openSettings);

  const current = useSessionStore((s) => s.current);
  const streaming = useSessionStore((s) => s.streaming);
  const renameSession = useSessionStore((s) => s.renameSession);
  const hotkeys = useAppStore((s) => s.hotkeys);
  const { t } = useI18n();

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
      const cwd = useWorkspaceStore.getState().cwd;
      const targetEl = e.target as HTMLElement | null;
      const inTerminal = Boolean(targetEl?.closest(".xterm"));
      const inEditable = Boolean(
        targetEl?.closest("input, textarea, select, [contenteditable='true']")
      );
      if (inEditable && !e.ctrlKey && !e.metaKey && !e.altKey && e.key !== "Escape") {
        return;
      }

      if (e.key === "Escape") {
        if (appState.settingsOpen) {
          appState.closeSettings();
          return;
        }
        if (appState.treeModalOpen) {
          appState.setTreeModalOpen(false);
          return;
        }
      }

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

      if (matchesHotkey(e, resolved.toggleWorkbench)) {
        e.preventDefault();
        setWorkbenchOpen(!appState.workbenchOpen);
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
      } else if (matchesHotkey(e, resolved.abortRun) && sessState.isRunning) {
        e.preventDefault();
        sessState.abortRun();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hotkeys, setWorkbenchOpen, setTreeModalOpen, openSettings]);

  const handleRename = async () => {
    if (!current) return;
    const next = window.prompt(t("header.renamePrompt"), current.name || "");
    if (next && next.trim()) {
      await renameSession(next.trim());
    }
  };

  const isHeroPhase =
    !current || (current.linearEntries.length === 0 && !streaming);

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-sidebar text-tx-primary">
      {/* DSH Windows Frameless Custom Titlebar (36px) */}
      <TitleBar />

      {/* Main 3-Column Body */}
      <div className="relative flex flex-1 min-h-0 overflow-hidden">
        {/* Desktop Left Sidebar (borderless flush into rounded center canvas) */}
        <div className="hidden md:flex shrink-0">
          <LeftSidebar />
        </div>

        {/* Mobile Drawer Sidebar (<768px) */}
        {mobileDrawerOpen && (
          <div className="fixed inset-0 z-50 flex md:hidden">
            <div
              className="fixed inset-0 bg-black/30 backdrop-blur-[1px]"
              onClick={() => setMobileDrawerOpen(false)}
            />
            <div className="relative z-10 flex h-full">
              <LeftSidebar forceExpanded onCloseDrawer={() => setMobileDrawerOpen(false)} />
            </div>
          </div>
        )}

        {/* Center Canvas with signature DSH 16px Top-Left Rounded Corner */}
        <div className="relative flex flex-1 min-w-0 flex-col bg-canvas md:rounded-tl-[16px] overflow-hidden shadow-[inset_0_0_0_0.5px_var(--dsw-border-subtle)]">
          {/* DSH Conversation Header (46px) */}
          <header
            className={`flex h-[46px] shrink-0 items-center justify-between px-5 gap-3 ${
              isHeroPhase ? "" : "border-b-[0.5px] border-bd-subtle"
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={() => setMobileDrawerOpen(true)}
                className="md:hidden p-1.5 rounded-lg text-tx-secondary hover:bg-hover"
                title={t("header.openSidebar")}
              >
                <PanelLeft className="w-4 h-4" />
              </button>

              {!isHeroPhase && current && (
                <div className="flex items-center gap-2.5 min-w-0">
                  <button
                    type="button"
                    onClick={handleRename}
                    className="truncate text-[14px] font-medium text-tx-primary hover:text-accent transition-colors text-left"
                    title={t("header.clickToRename")}
                  >
                    {current.name || t("header.untitledSession")}
                  </button>
                </div>
              )}
            </div>

            {/* Trailing Header Controls (Tree / Settings / RightPanel) matching DSH screenshot */}
            <div className="flex items-center gap-1 shrink-0">
              {current && (
                <button
                  type="button"
                  onClick={() => setTreeModalOpen(true)}
                  className="flex h-7 w-7 items-center justify-center rounded-lg text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors"
                  title={`${t("header.treeTooltip")} (${current.totalEntries})`}
                >
                  <GitBranch className="w-[15px] h-[15px] text-accent" />
                </button>
              )}

              {current && (
                <button
                  type="button"
                  onClick={() => setSessionPanelOpen(!sessionPanelOpen)}
                  className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                    sessionPanelOpen
                      ? "bg-hover text-accent"
                      : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
                  }`}
                  title={
                    sessionPanelOpen
                      ? t("header.sessionPanelHide")
                      : t("header.sessionPanelShow")
                  }
                >
                  <ListTree className="w-[15px] h-[15px]" />
                </button>
              )}

              <button
                type="button"
                onClick={() => openSettings("models")}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors"
                title={t("header.settingsTooltip")}
              >
                <MoreHorizontal className="w-[15px] h-[15px]" />
              </button>

              <button
                type="button"
                onClick={() => setWorkbenchOpen(!workbenchOpen)}
                className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                  workbenchOpen
                    ? "bg-hover text-accent"
                    : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
                }`}
                title={t("header.workbenchTooltip")}
              >
                <PanelRight className="w-[15px] h-[15px]" />
              </button>
            </div>
          </header>

          <div className="flex min-h-0 min-w-0 flex-1">
            <ChatView isHeroPhase={isHeroPhase} />
            {current && sessionPanelOpen && (
              <SessionPanel onClose={() => setSessionPanelOpen(false)} />
            )}
          </div>
        </div>

        {/* Right Multi-tab Workbench kept mounted to preserve live PTY terminals */}
        <RightWorkbench visible={workbenchOpen} />
      </div>
    </div>
  );
};
