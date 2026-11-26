import React, { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  PanelLeft,
  Minus,
  Square,
  Copy,
  X,
  FolderOpen,
  Settings,
  SquarePen,
  Sun,
  Moon,
  Monitor,
  Languages,
  MoreHorizontal,
  Terminal,
  Files,
  GitCompare,
  Cpu,
  Activity,
} from "lucide-react";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";

export const TitleBar: React.FC = () => {
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const openSettings = useAppStore((s) => s.openSettings);
  const pushRecentCwd = useAppStore((s) => s.pushRecentCwd);
  const setActiveWorkbenchTab = useAppStore((s) => s.setActiveWorkbenchTab);
  const activeWorkbenchTab = useAppStore((s) => s.activeWorkbenchTab);
  const workbenchOpen = useAppStore((s) => s.workbenchOpen);
  const setWorkbenchOpen = useAppStore((s) => s.setWorkbenchOpen);
  const sessionStatusOpen = useAppStore((s) => s.sessionStatusOpen);
  const setSessionStatusOpen = useAppStore((s) => s.setSessionStatusOpen);
  const { locale, setLocale, t } = useI18n();
  const createNewSession = useSessionStore((s) => s.createNewSession);
  const currentSession = useSessionStore((s) => s.current);
  const hasActiveConversation = Boolean(
    currentSession?.linearEntries.some(
      (entry) => entry.kind === "message" && entry.message.role === "user"
    )
  );
  const cwd = useWorkspaceStore((s) => s.cwd);
  const setCwd = useWorkspaceStore((s) => s.setCwd);

  const [maximized, setMaximized] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    const win = getCurrentWindow();
    win.isMaximized().then(setMaximized).catch(() => {});
    const unlistenPromise = win.onResized(() => {
      win.isMaximized().then(setMaximized).catch(() => {});
    });
    return () => {
      unlistenPromise.then((u) => u()).catch(() => {});
    };
  }, []);

  const appWin = getCurrentWindow();

  const handleOpenFolder = async () => {
    setMenuOpen(false);
    const picked = await api.workspacePickDirectory();
    if (!picked) return;
    pushRecentCwd(picked);
    await setCwd(picked);
    await createNewSession(picked);
  };

  const handleNewSession = async () => {
    setMenuOpen(false);
    if (!cwd) {
      await handleOpenFolder();
    } else {
      await createNewSession(cwd);
    }
  };

  const cycleTheme = () => {
    const next = theme === "system" ? "light" : theme === "light" ? "dark" : "system";
    setTheme(next);
  };

  const themeLabel =
    theme === "light"
      ? t("settings.theme.light")
      : theme === "dark"
      ? t("settings.theme.dark")
      : t("settings.theme.system");

  const iconButton =
    "flex h-8 w-8 items-center justify-center rounded-lg text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary";

  return (
    <div className="relative flex h-11 shrink-0 items-center justify-between bg-sidebar pl-2 pr-0 select-none z-40">
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={toggleSidebar}
          className={`${iconButton} ${sidebarCollapsed ? "" : "bg-hover text-tx-primary"}`}
          title={sidebarCollapsed ? t("win.expandSidebar") : t("win.collapseSidebar")}
        >
          <PanelLeft className="h-[15px] w-[15px]" />
        </button>

        <div className="mx-1 h-4 w-[0.5px] bg-bd-subtle" />

        <button
          type="button"
          onClick={handleNewSession}
          className={iconButton}
          title={t("menu.newSession")}
        >
          <SquarePen className="h-[15px] w-[15px]" />
        </button>

        <button
          type="button"
          onClick={handleOpenFolder}
          className={iconButton}
          title={t("menu.openWorkspace")}
        >
          <FolderOpen className="h-[15px] w-[15px]" />
        </button>

        <div className="relative">
          <button
            type="button"
            onClick={() => setMenuOpen((open) => !open)}
            className={`${iconButton} ${menuOpen ? "bg-hover text-tx-primary" : ""}`}
            title={t("menu.app")}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
          >
            <MoreHorizontal className="h-[16px] w-[16px]" />
          </button>

          {menuOpen && (
            <>
              <div className="fixed inset-0 z-40" onClick={() => setMenuOpen(false)} />
              <div className="absolute left-0 top-full z-50 mt-1 w-56 rounded-xl bg-elevated p-1.5 text-xs text-tx-primary dsw-shadow-popover">
                <button
                  type="button"
                  onClick={handleNewSession}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  <SquarePen className="h-3.5 w-3.5 text-tx-tertiary" />
                  <span>{t("menu.newSession")}</span>
                </button>
                <button
                  type="button"
                  onClick={handleOpenFolder}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  <FolderOpen className="h-3.5 w-3.5 text-tx-tertiary" />
                  <span>{t("menu.openWorkspace")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    openSettings("models");
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  <Settings className="h-3.5 w-3.5 text-tx-tertiary" />
                  <span>{t("menu.modelsAndKeys")}</span>
                </button>
                <div className="my-1 border-t-[0.5px] border-bd-subtle" />
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    cycleTheme();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  {theme === "light" ? (
                    <Sun className="h-3.5 w-3.5 text-tx-tertiary" />
                  ) : theme === "dark" ? (
                    <Moon className="h-3.5 w-3.5 text-tx-tertiary" />
                  ) : (
                    <Monitor className="h-3.5 w-3.5 text-tx-tertiary" />
                  )}
                  <span>{t("menu.switchTheme")} ({themeLabel})</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setLocale(locale === "zh-CN" ? "en" : "zh-CN");
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  <Languages className="h-3.5 w-3.5 text-tx-tertiary" />
                  <span>{t("menu.switchLang")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    useAppStore
                      .getState()
                      .setWorkbenchOpen(!useAppStore.getState().workbenchOpen);
                  }}
                  className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  <span>{t("menu.toggleWorkbench")}</span>
                  <span className="font-mono text-[10px] text-tx-muted">Ctrl+B</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    openSettings("general");
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  <Settings className="h-3.5 w-3.5 text-tx-tertiary" />
                  <span>{t("sidebar.settings")}</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      <div
        data-tauri-drag-region
        onDoubleClick={() => appWin.toggleMaximize().catch(() => {})}
        className="h-full flex-1 cursor-default"
      />

      <div className="flex items-center gap-0.5">
        {[
          { id: "files" as const, label: t("wb.tab.files"), Icon: Files },
          { id: "changes" as const, label: t("wb.tab.changes"), Icon: GitCompare },
          { id: "terminal" as const, label: t("wb.tab.terminal"), Icon: Terminal },
          { id: "context" as const, label: t("wb.tab.context"), Icon: Cpu },
        ].map(({ id, label, Icon }) => {
          const active = workbenchOpen && activeWorkbenchTab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => {
                if (active) {
                  setWorkbenchOpen(false);
                } else {
                  setActiveWorkbenchTab(id);
                }
              }}
              className={`${iconButton} ${
                active ? "bg-hover text-accent" : ""
              }`}
              title={label}
              aria-label={label}
              aria-pressed={active}
            >
              <Icon className="h-[15px] w-[15px]" />
            </button>
          );
        })}
        {hasActiveConversation && (
          <button
            type="button"
            onClick={() => setSessionStatusOpen(!sessionStatusOpen)}
            className={`${iconButton} ${
              sessionStatusOpen ? "bg-hover text-accent" : ""
            }`}
            title={t("session.panel.title")}
            aria-label={t("session.panel.title")}
            aria-pressed={sessionStatusOpen}
          >
            <Activity className="h-[15px] w-[15px]" />
          </button>
        )}
      </div>

      <div className="mx-1 h-4 w-[0.5px] bg-bd-subtle" />

      <div className="-mr-2.5 flex h-full items-center">
        <button
          type="button"
          onClick={() => appWin.minimize().catch(() => {})}
          className="flex h-full w-11 items-center justify-center text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
          title={t("win.minimize")}
        >
          <Minus className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={() => appWin.toggleMaximize().catch(() => {})}
          className="flex h-full w-11 items-center justify-center text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
          title={maximized ? t("win.restore") : t("win.maximize")}
        >
          {maximized ? <Copy className="h-3 w-3" /> : <Square className="h-3 w-3" />}
        </button>
        <button
          type="button"
          onClick={() => appWin.close().catch(() => {})}
          className="flex h-full w-11 items-center justify-center text-tx-secondary transition-colors hover:bg-[#e81123] hover:text-white"
          title={t("win.close")}
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
};
