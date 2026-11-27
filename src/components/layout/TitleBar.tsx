import React, { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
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
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Pencil,
  Trash2,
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
  const renameSession = useSessionStore((s) => s.renameSession);
  const deleteSession = useSessionStore((s) => s.deleteSession);
  const hasActiveConversation = Boolean(
    currentSession?.linearEntries.some(
      (entry) => entry.kind === "message" && entry.message.role === "user"
    )
  );
  const cwd = useWorkspaceStore((s) => s.cwd);
  const setCwd = useWorkspaceStore((s) => s.setCwd);

  const [maximized, setMaximized] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [titleMenuOpen, setTitleMenuOpen] = useState(false);
  const [openInOpen, setOpenInOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!renaming) return;
    const input = renameInputRef.current;
    input?.focus();
    input?.select();
  }, [renaming]);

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

  const closeTitleMenu = () => {
    setTitleMenuOpen(false);
    setOpenInOpen(false);
  };

  const handleRenameSession = async () => {
    if (!currentSession) return;
    closeTitleMenu();
    setRenameValue(currentSession.name || "");
    setRenaming(true);
  };

  const commitRename = async () => {
    if (!renaming) return;
    const next = renameValue.trim();
    setRenaming(false);
    if (!next || next === (currentSession?.name || "")) return;
    try {
      await renameSession(next);
    } catch (err) {
      console.error("Failed to rename session:", err);
    }
  };

  const cancelRename = () => {
    setRenameValue("");
    setRenaming(false);
  };

  const handleDeleteSession = async () => {
    if (!currentSession) return;
    closeTitleMenu();
    if (!window.confirm(t("session.menu.deleteConfirm"))) return;
    try {
      await deleteSession(currentSession.sessionPath);
    } catch (err) {
      console.error("Failed to delete session:", err);
    }
  };

  const handleOpenSessionPath = async (target: "explorer" | "vscode") => {
    const sessionPath = currentSession?.cwd || cwd;
    closeTitleMenu();
    if (!sessionPath) return;
    try {
      if (target === "explorer") {
        await api.workspaceOpenDir(sessionPath);
      } else {
        await openUrl(`vscode://file/${encodeURI(sessionPath.replace(/\\/g, "/"))}`);
      }
    } catch (err) {
      console.error(`Failed to open session in ${target}:`, err);
    }
  };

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
              <div className="absolute left-0 top-full z-50 mt-1 w-56 rounded-xl border-[0.5px] border-bd-strong bg-elevated p-1.5 text-xs text-tx-primary dsw-shadow-popover">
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

      {currentSession && (
        <div
          className="relative min-w-0"
          style={{ marginLeft: sidebarCollapsed ? 8 : 112 }}
        >
          {renaming ? (
            <input
              ref={renameInputRef}
              value={renameValue}
              onChange={(event) => setRenameValue(event.target.value)}
              onBlur={() => {
                void commitRename();
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void commitRename();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  cancelRename();
                }
              }}
              className="w-[240px] max-w-[300px] rounded-lg border border-bd-focus bg-surface px-2 py-1 text-[13px] font-medium text-tx-primary outline-none"
              aria-label={t("sidebar.renameSession")}
            />
          ) : (
            <button
              type="button"
              onClick={() => {
                setTitleMenuOpen((open) => !open);
                setOpenInOpen(false);
              }}
              className="flex min-w-0 max-w-[300px] items-center gap-1 rounded-lg px-2 py-1 text-[13px] font-medium text-tx-primary transition-colors hover:bg-hover"
              aria-haspopup="menu"
              aria-expanded={titleMenuOpen}
              title={currentSession.name || t("header.untitledSession")}
            >
              <span className="truncate">{currentSession.name || t("header.untitledSession")}</span>
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-tx-tertiary" />
            </button>
          )}

          {titleMenuOpen && (
            <>
              <div className="fixed inset-0 z-40" onClick={closeTitleMenu} />
              <div
                role="menu"
                className="absolute left-0 top-full z-50 mt-1 w-[210px] rounded-xl border-[0.5px] border-bd-strong bg-elevated p-1.5 text-xs text-tx-primary dsw-shadow-popover"
              >
                <button
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={openInOpen}
                  onClick={() => setOpenInOpen((open) => !open)}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  <span className="flex items-center gap-2">
                    <FolderOpen className="h-3.5 w-3.5 text-tx-tertiary" />
                    <span>{t("session.menu.openIn")}</span>
                  </span>
                  <ChevronRight className="h-3.5 w-3.5 text-tx-tertiary" />
                </button>
                {openInOpen && (
                  <div className="ml-3 space-y-0.5 border-l-[0.5px] border-bd-subtle pl-2">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => handleOpenSessionPath("explorer")}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                    >
                      <FolderOpen className="h-3.5 w-3.5 text-tx-tertiary" />
                      <span>{t("session.menu.explorer")}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => handleOpenSessionPath("vscode")}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                    >
                      <ExternalLink className="h-3.5 w-3.5 text-tx-tertiary" />
                      <span>{t("session.menu.vsCode")}</span>
                    </button>
                  </div>
                )}
                <div className="my-1 border-t-[0.5px] border-bd-subtle" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={handleRenameSession}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  <Pencil className="h-3.5 w-3.5 text-tx-tertiary" />
                  <span>{t("sidebar.renameSession")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={handleDeleteSession}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-danger hover:bg-danger-bg"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>{t("sidebar.deleteSession")}</span>
                </button>
              </div>
            </>
          )}
        </div>
      )}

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

      <div className="flex h-full shrink-0 items-center">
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
