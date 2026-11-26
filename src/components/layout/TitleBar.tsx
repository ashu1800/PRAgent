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
  const { locale, setLocale, t } = useI18n();
  const createNewSession = useSessionStore((s) => s.createNewSession);
  const cwd = useWorkspaceStore((s) => s.cwd);
  const setCwd = useWorkspaceStore((s) => s.setCwd);

  const [maximized, setMaximized] = useState(false);
  const [menuOpen, setMenuOpen] = useState<"app" | "view" | null>(null);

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
    setMenuOpen(null);
    const picked = await api.workspacePickDirectory();
    if (!picked) return;
    pushRecentCwd(picked);
    await setCwd(picked);
    await createNewSession(picked);
  };

  const handleNewSession = async () => {
    setMenuOpen(null);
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

  return (
    <div className="relative flex h-[36px] shrink-0 items-center justify-between bg-sidebar px-2.5 select-none z-40">
      {/* Left: Sidebar Toggle + App / View Menus */}
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={toggleSidebar}
          className="flex h-7 w-7 items-center justify-center rounded-md text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors"
          title={sidebarCollapsed ? t("win.expandSidebar") : t("win.collapseSidebar")}
        >
          <PanelLeft className="w-[15px] h-[15px]" />
        </button>

        {sidebarCollapsed && (
          <button
            type="button"
            onClick={handleNewSession}
            className="flex h-7 w-7 items-center justify-center rounded-md text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors"
            title={t("menu.newSession")}
          >
            <SquarePen className="w-[15px] h-[15px]" />
          </button>
        )}

        <div className="relative flex items-center gap-0.5 ml-1 text-[12px] text-tx-secondary">
          <button
            type="button"
            onClick={() => setMenuOpen(menuOpen === "app" ? null : "app")}
            className={`px-2 py-1 rounded-md transition-colors ${
              menuOpen === "app" ? "bg-hover text-tx-primary" : "hover:bg-hover hover:text-tx-primary"
            }`}
          >
            {t("menu.app")}
          </button>
          <button
            type="button"
            onClick={() => setMenuOpen(menuOpen === "view" ? null : "view")}
            className={`px-2 py-1 rounded-md transition-colors ${
              menuOpen === "view" ? "bg-hover text-tx-primary" : "hover:bg-hover hover:text-tx-primary"
            }`}
          >
            {t("menu.view")}
          </button>

          {menuOpen && (
            <>
              <div
                className="fixed inset-0 z-40"
                onClick={() => setMenuOpen(null)}
              />
              <div className="absolute left-0 top-full mt-1 w-52 rounded-xl bg-elevated dsw-shadow-popover p-1.5 z-50 text-xs text-tx-primary">
                {menuOpen === "app" ? (
                  <>
                    <button
                      type="button"
                      onClick={handleNewSession}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-hover text-left"
                    >
                      <SquarePen className="w-3.5 h-3.5 text-tx-tertiary" />
                      <span>{t("menu.newSession")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleOpenFolder}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-hover text-left"
                    >
                      <FolderOpen className="w-3.5 h-3.5 text-tx-tertiary" />
                      <span>{t("menu.openWorkspace")}</span>
                    </button>
                    <div className="my-1 border-t-[0.5px] border-bd-subtle" />
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(null);
                        openSettings("models");
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-hover text-left"
                    >
                      <Settings className="w-3.5 h-3.5 text-tx-tertiary" />
                      <span>{t("menu.modelsAndKeys")}</span>
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(null);
                        cycleTheme();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-hover text-left"
                    >
                      {theme === "light" ? (
                        <Sun className="w-3.5 h-3.5 text-tx-tertiary" />
                      ) : theme === "dark" ? (
                        <Moon className="w-3.5 h-3.5 text-tx-tertiary" />
                      ) : (
                        <Monitor className="w-3.5 h-3.5 text-tx-tertiary" />
                      )}
                      <span>{t("menu.switchTheme")} ({themeLabel})</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(null);
                        setLocale(locale === "zh-CN" ? "en" : "zh-CN");
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-hover text-left"
                    >
                      <Languages className="w-3.5 h-3.5 text-tx-tertiary" />
                      <span>{t("menu.switchLang")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(null);
                        useAppStore
                          .getState()
                          .setWorkbenchOpen(!useAppStore.getState().workbenchOpen);
                      }}
                      className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 hover:bg-hover text-left"
                    >
                      <span>{t("menu.toggleWorkbench")}</span>
                      <span className="text-[10px] text-tx-muted font-mono">Ctrl+B</span>
                    </button>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Center Drag Region */}
      <div
        data-tauri-drag-region
        onDoubleClick={() => appWin.toggleMaximize().catch(() => {})}
        className="flex-1 h-full cursor-default"
      />

      {/* Right: Windows Caption Controls */}
      <div className="flex items-center -mr-2.5 h-full">
        <button
          type="button"
          onClick={() => appWin.minimize().catch(() => {})}
          className="flex h-full w-11 items-center justify-center text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors"
          title={t("win.minimize")}
        >
          <Minus className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => appWin.toggleMaximize().catch(() => {})}
          className="flex h-full w-11 items-center justify-center text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors"
          title={maximized ? t("win.restore") : t("win.maximize")}
        >
          {maximized ? <Copy className="w-3 h-3" /> : <Square className="w-3 h-3" />}
        </button>
        <button
          type="button"
          onClick={() => appWin.close().catch(() => {})}
          className="flex h-full w-11 items-center justify-center text-tx-secondary hover:bg-[#e81123] hover:text-white transition-colors"
          title={t("win.close")}
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
};
