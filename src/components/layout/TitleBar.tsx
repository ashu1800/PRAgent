import React, { lazy, Suspense, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  PanelLeft,
  PanelRight,
  ArrowLeft,
  ArrowRight,
  Menu,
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
  Terminal,
  Activity,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Pencil,
  Trash2,
  Download,
  RefreshCw,
  AlertCircle,
  Search,
  History,
  GitBranch,
} from "lucide-react";
import { DEFAULT_HOTKEYS, useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useUpdateStore } from "@/stores/useUpdateStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { api } from "@/lib/tauri";
import { deriveFallbackSessionTitle } from "@/lib/agentHelpers";
import { appConfirm } from "@/components/ui/AppDialog";
import { Tooltip } from "@/components/ui/Tooltip";
import { appToast } from "@/lib/toast";
import { useI18n } from "@/lib/i18n";
import { TaskReminders } from "./TaskReminders";

const RemoteWorkspaceDialog = lazy(() => import("@/components/workbench/RemoteWorkspaceDialog"));
const supportsWsl = /Windows/i.test(navigator.userAgent);

export const TitleBar: React.FC = () => {
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const mobileDrawerOpen = useAppStore((s) => s.mobileDrawerOpen);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const hotkeys = useAppStore((s) => s.hotkeys);
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const openSettings = useAppStore((s) => s.openSettings);
  const workbenchOpen = useAppStore((s) => s.workbenchOpen);
  const setWorkbenchOpen = useAppStore((s) => s.setWorkbenchOpen);
  const sessionStatusOpen = useAppStore((s) => s.sessionStatusOpen);
  const sessionPanelFits = useAppStore((s) => s.sessionPanelFits);
  const setSessionStatusOpen = useAppStore((s) => s.setSessionStatusOpen);
  const sessionHistoryLen = useAppStore((s) => s.sessionHistory.length);
  const sessionHistoryIndex = useAppStore((s) => s.sessionHistoryIndex);
  const navigateSessionHistory = useAppStore((s) => s.navigateSessionHistory);
  const { locale, setLocale, t } = useI18n();
  const createNewSession = useSessionStore((s) => s.createNewSession);
  const openSession = useSessionStore((s) => s.openSession);
  const hasSession = useSessionStore((s) => Boolean(s.current));
  const sessionName = useSessionStore((s) => s.current?.name);
  const sessionCwd = useSessionStore((s) => s.current?.cwd);
  const worktree = useSessionStore((s) => s.current?.worktree);
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const sessionPath = useSessionStore((s) => s.current?.sessionPath);
  const linearEntries = useSessionStore((s) => s.current?.linearEntries);
  const hasActiveConversation = useSessionStore((s) =>
    Boolean(
      s.current?.linearEntries.some(
        (entry) => entry.kind === "message" && entry.message.role === "user"
      )
    )
  );
  const renameSession = useSessionStore((s) => s.renameSession);
  const deleteSession = useSessionStore((s) => s.deleteSession);
  const cwd = useWorkspaceStore((s) => s.projectCwd);
  const gitBranch = useWorkspaceStore((s) => s.gitDiff?.branch);
  const updateStatus = useUpdateStore((s) => s.status);
  const availableUpdate = useUpdateStore((s) => s.availableUpdate);
  const updateProgressPct = useUpdateStore((s) => s.progressPct);
  const updateError = useUpdateStore((s) => s.error);
  const downloadedVersion = useUpdateStore((s) => s.downloadedVersion);
  const dismissedVersion = useUpdateStore((s) => s.dismissedVersion);
  const openUpdateModal = useUpdateStore((s) => s.openUpdateModal);

  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen);
  const [maximized, setMaximized] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [recentMenuOpen, setRecentMenuOpen] = useState(false);
  const [remoteWorkspace, setRemoteWorkspace] = useState<"wsl" | "ssh" | undefined>();
  const [titleMenuOpen, setTitleMenuOpen] = useState(false);
  const [openInOpen, setOpenInOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);
  const appMenuRef = useRef<HTMLDivElement>(null);
  const recentMenuRef = useRef<HTMLDivElement>(null);
  const titleMenuRef = useRef<HTMLDivElement>(null);

  const sessions = useSessionStore((s) => s.sessions);
  const archivedSessionIds = useAppStore((s) => s.archivedSessionIds);
  const toggleCommandPalette = useAppStore((s) => s.toggleCommandPalette);

  useEffect(() => {
    if (!commandPaletteOpen) return;
    setMenuOpen(false);
    setRecentMenuOpen(false);
    setTitleMenuOpen(false);
    setOpenInOpen(false);
  }, [commandPaletteOpen]);

  useEffect(() => {
    if (!menuOpen && !titleMenuOpen && !recentMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (menuOpen && appMenuRef.current && !appMenuRef.current.contains(target)) {
        setMenuOpen(false);
      }
      if (recentMenuOpen && recentMenuRef.current && !recentMenuRef.current.contains(target)) {
        setRecentMenuOpen(false);
      }
      if (titleMenuOpen && titleMenuRef.current && !titleMenuRef.current.contains(target)) {
        setTitleMenuOpen(false);
        setOpenInOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [menuOpen, titleMenuOpen, recentMenuOpen]);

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
    try {
      const picked = await api.workspacePickDirectory();
      if (!picked) return;
      await createNewSession(picked);
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleNewSession = async () => {
    setMenuOpen(false);
    try {
      if (!cwd) {
        await handleOpenFolder();
      } else {
        await createNewSession(cwd);
      }
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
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

  const displayedTitle =
    sessionName ||
    (hasSession ? deriveFallbackSessionTitle(linearEntries ?? []) : "") ||
    t("header.untitledSession");

  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;
  const renameOriginSessionRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    setRenaming(false);
    setRenameValue("");
    renameOriginSessionRef.current = undefined;
  }, [sessionId]);

  const handleRenameSession = async () => {
    if (!hasSession) return;
    closeTitleMenu();
    renameOriginSessionRef.current = sessionId;
    setRenameValue(
      sessionName || deriveFallbackSessionTitle(linearEntries ?? [])
    );
    setRenaming(true);
  };

  const commitRename = async () => {
    if (!renaming) return;
    const targetSid = renameOriginSessionRef.current;
    const next = renameValue.trim();
    setRenaming(false);
    renameOriginSessionRef.current = undefined;
    if (!targetSid || activeSessionRef.current !== targetSid) return;
    if (!next || next === (sessionName || "")) return;
    try {
      await renameSession(next);
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const cancelRename = () => {
    renameOriginSessionRef.current = undefined;
    setRenameValue("");
    setRenaming(false);
  };

  const handleDeleteSession = async () => {
    if (!sessionPath) return;
    closeTitleMenu();
    const ok = await appConfirm({
      title: t("sidebar.deleteSession"),
      message: t(worktree ? "worktree.deleteSessionConfirm" : "session.menu.deleteConfirm"),
      destructive: true,
    });
    if (!ok) return;
    try {
      await deleteSession(sessionPath);
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenSessionPath = async (target: "explorer" | "vscode") => {
    const targetPath = sessionCwd || cwd;
    closeTitleMenu();
    if (!targetPath) return;
    try {
      if (target === "explorer") {
        await api.workspaceOpenDir(targetPath);
      } else {
        await openUrl(`vscode://file/${encodeURI(targetPath.replace(/\\/g, "/"))}`);
      }
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const canGoBack = sessionHistoryIndex > 0;
  const canGoForward = sessionHistoryIndex >= 0 && sessionHistoryIndex < sessionHistoryLen - 1;

  const handleHistoryNavigate = async (delta: -1 | 1) => {
    const targetPath = navigateSessionHistory(delta);
    if (!targetPath) return;
    try {
      await openSession(targetPath);
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    if (!menuOpen && !titleMenuOpen && !recentMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        // Yield Esc to any open modal dialog (e.g. CommandPalette) layered above menus.
        if (
          useAppStore.getState().commandPaletteOpen ||
          document.querySelector('[aria-modal="true"]')
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        setMenuOpen(false);
        setRecentMenuOpen(false);
        setTitleMenuOpen(false);
        setOpenInOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [menuOpen, titleMenuOpen, recentMenuOpen]);

  const isMac =
    typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform ?? "");
  const formatHotkeyText = (combo: string) =>
    combo.replace(/\bMod\b/gi, isMac ? "⌘" : "Ctrl");
  const toggleWorkbenchLabel = formatHotkeyText(
    hotkeys.toggleWorkbench || DEFAULT_HOTKEYS.toggleWorkbench
  );
  const cheatsheetLabel = formatHotkeyText("Mod+/");

  const iconButton =
    "flex h-7 w-7 items-center justify-center rounded-[var(--ui-radius-pill)] text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary disabled:opacity-35 disabled:pointer-events-none";

  return (
    <div
      data-tauri-drag-region="deep"
      data-titlebar-chrome="true"
      className="relative flex h-[var(--ui-titlebar-h)] shrink-0 items-center bg-canvas select-none z-[45]"
    >
      {remoteWorkspace && <Suspense fallback={null}><RemoteWorkspaceDialog key={remoteWorkspace} mode={remoteWorkspace} onClose={() => setRemoteWorkspace(undefined)} /></Suspense>}
      {/* Left segment matches sidebar width & surface */}
      <div
        className={`flex h-full shrink-0 items-center gap-0.5 pl-3 pr-2 ${
          sidebarCollapsed
            ? "bg-canvas"
            : "max-md:bg-canvas md:bg-sidebar md:w-[var(--ui-sidebar-w)] md:dsw-shadow-sidebar-md z-10"
        }`}
      >
        <div ref={appMenuRef} className="relative">
          <Tooltip content={t("menu.app")} side="bottom" disabled={menuOpen}>
            <button
              type="button"
              onClick={() => {
                setRecentMenuOpen(false);
                setTitleMenuOpen(false);
                setMenuOpen((open) => !open);
              }}
              className={`${iconButton} ${menuOpen ? "bg-hover text-tx-primary" : ""}`}
              aria-label={t("menu.app")}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
            >
              <Menu className="h-[15px] w-[15px]" strokeWidth={1.5} />
            </button>
          </Tooltip>

          {menuOpen && (
              <div
                data-tauri-drag-region="false"
                role="menu"
                className="pragent-animate-popover absolute left-0 top-full z-50 mt-1 w-56 rounded-xl border-[0.5px] border-bd-strong bg-elevated p-1.5 text-xs text-tx-primary dsw-shadow-popover"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={handleNewSession}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  <SquarePen className="h-3.5 w-3.5 text-tx-tertiary" />
                  <span>{t("menu.newSession")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={handleOpenFolder}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  <FolderOpen className="h-3.5 w-3.5 text-tx-tertiary" />
                  <span>{t("menu.openWorkspace")}</span>
                </button>
                {supportsWsl && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setMenuOpen(false); setRemoteWorkspace("wsl"); }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                  >
                    <Terminal className="h-3.5 w-3.5 text-tx-tertiary" />
                    <span>{t("remote.wsl.title")}</span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setMenuOpen(false); setRemoteWorkspace("ssh"); }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  <Terminal className="h-3.5 w-3.5 text-tx-tertiary" />
                  <span>{t("remote.ssh.title")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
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
                  role="menuitem"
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
                  role="menuitem"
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
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    useAppStore
                      .getState()
                      .setWorkbenchOpen(!useAppStore.getState().workbenchOpen);
                  }}
                  className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  <span>{t("menu.toggleWorkbench")}</span>
                  <span className="font-mono text-[10px] text-tx-muted">{toggleWorkbenchLabel}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    useAppStore.getState().setShortcutsOpen(true);
                  }}
                  className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover"
                >
                  <span>{t("cheatsheet.title")}</span>
                  <span className="font-mono text-[10px] text-tx-muted">{cheatsheetLabel}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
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
          )}
        </div>

        <Tooltip
          content={t("win.expandSidebar")}
          side="bottom"
          wrapperClassName="inline-flex md:hidden"
        >
          <button
            type="button"
            onClick={() => setMobileDrawerOpen(!mobileDrawerOpen)}
            className={`${iconButton} ${mobileDrawerOpen ? "bg-hover text-tx-primary" : ""}`}
            aria-label={t("win.expandSidebar")}
            aria-expanded={mobileDrawerOpen}
          >
            <PanelLeft className="h-[15px] w-[15px]" strokeWidth={1.5} />
          </button>
        </Tooltip>

        <Tooltip
          content={sidebarCollapsed ? t("win.expandSidebar") : t("win.collapseSidebar")}
          side="bottom"
          wrapperClassName="hidden md:inline-flex"
        >
          <button
            type="button"
            onClick={toggleSidebar}
            className={`${iconButton} ${sidebarCollapsed ? "" : "text-tx-primary"}`}
            aria-label={sidebarCollapsed ? t("win.expandSidebar") : t("win.collapseSidebar")}
            aria-keyshortcuts="Control+b"
          >
            <PanelLeft className="h-[15px] w-[15px]" strokeWidth={1.5} />
          </button>
        </Tooltip>

        <Tooltip content={t("win.back")} side="bottom" wrapperClassName="inline-flex">
          <button
            type="button"
            onClick={() => void handleHistoryNavigate(-1)}
            disabled={!canGoBack}
            className={iconButton}
            aria-label={t("win.back")}
          >
            <ArrowLeft className="h-[15px] w-[15px]" strokeWidth={1.5} />
          </button>
        </Tooltip>

        <Tooltip content={t("win.forward")} side="bottom" wrapperClassName="inline-flex">
          <button
            type="button"
            onClick={() => void handleHistoryNavigate(1)}
            disabled={!canGoForward}
            className={iconButton}
            aria-label={t("win.forward")}
          >
            <ArrowRight className="h-[15px] w-[15px]" strokeWidth={1.5} />
          </button>
        </Tooltip>

        <div className={`ml-auto items-center gap-0.5 ${sidebarCollapsed ? "flex" : "flex md:hidden"}`}>
          <Tooltip content={t("menu.newSession")} side="bottom">
            <button
              type="button"
              onClick={handleNewSession}
              className={iconButton}
              aria-label={t("menu.newSession")}
            >
              <SquarePen className="h-[15px] w-[15px]" strokeWidth={1.5} />
            </button>
          </Tooltip>

          <Tooltip content={t("menu.openWorkspace")} side="bottom">
            <button
              type="button"
              onClick={handleOpenFolder}
              className={iconButton}
              aria-label={t("menu.openWorkspace")}
            >
              <FolderOpen className="h-[15px] w-[15px]" strokeWidth={1.5} />
            </button>
          </Tooltip>

          <div ref={recentMenuRef} className="relative">
            <Tooltip content={t("titlebar.recentSessions")} side="bottom" disabled={recentMenuOpen}>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  setTitleMenuOpen(false);
                  setRecentMenuOpen((open) => !open);
                }}
                className={`${iconButton} ${recentMenuOpen ? "bg-hover text-tx-primary" : ""}`}
                aria-label={t("titlebar.recentSessions")}
                aria-haspopup="menu"
                aria-expanded={recentMenuOpen}
              >
                <History className="h-[15px] w-[15px]" strokeWidth={1.5} />
              </button>
            </Tooltip>
            {recentMenuOpen && (
              <div
                data-tauri-drag-region="false"
                role="menu"
                className="pragent-animate-popover absolute left-0 top-full z-50 mt-1 w-64 rounded-xl border-[0.5px] border-bd-strong bg-elevated p-1.5 text-xs text-tx-primary dsw-shadow-popover"
              >
                <div className="px-2.5 py-1 text-[10.5px] font-medium text-tx-muted">
                  {t("titlebar.recentSessions")}
                </div>
                {(() => {
                  const archivedSet = new Set(archivedSessionIds);
                  const recentList = sessions
                    .filter((s) => !archivedSet.has(s.sessionId))
                    .slice(0, 8);
                  if (recentList.length === 0) {
                    return (
                      <div className="px-2.5 py-2 text-[11px] text-tx-muted">
                        {t("titlebar.noRecentSessions")}
                      </div>
                    );
                  }
                  return recentList.map((s) => {
                    const isCurrent = s.sessionId === sessionId;
                    const wsLabel = (s.projectCwd ?? s.cwd).split(/[\\/]/).filter(Boolean).pop() || s.cwd;
                    return (
                      <button
                        key={s.sessionPath}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setRecentMenuOpen(false);
                          void openSession(s.sessionPath).catch((err) => {
                            appToast.error(err instanceof Error ? err.message : String(err));
                          });
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-hover ${
                          isCurrent ? "bg-active/60 font-medium text-tx-primary" : "text-tx-secondary"
                        }`}
                      >
                        <span className="truncate">{s.name || s.previewText || t("header.untitledSession")}</span>
                        <span className="shrink-0 font-mono text-[10px] text-tx-muted">{wsLabel}</span>
                      </button>
                    );
                  });
                })()}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Right segment matches main canvas surface */}
      <div className="flex h-full min-w-0 flex-1 items-center justify-between bg-canvas pl-3 pr-0">
      {hasSession && (
        <div ref={titleMenuRef} className="relative min-w-0">
          {renaming ? (
            <input
              ref={renameInputRef}
              value={renameValue}
              onChange={(event) => setRenameValue(event.target.value)}
              onBlur={() => {
                void commitRename();
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  void commitRename();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  cancelRename();
                }
              }}
              className="w-[240px] max-w-full min-w-0 rounded-lg border border-bd-focus bg-surface px-2 py-1 text-[13px] font-medium text-tx-primary outline-none"
              aria-label={t("sidebar.renameSession")}
            />
          ) : (
            <Tooltip
              content={displayedTitle}
              side="bottom"
              disabled={titleMenuOpen}
            >
              <button
                type="button"
                onClick={() => {
                  setTitleMenuOpen((open) => !open);
                  setOpenInOpen(false);
                }}
                className="pragent-titlebar-pill flex min-w-0 max-w-[300px] items-center gap-1 rounded-lg px-2 py-1 text-[13px] font-medium text-tx-primary transition-colors hover:bg-hover"
                aria-haspopup="menu"
                aria-expanded={titleMenuOpen}
              >
                <span className="truncate">{displayedTitle}</span>
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-tx-tertiary" />
              </button>
            </Tooltip>
          )}

          {titleMenuOpen && (
              <div
                data-tauri-drag-region="false"
                role="menu"
                className="pragent-animate-popover absolute left-0 top-full z-50 mt-1 w-[220px] rounded-xl border-[0.5px] border-bd-strong bg-elevated p-1.5 text-xs text-tx-primary dsw-shadow-popover"
              >
                <div className="flex items-center justify-between gap-2 px-2.5 py-1 text-[11px] text-tx-muted">
                  <span className="truncate">
                    {(sessionCwd || cwd).split(/[\\/]/).filter(Boolean).pop() || (sessionCwd || cwd)}
                  </span>
                  <span className="shrink-0 font-mono text-[10px]">
                    {sessionId?.slice(0, 8)}
                  </span>
                </div>
                {worktree && <p title={sessionCwd} className="truncate px-2.5 py-1 text-[11px] text-tx-secondary">{t("worktree.label")} · {worktree.branch}</p>}
                <div className="my-1 border-t-[0.5px] border-bd-subtle" />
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
          )}
        </div>
      )}

      {hasSession && (() => {
        const wsPath = sessionCwd || cwd;
        const wsName = wsPath ? wsPath.split(/[\\/]/).filter(Boolean).pop() || wsPath : "";
        const branchName = worktree?.branch || gitBranch || "";
        if (!wsName && !branchName) return null;
        return (
          <Tooltip content={t("titlebar.branchTip")} side="bottom">
            <button
              type="button"
              data-tauri-drag-region="false"
              aria-label={t("titlebar.branchTip")}
              onClick={() => useAppStore.getState().setActiveWorkbenchTab("changes")}
              className="ml-1.5 hidden lg:inline-flex h-[22px] max-w-[200px] shrink-0 items-center gap-1 rounded-full border-[0.5px] border-bd-subtle bg-surface/75 px-2 text-[11px] text-tx-secondary backdrop-blur-xs shadow-[inset_0_1px_0_rgba(255,255,255,0.05)] transition-colors hover:border-bd-strong hover:bg-hover hover:text-tx-primary cursor-pointer"
            >
              {branchName && <GitBranch className="h-3 w-3 shrink-0 text-accent" strokeWidth={1.7} />}
              <span className="truncate font-mono">
                {branchName ? `${wsName ? `${wsName} · ` : ""}${branchName}` : wsName}
              </span>
            </button>
          </Tooltip>
        );
      })()}

      {/* Layout gap that keeps the window controls away from the title. The whole
          titlebar is a deep drag region, so this spacer needs no drag attribute. */}
      <div className="flex h-full flex-1 items-center justify-center px-2 min-w-0">
        <Tooltip content={`${t("palette.trigger")} (${formatHotkeyText("Mod+K")})`} side="bottom">
          <button
            type="button"
            onClick={toggleCommandPalette}
            aria-label={t("titlebar.paletteHint")}
            className="hidden sm:inline-flex h-[24px] max-w-[260px] min-w-[36px] items-center gap-2 rounded-full border-[0.5px] border-bd-subtle bg-surface/75 px-2.5 text-[11.5px] text-tx-muted backdrop-blur-xs shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] transition-colors hover:border-bd-strong hover:bg-hover hover:text-tx-primary cursor-pointer"
          >
            <Search className="h-3 w-3 shrink-0" strokeWidth={1.6} />
            <span className="hidden md:inline truncate">{t("titlebar.paletteHint")}</span>
            <kbd className="hidden lg:inline-block rounded bg-hover px-1 py-px font-mono text-[9.5px] text-tx-muted">
              {formatHotkeyText("Mod+K")}
            </kbd>
          </button>
        </Tooltip>
      </div>

      {(updateStatus === "ready" ||
        updateStatus === "installing" ||
        updateStatus === "downloading" ||
        (updateStatus === "error" && Boolean(updateError)) ||
        (updateStatus === "available" &&
          availableUpdate &&
          dismissedVersion !== availableUpdate.version)) && (
        <Tooltip
          side="bottom"
          content={
            updateStatus === "ready"
              ? t("updater.sidebarInstalledTip", {
                  version: downloadedVersion ?? availableUpdate?.version ?? "",
                })
              : updateStatus === "installing"
                ? t("settings.updates.installing")
                : updateStatus === "error"
                  ? t("updater.sidebarFailedTip")
                  : availableUpdate
                    ? t("updater.sidebarTip", { version: availableUpdate.version })
                    : t("settings.updates.checkNow")
          }
        >
          <button
            type="button"
            onClick={openUpdateModal}
            className={`mr-1.5 inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
              updateStatus === "ready" || updateStatus === "installing"
                ? "bg-success-bg text-success hover:opacity-90"
                : updateStatus === "error"
                  ? "bg-danger-bg text-danger hover:opacity-90"
                  : "bg-accent-subtle text-accent hover:bg-accent/20"
            }`}
          >
            {updateStatus === "ready" || updateStatus === "installing" ? (
              <>
                <RefreshCw
                  className={`h-3 w-3 ${updateStatus === "installing" ? "animate-spin" : ""}`}
                />
                <span>
                  {updateStatus === "installing"
                    ? t("titlebar.updateInstalling")
                    : t("titlebar.updateRelaunch")}
                </span>
              </>
            ) : updateStatus === "error" ? (
              <>
                <AlertCircle className="h-3 w-3" />
                <span>{t("titlebar.updateFailed")}</span>
              </>
            ) : updateStatus === "downloading" ? (
              <>
                <Download className="h-3 w-3 animate-pulse" />
                <span className="tabular-nums">
                  {t("titlebar.updateDownloading", { pct: updateProgressPct })}
                </span>
              </>
            ) : (
              <>
                <Download className="h-3 w-3" />
                <span>
                  {t("titlebar.updateAvailable", {
                    version: availableUpdate?.version ?? "",
                  })}
                </span>
              </>
            )}
          </button>
        </Tooltip>
      )}

      <div className="flex shrink-0 items-center gap-0.5">
        <TaskReminders />
        <Tooltip content={t("header.workbenchTooltip")} side="bottom">
          <button
            type="button"
            onClick={() => setWorkbenchOpen(!workbenchOpen)}
            className={`${iconButton} ${workbenchOpen ? "bg-hover text-accent" : ""}`}
            aria-label={t("header.workbenchTooltip")}
            aria-pressed={workbenchOpen}
          >
            <PanelRight className="h-[15px] w-[15px]" strokeWidth={1.5} />
          </button>
        </Tooltip>
        {hasActiveConversation && (
          <Tooltip
            content={sessionPanelFits ? t("session.panel.title") : t("session.panel.tooNarrow")}
            side="bottom"
            wrapperClassName="inline-flex"
          >
            <button
              type="button"
              disabled={!sessionPanelFits}
              onClick={() => setSessionStatusOpen(!sessionStatusOpen)}
              className={`${iconButton} ${
                sessionStatusOpen && sessionPanelFits ? "bg-hover text-accent" : ""
              }`}
              aria-label={t("session.panel.title")}
              aria-pressed={sessionStatusOpen && sessionPanelFits}
            >
              <Activity className="h-[15px] w-[15px]" />
            </button>
          </Tooltip>
        )}
      </div>

      <div className="mx-1 h-4 w-[0.5px] bg-bd-subtle" />

      <div className="flex h-full shrink-0 items-center">
        <Tooltip content={t("win.minimize")} side="bottom">
          <button
            type="button"
            onClick={() => appWin.minimize().catch(() => {})}
            className="flex h-full w-11 items-center justify-center text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
            aria-label={t("win.minimize")}
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
        <Tooltip content={maximized ? t("win.restore") : t("win.maximize")} side="bottom">
          <button
            type="button"
            onClick={() => appWin.toggleMaximize().catch(() => {})}
            className="flex h-full w-11 items-center justify-center text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
            aria-label={maximized ? t("win.restore") : t("win.maximize")}
          >
            {maximized ? <Copy className="h-3 w-3" /> : <Square className="h-3 w-3" />}
          </button>
        </Tooltip>
        <Tooltip content={t("win.close")} side="bottom">
          <button
            type="button"
            onClick={() => appWin.close().catch(() => {})}
            className="flex h-full w-11 items-center justify-center text-tx-secondary transition-colors hover:bg-[#e81123] hover:text-white"
            aria-label={t("win.close")}
          >
            <X className="h-4 w-4" />
          </button>
        </Tooltip>
      </div>
      </div>
    </div>
  );
};
