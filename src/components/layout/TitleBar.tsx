import React, { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  PanelLeft,
  ArrowLeft,
  ArrowRight,
  Minus,
  Square,
  Copy,
  X,
  FolderOpen,
  SquarePen,
  Download,
  RefreshCw,
  AlertCircle,
  History,
} from "lucide-react";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useUpdateStore } from "@/stores/useUpdateStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { api } from "@/lib/tauri";
import { handleMenuKeyDown, openMenuOnArrow } from "@/lib/floatingMenu";
import { deriveFallbackSessionTitle } from "@/lib/agentHelpers";
import { Tooltip } from "@/components/ui/Tooltip";
import { UserFileReferenceText } from "@/components/ui/UserFileReference";
import { openLocalFileHref } from "@/lib/openLocalFileLink";
import { appToast } from "@/lib/toast";
import { useI18n } from "@/lib/i18n";
import { useSidebarWidth } from "./useSidebarWidth";
import { MainViewTabs } from "./MainViewTabs";

export const TitleBar: React.FC = () => {
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const mobileDrawerOpen = useAppStore((s) => s.mobileDrawerOpen);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const sessionHistoryLen = useAppStore((s) => s.sessionHistory.length);
  const sessionHistoryIndex = useAppStore((s) => s.sessionHistoryIndex);
  const navigateSessionHistory = useAppStore((s) => s.navigateSessionHistory);
  const { t } = useI18n();
  const createNewSession = useSessionStore((s) => s.createNewSession);
  const openSession = useSessionStore((s) => s.openSession);
  const sessionName = useSessionStore((s) => s.current?.name);
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const fallbackTitle = useSessionStore((s) =>
    !s.current || s.current.name ? "" : deriveFallbackSessionTitle(s.current.linearEntries)
  );
  const cwd = useWorkspaceStore((s) => s.projectCwd);
  const updateStatus = useUpdateStore((s) => s.status);
  const availableUpdate = useUpdateStore((s) => s.availableUpdate);
  const updateProgressPct = useUpdateStore((s) => s.progressPct);
  const updateError = useUpdateStore((s) => s.error);
  const downloadedVersion = useUpdateStore((s) => s.downloadedVersion);
  const dismissedVersion = useUpdateStore((s) => s.dismissedVersion);
  const openUpdateModal = useUpdateStore((s) => s.openUpdateModal);

  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen);
  const [maximized, setMaximized] = useState(false);
  const [recentMenuOpen, setRecentMenuOpen] = useState(false);
  const recentMenuRef = useRef<HTMLDivElement>(null);
  const recentButtonRef = useRef<HTMLButtonElement>(null);
  const { ref: controlsRef } = useSidebarWidth<HTMLDivElement>(sidebarCollapsed);

  const sessions = useSessionStore((s) => s.sessions);
  const archivedSessionIds = useAppStore((s) => s.archivedSessionIds);

  useEffect(() => {
    if (!commandPaletteOpen) return;
    setRecentMenuOpen(false);
  }, [commandPaletteOpen]);

  useEffect(() => {
    if (!recentMenuOpen) return;
    const onPointerDown = (e: Event) => {
      const target = e.target as Node | null;
      if (recentMenuRef.current && !recentMenuRef.current.contains(target)) {
        setRecentMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("focusin", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("focusin", onPointerDown);
    };
  }, [recentMenuOpen]);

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
    try {
      const picked = await api.workspacePickDirectory();
      if (!picked) return;
      await createNewSession(picked);
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleNewSession = async () => {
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

  const displayedTitle =
    sessionName ||
    fallbackTitle ||
    t("header.untitledSession");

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

  const iconButton =
    "flex h-7 w-7 items-center justify-center rounded-[var(--ui-radius-pill)] text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary disabled:opacity-35 disabled:pointer-events-none";

  return (
    <div
      data-tauri-drag-region="deep"
      data-titlebar-chrome="true"
      className="relative flex h-[var(--ui-titlebar-h)] shrink-0 items-center select-none z-[45]"
    >
      {/* 侧栏拉宽时也要给会话标题、拖动区和窗口按钮留出空间。 */}
      <div
        ref={controlsRef}
        className={`pragent-title-controls flex h-full shrink-0 items-center gap-0.5 pl-3 pr-2 ${
          sidebarCollapsed ? "" : "md:w-[var(--ui-sidebar-w)] md:max-w-[calc(100%_-_528px)]"
        }`}
      >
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
            <PanelLeft className="h-[17px] w-[17px]" strokeWidth={1.5} />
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
            <PanelLeft className="h-[17px] w-[17px]" strokeWidth={1.5} />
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
            <ArrowLeft className="h-[17px] w-[17px]" strokeWidth={1.5} />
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
            <ArrowRight className="h-[17px] w-[17px]" strokeWidth={1.5} />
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
              <SquarePen className="h-[17px] w-[17px]" strokeWidth={1.5} />
            </button>
          </Tooltip>

          <Tooltip content={t("menu.openWorkspace")} side="bottom">
            <button
              type="button"
              onClick={handleOpenFolder}
              className={iconButton}
              aria-label={t("menu.openWorkspace")}
            >
              <FolderOpen className="h-[17px] w-[17px]" strokeWidth={1.5} />
            </button>
          </Tooltip>

          <div ref={recentMenuRef} className="relative">
            <Tooltip content={t("titlebar.recentSessions")} side="bottom" disabled={recentMenuOpen}>
              <button
                type="button"
                ref={recentButtonRef}
                onKeyDown={(e) => {
                  if (recentMenuOpen) handleMenuKeyDown(e, e.currentTarget, () => setRecentMenuOpen(false));
                  else openMenuOnArrow(e);
                }}
                onClick={() => {
                  setRecentMenuOpen((open) => !open);
                }}
                className={`${iconButton} ${recentMenuOpen ? "bg-hover text-tx-primary" : ""}`}
                aria-label={t("titlebar.recentSessions")}
                aria-haspopup="menu"
                aria-expanded={recentMenuOpen}
              >
                <History className="h-[17px] w-[17px]" strokeWidth={1.5} />
              </button>
            </Tooltip>
            {recentMenuOpen && (
              <div
                data-tauri-drag-region="false"
                role="menu"
                aria-label={t("titlebar.recentSessions")}
                onKeyDown={(e) => handleMenuKeyDown(e, recentButtonRef.current!, () => setRecentMenuOpen(false))}
                className="pragent-nav-menu pragent-animate-popover absolute left-0 top-full z-50 mt-[6px] max-w-[calc(100vw-16px)] text-tx-primary dsw-shadow-popover max-[560px]:fixed max-[560px]:left-[8px] max-[560px]:top-[32px]"
              >
                <div className="px-[10px] py-1 text-[12px] font-medium text-tx-secondary">
                  {t("titlebar.recentSessions")}
                </div>
                {(() => {
                  const archivedSet = new Set(archivedSessionIds);
                  const recentList = sessions
                    .filter((s) => !archivedSet.has(s.sessionId))
                    .slice(0, 8);
                  if (recentList.length === 0) {
                    return (
                      <div className="px-[10px] py-2 text-[12px] text-tx-secondary">
                        {t("titlebar.noRecentSessions")}
                      </div>
                    );
                  }
                  return recentList.map((s, index) => {
                    const isCurrent = s.sessionId === sessionId;
                    const wsLabel = (s.projectCwd ?? s.cwd).split(/[\\/]/).filter(Boolean).pop() || s.cwd;
                    return (
                      <button
                        key={s.sessionPath}
                        autoFocus={index === 0}
                        aria-current={isCurrent ? "page" : undefined}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setRecentMenuOpen(false);
                          void openSession(s.sessionPath).catch((err) => {
                            appToast.error(err instanceof Error ? err.message : String(err));
                          });
                        }}
                        className={`justify-between ${
                          isCurrent ? "bg-active/60 font-medium text-tx-primary" : "text-tx-secondary"
                        }`}
                      >
                        <span className="truncate">
                          <UserFileReferenceText
                            text={s.name || s.previewText || t("header.untitledSession")}
                            onOpenFile={
                              isCurrent
                                ? (path) => {
                                    setRecentMenuOpen(false);
                                    void openLocalFileHref(path);
                                  }
                                : null
                            }
                          />
                        </span>
                        <span className="max-w-[38%] shrink-0 truncate text-[11.5px] text-tx-secondary" title={wsLabel}>{wsLabel}</span>
                      </button>
                    );
                  });
                })()}
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="pragent-title-main flex h-full min-w-0 flex-1 items-center pl-2">
      <MainViewTabs key={sessionId} title={displayedTitle} />

      <div aria-hidden="true" data-titlebar-spacer className="h-full min-w-[32px] flex-1" />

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
            className={`pragent-title-update mr-1.5 inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer max-[1120px]:[&>span]:sr-only ${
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
                <Download className="h-3 w-3" />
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

      <div className="mx-1 h-[16px] w-px bg-bd-subtle" />

      <div className="pragent-window-controls flex h-full shrink-0 items-center">
        <Tooltip content={t("win.minimize")} side="bottom">
          <button
            type="button"
            onClick={() => appWin.minimize().catch(() => {})}
            className="flex h-full w-[40px] items-center justify-center text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
            aria-label={t("win.minimize")}
          >
            <Minus className="size-[16px]" strokeWidth={1.75} />
          </button>
        </Tooltip>
        <Tooltip content={maximized ? t("win.restore") : t("win.maximize")} side="bottom">
          <button
            type="button"
            onClick={() => appWin.toggleMaximize().catch(() => {})}
            className="flex h-full w-[40px] items-center justify-center text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
            aria-label={maximized ? t("win.restore") : t("win.maximize")}
          >
            {maximized ? <Copy className="size-[13px]" /> : <Square className="size-[13px]" />}
          </button>
        </Tooltip>
        <Tooltip content={t("win.close")} side="bottom">
          <button
            type="button"
            onClick={() => appWin.close().catch(() => {})}
            className="flex h-full w-[40px] items-center justify-center text-tx-secondary transition-colors hover:bg-[#e81123] hover:text-white"
            aria-label={t("win.close")}
          >
            <X className="size-[16px]" strokeWidth={1.85} />
          </button>
        </Tooltip>
      </div>
      </div>
    </div>
  );
};
