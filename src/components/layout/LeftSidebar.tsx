import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { computeAnchoredMenuStyle, type AnchoredMenuStyle } from "@/lib/floatingMenu";
import {
  Plus,
  Folder,
  FolderOpen,
  GitBranch,
  Sun,
  Moon,
  Search,
  ChevronRight,
  ChevronDown,
  Loader2,
  X,
  MoreHorizontal,
  Pin,
  PinOff,
  Pencil,
  Code2,
  Archive,
  Trash2,
  Download,
  RefreshCw,
  AlertCircle,
  Import as ImportIcon,
  Terminal,
} from "lucide-react";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useUpdateStore } from "@/stores/useUpdateStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { api } from "@/lib/tauri";
import {
  deriveFallbackSessionTitle,
  normalizeWorkspaceOrderList,
  normalizeWorkspacePathKey,
  reorderWorkspaceOrder,
  resolveWorkspaceDropTarget,
  sortWorkspaceGroups,
  type WorkspaceDropTarget,
} from "@/lib/agentHelpers";
import {
  resolveSidebarSessionBadge,
  summarizeWorkspaceStatus,
  type SidebarSessionBadgeKind,
} from "@/lib/sessionNotifications";
import { isSupersededSessionPath } from "@/lib/revisionHistory";
import { shouldShowSidebarSessionFold, splitSidebarSessions } from "@/lib/sidebarSessions";
import { useI18n, fileManagerLabelKey, type I18nKey } from "@/lib/i18n";
import { appAlert, appConfirm, appPrompt } from "@/components/ui/AppDialog";
import { appToast } from "@/lib/toast";
import { BrandLogo } from "@/components/ui/BrandLogo";
import { Tooltip } from "@/components/ui/Tooltip";
import { Select } from "@/components/ui/Select";
import { UserFileReferenceText } from "@/components/ui/UserFileReference";
import { stripUserFileReferences } from "@/lib/userMessageLayout";
import type { InstalledIde, SessionSearchFilters, SessionSearchHit, SessionSearchResult, SessionSummary } from "@/types/ipc";

interface LeftSidebarProps {
  forceExpanded?: boolean;
  onCloseDrawer?: () => void;
  onOpenRemoteWorkspace: (mode: "ssh" | "wsl") => void;
}

const addWorkspaceItemClass =
  "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-tx-secondary hover:bg-hover hover:text-tx-primary focus-visible:bg-hover focus-visible:text-tx-primary focus-visible:outline-none";

function useSidebarSessionBadge(
  sessionId: string,
  unreadOverride?: number
): { badge: SidebarSessionBadgeKind | null; unread: number } {
  const isRunning = useSessionStore((s) => Boolean(s.activeRunSessionIds[sessionId]));
  const storeUnread = useSessionStore((s) => s.unreadCounts[sessionId] ?? 0);
  const unread = unreadOverride ?? storeUnread;
  const awaitingAnswer = useSessionStore((s) => Boolean(s.runStates[sessionId]?.pendingUserQuestion));
  const needsAttention = useSessionStore((s) =>
    Boolean(
      s.runStates[sessionId]?.pendingToolApproval ||
        s.runStates[sessionId]?.pendingPlanReview
    )
  );
  const hasError = useSessionStore((s) =>
    Boolean(
      s.runStates[sessionId]?.lastError ||
        s.runStates[sessionId]?.lastRunStatus === "error"
    )
  );
  const lastRunStatus = useSessionStore((s) => s.runStates[sessionId]?.lastRunStatus ?? null);
  return {
    badge: resolveSidebarSessionBadge({
      awaitingAnswer,
      needsAttention,
      isRunning,
      hasError,
      unreadCount: unread,
      lastRunStatus,
    }),
    unread,
  };
}

const SidebarSessionStatus: React.FC<{ sessionId: string }> = React.memo(({ sessionId }) => {
  const { badge } = useSidebarSessionBadge(sessionId);
  const { t } = useI18n();
  if (badge === "question") {
    const label = t("session.status.awaitingAnswer");
    return (
      <span role="img" aria-label={label} title={label} className="relative flex h-2 w-2 shrink-0">
        <span
          aria-hidden="true"
          className="absolute inline-flex h-full w-full animate-ping rounded-full bg-warning opacity-75"
        />
        <span aria-hidden="true" className="relative inline-flex h-2 w-2 rounded-full bg-warning" />
      </span>
    );
  }
  if (badge === "attention") {
    return <span className="h-2 w-2 rounded-full bg-warning shrink-0" />;
  }
  if (badge === "running") {
    return null;
  }
  if (badge === "error") {
    return <span className="h-2 w-2 rounded-full bg-danger shrink-0" />;
  }
  if (badge === "completed") {
    return (
      <span
        aria-hidden="true"
        title={t("sidebar.sessionCompletedHint")}
        className="h-2 w-2 rounded-full bg-success shrink-0"
      />
    );
  }
  return null;
});

SidebarSessionStatus.displayName = "SidebarSessionStatus";

const SessionRowRightBadge: React.FC<{
  sessionId: string;
  unread: number;
  relTime: string;
  isActive: boolean;
  menuOpen: boolean;
}> = memo(({ sessionId, unread, relTime, isActive, menuOpen }) => {
  const { badge } = useSidebarSessionBadge(sessionId, unread);
  const { t } = useI18n();
  const hideClass = menuOpen ? "hidden" : "group-hover:hidden group-has-[:focus-visible]:hidden";

  if (badge === "running") {
    const label = t("session.status.running");
    return (
      <span
        data-session-badge="running"
        role="img"
        aria-label={label}
        title={label}
        className={`pragent-running-orb ${
          menuOpen
            ? "hidden"
            : "inline-flex items-center justify-center group-hover:hidden group-has-[:focus-visible]:hidden"
        }`}
      >
        <span aria-hidden="true" className="pragent-running-orb-ring" />
        <span aria-hidden="true" className="pragent-running-orb-dot" />
      </span>
    );
  }
  if (badge === "question") {
    return (
      <span
        data-session-badge="question"
        className={`shrink-0 rounded-[4px] bg-warning/15 px-1.5 py-[1px] text-[11px] leading-[15px] font-medium text-warning ${hideClass}`}
      >
        {t("sidebar.sessionQuestionHint")}
      </span>
    );
  }
  if (badge === "attention") {
    return (
      <span
        data-session-badge="attention"
        className={`shrink-0 rounded-[4px] bg-warning/15 px-1.5 py-[1px] text-[11px] leading-[15px] font-medium text-warning ${hideClass}`}
      >
        {t("sidebar.sessionAttentionHint")}
      </span>
    );
  }
  if (badge === "error" && unread > 0) {
    return (
      <span
        data-session-badge="error"
        className={`shrink-0 rounded-[4px] bg-danger-bg px-1.5 py-[1px] text-[11px] leading-[15px] font-medium text-danger ${hideClass}`}
      >
        {t("sidebar.sessionErrorHint")}
      </span>
    );
  }
  if (badge === "completed") {
    return (
      <span
        data-session-badge="completed"
        className={`shrink-0 rounded-[4px] bg-success/15 px-1.5 py-[1px] text-[11px] leading-[15px] font-medium text-success tabular-nums ${hideClass}`}
      >
        {t("sidebar.sessionCompletedHint")}
        {unread > 1 ? ` · ${unread}` : ""}
      </span>
    );
  }
  if (unread > 0) {
    return (
      <span className={`shrink-0 rounded-[4px] bg-selector px-1.5 py-[1px] text-[11.5px] leading-[15px] font-medium text-tx-secondary tabular-nums ${hideClass}`}>
        {unread}
      </span>
    );
  }
  if (relTime) {
    return (
      <span
        className={`shrink-0 text-[12px] tabular-nums ${hideClass} ${
          isActive ? "text-tx-secondary" : "text-tx-muted"
        }`}
      >
        {relTime}
      </span>
    );
  }
  return null;
});

SessionRowRightBadge.displayName = "SessionRowRightBadge";

function formatRelativeTime(
  iso: string,
  t: (key: I18nKey, vars?: Record<string, string | number>) => string
): string {
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return t("time.justNow");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}${t("time.minAgo")}`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}${t("time.hourAgo")}`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay === 1) return t("time.yesterday");
  if (diffDay < 30) return `${diffDay}${t("time.dayAgo")}`;
  return `${Math.floor(diffDay / 30)}${t("time.monthAgo")}`;
}

interface SessionRowProps {
  sessionId: string;
  sessionPath: string;
  cwd: string;
  isolated: boolean;
  name: string;
  label: string;
  isActive: boolean;
  isPinned: boolean;
  unread: number;
  relTime: string;
  menuOpen: boolean;
  onOpen: (sessionPath: string) => void;
  onToggleMenu: (sessionPath: string) => void;
  onTogglePin: (sessionId: string, nextPinned: boolean) => void;
  onRename: (sessionId: string, sessionPath: string, name: string) => void;
  onOpenInIde: (cwd: string, ideId: string) => void;
  onArchive: (sessionId: string, anchorRect: DOMRect) => void;
}

// Memoised row: primitive props only, so a `current` swap or unrelated store change
// does not re-render every session in the list.
const SessionRow: React.FC<SessionRowProps> = memo(
  ({
    sessionId,
    sessionPath,
    cwd,
    isolated,
    name,
    label,
    isActive,
    isPinned,
    unread,
    relTime,
    menuOpen,
    onOpen,
    onToggleMenu,
    onTogglePin,
    onRename,
    onOpenInIde,
    onArchive,
  }) => {
    const { t } = useI18n();
    const menuTriggerRef = useRef<HTMLButtonElement>(null);
    const [menuStyle, setMenuStyle] = useState<AnchoredMenuStyle | null>(null);
    const appMenuButtonRef = useRef<HTMLButtonElement>(null);
    const appSubmenuRef = useRef<HTMLDivElement>(null);
    const submenuCloseTimerRef = useRef<number | null>(null);
    const [appSubmenuOpen, setAppSubmenuOpen] = useState(false);
    const [appSubmenuStyle, setAppSubmenuStyle] = useState<AnchoredMenuStyle | null>(null);
    const [installedIdes, setInstalledIdes] = useState<InstalledIde[] | null>(null);
    const [idesLoading, setIdesLoading] = useState(false);
    const [idesError, setIdesError] = useState(false);

    useEffect(() => {
      if (!menuOpen) {
        setAppSubmenuOpen(false);
        setAppSubmenuStyle(null);
        return;
      }
      let cancelled = false;
      setInstalledIdes(null);
      setIdesLoading(true);
      setIdesError(false);
      api
        .workspaceDetectIdes()
        .then((ides) => {
          if (!cancelled) setInstalledIdes(ides);
        })
        .catch(() => {
          if (!cancelled) setIdesError(true);
        })
        .finally(() => {
          if (!cancelled) setIdesLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }, [menuOpen]);

    useEffect(() => {
      return () => {
        if (submenuCloseTimerRef.current !== null) {
          window.clearTimeout(submenuCloseTimerRef.current);
        }
      };
    }, []);

    const clearSubmenuCloseTimer = () => {
      if (submenuCloseTimerRef.current !== null) {
        window.clearTimeout(submenuCloseTimerRef.current);
        submenuCloseTimerRef.current = null;
      }
    };

    const openAppSubmenu = (anchor: HTMLElement) => {
      clearSubmenuCloseTimer();
      const rect = anchor.getBoundingClientRect();
      const width = 188;
      const margin = 8;
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const rightLeft = rect.right + 4;
      const left =
        rightLeft + width <= viewportWidth - margin
          ? rightLeft
          : Math.max(margin, rect.left - width - 4);
      const estimatedHeight = Math.min(280, 16 + Math.max(1, installedIdes?.length ?? 3) * 30);
      const maxHeight = Math.max(96, viewportHeight - margin * 2);
      const height = Math.min(estimatedHeight, maxHeight);
      const top = Math.min(
        Math.max(margin, rect.top),
        Math.max(margin, viewportHeight - margin - height)
      );
      setAppSubmenuStyle({ left, top, maxHeight });
      setAppSubmenuOpen(true);
    };

    const scheduleCloseAppSubmenu = () => {
      clearSubmenuCloseTimer();
      submenuCloseTimerRef.current = window.setTimeout(() => {
        setAppSubmenuOpen(false);
        submenuCloseTimerRef.current = null;
      }, 140);
    };

    const isRunningBadge = useSessionStore((s) => Boolean(s.activeRunSessionIds[sessionId]));
    const plainLabel = stripUserFileReferences(label);

    return (
      <div
        data-session-row={sessionPath}
        data-active={isActive ? "true" : undefined}
        data-running={isRunningBadge ? "true" : undefined}
        className={`pragent-session-row group relative flex h-[34px] items-center rounded-[10px] pl-3.5 pr-2 text-[13.5px] transition-all ${
          isActive
            ? "text-tx-primary font-medium"
            : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
        }`}
        title={relTime ? `${plainLabel} · ${relTime}` : plainLabel}
      >
        {isActive && (
          <span
            aria-hidden="true"
            className="pragent-sidebar-indicator pointer-events-none absolute left-[4px] top-1/2 -translate-y-1/2"
          />
        )}
        <button
          type="button"
          aria-current={isActive ? "page" : undefined}
          onClick={() => onOpen(sessionPath)}
          className={`flex h-full min-w-0 flex-1 items-center gap-1.5 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent ${
            menuOpen ? "pr-12" : "group-hover:pr-12 group-has-[:focus-visible]:pr-12"
          }`}
        >
          {isPinned && <Pin className="w-3.5 h-3.5 shrink-0 text-accent" strokeWidth={1.5} />}
          {isolated && <GitBranch className="size-3.5 shrink-0 text-accent" role="img" aria-label={t("worktree.label")}><title>{cwd}</title></GitBranch>}
          <SidebarSessionStatus sessionId={sessionId} />
          <span className={`truncate min-w-0 flex-1 ${unread > 0 && !isActive ? "font-medium text-tx-primary" : ""}`}>
            <UserFileReferenceText text={label} onOpenFile={isActive ? undefined : null} />
          </span>
          <SessionRowRightBadge
            sessionId={sessionId}
            unread={unread}
            relTime={relTime}
            isActive={isActive}
            menuOpen={menuOpen}
          />
        </button>
        <Tooltip content={t("sidebar.archiveSession")}>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              const rowEl = e.currentTarget.closest<HTMLElement>("[data-session-row]");
              onArchive(sessionId, (rowEl ?? e.currentTarget).getBoundingClientRect());
            }}
            className="absolute right-7 top-1/2 -translate-y-1/2 inline-flex h-5 w-5 items-center justify-center rounded-md opacity-0 pointer-events-none text-tx-tertiary transition-opacity group-hover:opacity-100 group-hover:pointer-events-auto group-has-[:focus-visible]:opacity-100 group-has-[:focus-visible]:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto hover:bg-hover-solid hover:text-tx-primary shrink-0 cursor-pointer"
            aria-label={t("sidebar.archiveSession")}
          >
            <Archive className="w-3.5 h-3.5" strokeWidth={1.5} />
          </button>
        </Tooltip>
        <Tooltip content={t("sidebar.moreActions")} disabled={menuOpen}>
          <button
            ref={menuTriggerRef}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              if (!menuOpen && menuTriggerRef.current) {
                setMenuStyle(
                  computeAnchoredMenuStyle(menuTriggerRef.current.getBoundingClientRect(), {
                    menuWidth: 176,
                    estimatedHeight: 168,
                    align: "right",
                  })
                );
              }
              onToggleMenu(sessionPath);
            }}
            className={`${
              menuOpen
                ? "opacity-100 pointer-events-auto"
                : "opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-has-[:focus-visible]:opacity-100 group-has-[:focus-visible]:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto"
            } absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex h-5 w-5 items-center justify-center rounded-md hover:bg-hover-solid text-tx-tertiary hover:text-tx-primary shrink-0 transition-opacity cursor-pointer`}
            aria-label={t("sidebar.moreActions")}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
          >
            <MoreHorizontal className="w-3.5 h-3.5" strokeWidth={1.5} />
          </button>
        </Tooltip>

        {menuOpen && menuStyle && typeof document !== "undefined" && createPortal(
          <>
            <div
              data-sidebar-menu="true"
              role="menu"
              style={{
                top: menuStyle.top,
                bottom: menuStyle.bottom,
                left: menuStyle.left,
                maxHeight: menuStyle.maxHeight,
              }}
              className="pragent-animate-popover fixed z-50 w-44 overflow-y-auto rounded-2xl border-[0.5px] border-bd-strong bg-elevated dsw-shadow-popover p-1.5 text-[13px]"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => onTogglePin(sessionId, !isPinned)}
                className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
              >
                {isPinned ? <PinOff className="w-3.5 h-3.5" /> : <Pin className="w-3.5 h-3.5" />}
                <span>{isPinned ? t("sidebar.unpinSession") : t("sidebar.pinSession")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => onRename(sessionId, sessionPath, name)}
                className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
              >
                <Pencil className="w-3.5 h-3.5" />
                <span>{t("sidebar.renameSession")}</span>
              </button>
              <button
                ref={appMenuButtonRef}
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={appSubmenuOpen}
                onMouseEnter={(e) => openAppSubmenu(e.currentTarget)}
                onMouseLeave={scheduleCloseAppSubmenu}
                onClick={(e) => {
                  e.stopPropagation();
                  if (appSubmenuOpen) {
                    setAppSubmenuOpen(false);
                  } else {
                    openAppSubmenu(e.currentTarget);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowRight") {
                    e.preventDefault();
                    openAppSubmenu(e.currentTarget);
                    window.requestAnimationFrame(() => {
                      appSubmenuRef.current
                        ?.querySelector<HTMLButtonElement>('[role="menuitem"]')
                        ?.focus();
                    });
                  }
                }}
                className={`flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left transition-colors cursor-pointer ${
                  appSubmenuOpen
                    ? "bg-hover text-tx-primary"
                    : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
                }`}
              >
                <Code2 className="w-3.5 h-3.5" />
                <span className="flex-1">{t("sidebar.openInApp")}</span>
                <ChevronRight className="w-3.5 h-3.5 shrink-0" />
              </button>
            </div>
            {appSubmenuOpen && appSubmenuStyle && (
              <div
                ref={appSubmenuRef}
                data-sidebar-menu="true"
                role="menu"
                aria-label={t("sidebar.openInApp")}
                style={{
                  top: appSubmenuStyle.top,
                  left: appSubmenuStyle.left,
                  maxHeight: appSubmenuStyle.maxHeight,
                }}
                className="pragent-animate-popover fixed z-50 w-[188px] overflow-y-auto rounded-2xl border-[0.5px] border-bd-strong bg-elevated dsw-shadow-popover p-1.5 text-[13px]"
                onClick={(e) => e.stopPropagation()}
                onMouseEnter={clearSubmenuCloseTimer}
                onMouseLeave={scheduleCloseAppSubmenu}
                onKeyDown={(e) => {
                  if (e.key === "ArrowLeft") {
                    e.preventDefault();
                    setAppSubmenuOpen(false);
                    appMenuButtonRef.current?.focus();
                  }
                }}
              >
                {idesLoading && (
                  <div className="flex items-center gap-2 px-2.5 py-1.5 text-tx-tertiary">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>{t("sidebar.openInAppLoading")}</span>
                  </div>
                )}
                {!idesLoading && (idesError || installedIdes?.length === 0) && (
                  <div className="px-2.5 py-1.5 text-tx-tertiary">
                    {idesError ? t("sidebar.openInAppError") : t("sidebar.openInAppEmpty")}
                  </div>
                )}
                {!idesLoading &&
                  !idesError &&
                  installedIdes?.map((ide) => (
                    <button
                      key={ide.id}
                      type="button"
                      role="menuitem"
                      onClick={(e) => {
                        e.stopPropagation();
                        setAppSubmenuOpen(false);
                        onOpenInIde(cwd, ide.id);
                      }}
                      className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
                    >
                      <Code2 className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{ide.name}</span>
                    </button>
                  ))}
              </div>
            )}
          </>,
          document.body
        )}
      </div>
    );
  }
);
SessionRow.displayName = "SessionRow";

export const LeftSidebar: React.FC<LeftSidebarProps> = ({
  forceExpanded = false,
  onCloseDrawer,
  onOpenRemoteWorkspace,
}) => {
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const sidebarWidth = useAppStore((s) => s.sidebarWidth);
  const setSidebarWidth = useAppStore((s) => s.setSidebarWidth);
  const persistPrefs = useAppStore((s) => s.persistPrefs);
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const openSettings = useAppStore((s) => s.openSettings);
  const setSessionImportOpen = useAppStore((s) => s.setSessionImportOpen);
  const lastProvider = useAppStore((s) => s.lastProvider);
  const recentCwds = useAppStore((s) => s.recentCwds);
  const sessionSearchTrigger = useAppStore((s) => s.sessionSearchTrigger);
  const updateStatus = useUpdateStore((s) => s.status);
  const availableUpdate = useUpdateStore((s) => s.availableUpdate);
  const updateProgressPct = useUpdateStore((s) => s.progressPct);
  const updateError = useUpdateStore((s) => s.error);
  const downloadedVersion = useUpdateStore((s) => s.downloadedVersion);
  const openUpdateModal = useUpdateStore((s) => s.openUpdateModal);
  const { t } = useI18n();

  const collapsed = forceExpanded ? false : sidebarCollapsed;
  const supportsWsl = /Windows/i.test(navigator.userAgent);
  const [addWorkspaceMenuOpen, setAddWorkspaceMenuOpen] = useState(false);
  const addWorkspaceMenuRef = useRef<HTMLDivElement>(null);
  const addWorkspaceButtonRef = useRef<HTMLButtonElement>(null);
  const [collapseAnimating, setCollapseAnimating] = useState(false);
  const prevCollapsedRef = useRef(collapsed);
  useEffect(() => {
    if (prevCollapsedRef.current !== collapsed) {
      prevCollapsedRef.current = collapsed;
      setAddWorkspaceMenuOpen(false);
      setCollapseAnimating(true);
      const timer = window.setTimeout(() => setCollapseAnimating(false), 200);
      return () => window.clearTimeout(timer);
    }
  }, [collapsed]);

  const sessions = useSessionStore((s) => s.sessions);
  const currentSessionId = useSessionStore((s) => s.current?.sessionId);
  const currentSessionPath = useSessionStore((s) => s.current?.sessionPath);
  const currentSessionName = useSessionStore((s) => s.current?.name);
  const activeFallbackTitle = useSessionStore((s) =>
    !s.current || s.current.name ? "" : deriveFallbackSessionTitle(s.current.linearEntries)
  );
  const currentProvider = useSessionStore((s) => s.current?.activeProvider);
  const unreadCounts = useSessionStore((s) => s.unreadCounts);
  const runStates = useSessionStore((s) => s.runStates);
  const activeRunSessionIds = useSessionStore((s) => s.activeRunSessionIds);
  const loadSessionList = useSessionStore((s) => s.loadSessionList);
  const createNewSession = useSessionStore((s) => s.createNewSession);
  const openSession = useSessionStore((s) => s.openSession);
  const renameSession = useSessionStore((s) => s.renameSession);
  const pinnedSessionIds = useAppStore((s) => s.pinnedSessionIds);
  const archivedSessionIds = useAppStore((s) => s.archivedSessionIds);
  const workspaceAliases = useAppStore((s) => s.workspaceAliases);
  const workspaceOrder = useAppStore((s) => s.workspaceOrder);
  const hiddenWorkspaces = useAppStore((s) => s.hiddenWorkspaces);
  const pinSession = useAppStore((s) => s.pinSession);
  const archiveSession = useAppStore((s) => s.archiveSession);
  const renameWorkspace = useAppStore((s) => s.renameWorkspace);
  const setWorkspaceOrder = useAppStore((s) => s.setWorkspaceOrder);
  const removeWorkspace = useAppStore((s) => s.removeWorkspace);

  const cwd = useWorkspaceStore((s) => s.projectCwd);
  const setCwd = useWorkspaceStore((s) => s.setCwd);
  const bundle = useConfigStore((s) => s.bundle);

  const activeProviderId =
    currentProvider ||
    lastProvider ||
    bundle?.effectiveSettings.defaultProvider ||
    bundle?.resolvedProviders[0]?.id ||
    "";
  const activeProviderLabel = useMemo(() => {
    if (!activeProviderId) return t("sidebar.localEngine");
    const matched = bundle?.resolvedProviders.find(
      (p) => p.id.toLowerCase() === activeProviderId.toLowerCase()
    );
    return matched?.name?.trim() || activeProviderId;
  }, [activeProviderId, bundle?.resolvedProviders, t]);

  useEffect(() => {
    loadSessionList().catch(() => {});
  }, [loadSessionList]);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [messageSearch, setMessageSearch] = useState<SessionSearchResult | "loading" | "error" | null>(null);
  const [searchProject, setSearchProject] = useState("");
  const [searchDays, setSearchDays] = useState(0);
  const [searchArchive, setSearchArchive] = useState<SessionSearchFilters["archive"]>("active");
  const [searchOldBranches, setSearchOldBranches] = useState(false);
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Record<string, boolean>>({});
  // Per-workspace "show all sessions" override; the preview folds everything past the newest few.
  const [expandedSessionLists, setExpandedSessionLists] = useState<Record<string, boolean>>({});
  const [menuSessionPath, setMenuSessionPath] = useState<string | null>(null);
  const [menuWorkspaceKey, setMenuWorkspaceKey] = useState<string | null>(null);
  const [menuWorkspaceStyle, setMenuWorkspaceStyle] = useState<AnchoredMenuStyle | null>(null);
  const [dragWsKey, setDragWsKey] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<WorkspaceDropTarget | null>(null);
  const [, setRelativeTimeTick] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchRequest = useRef(0);
  const draggingRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const wsDragCleanupRef = useRef<(() => void) | null>(null);
  const suppressWsClickRef = useRef(false);
  const wsGroupRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        setRelativeTimeTick((n) => (n + 1) % 1_000_000);
      }
    }, 60_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      wsDragCleanupRef.current?.();
      wsDragCleanupRef.current = null;
      searchRequest.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!addWorkspaceMenuOpen) return;
    const menu = addWorkspaceMenuRef.current;
    menu?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu?.contains(event.target)) {
        setAddWorkspaceMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [addWorkspaceMenuOpen]);

  useEffect(() => {
    if (!menuSessionPath && !menuWorkspaceKey) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMenuSessionPath(null);
        setMenuWorkspaceKey(null);
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest("[data-sidebar-menu]")) return;
      if (target?.closest('[aria-haspopup="menu"]')) return;
      setMenuSessionPath(null);
      setMenuWorkspaceKey(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [menuSessionPath, menuWorkspaceKey]);

  const onResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragCleanupRef.current?.();
    draggingRef.current = true;
    const handle = e.currentTarget;
    handle.setPointerCapture?.(e.pointerId);
    const startX = e.clientX;
    const startWidth = sidebarWidth;
    let latestWidth = startWidth;
    let rafId: number | null = null;
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const applyDomWidth = (width: number) => {
      const clamped = Math.max(216, Math.min(420, Math.round(width)));
      latestWidth = clamped;
      document.documentElement.style.setProperty("--ui-sidebar-w", `${clamped}px`);
    };

    const onMove = (pe: PointerEvent) => {
      if (!draggingRef.current) return;
      const target = startWidth + (pe.clientX - startX);
      latestWidth = Math.max(216, Math.min(420, Math.round(target)));
      if (rafId === null) {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          applyDomWidth(latestWidth);
        });
      }
    };

    const cleanup = () => {
      draggingRef.current = false;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };

    const onUp = () => {
      cleanup();
      setSidebarWidth(latestWidth);
      persistPrefs();
    };

    const onCancel = () => {
      cleanup();
      document.documentElement.style.setProperty("--ui-sidebar-w", `${startWidth}px`);
      setSidebarWidth(startWidth);
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
  };

  useEffect(() => {
    if (sessionSearchTrigger > 0) {
      setSearchOpen(true);
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [sessionSearchTrigger]);

  const resetSearchResults = () => {
    searchRequest.current += 1;
    setMessageSearch(null);
  };

  const updateSearchQuery = (value: string) => {
    setSearchQuery(value);
    resetSearchResults();
  };

  const closeSearch = () => {
    updateSearchQuery("");
    setSearchOpen(false);
  };

  const searchMessages = async () => {
    const query = searchQuery.trim();
    if (!query || messageSearch === "loading") return;
    const request = ++searchRequest.current;
    setMessageSearch("loading");
    try {
      const result = await api.sessionSearch(query, {
        project: searchProject || undefined,
        updatedSince: searchDays ? new Date(Date.now() - searchDays * 86400000).toISOString() : undefined,
        archive: searchArchive,
        archivedSessionIds,
        includeOldBranches: searchOldBranches,
      });
      if (request === searchRequest.current) setMessageSearch(result);
    } catch {
      if (request === searchRequest.current) setMessageSearch("error");
    }
  };

  const normWs = normalizeWorkspacePathKey;
  const searchProjects = useMemo(() => {
    const projects = new Map<string, string>();
    for (const path of [cwd, ...recentCwds, ...sessions.map((session) => session.projectCwd ?? session.cwd)]) {
      if (path) projects.set(normalizeWorkspacePathKey(path), path);
    }
    return [...projects.entries()].sort(([, first], [, second]) => first.localeCompare(second));
  }, [cwd, recentCwds, sessions]);

  const pinnedSet = useMemo(() => new Set(pinnedSessionIds), [pinnedSessionIds]);

  // Group by project path, not the checkout used by an individual session.
  const workspaceGroups = useMemo(() => {
    const map = new Map<string, { displayPath: string; items: SessionSummary[] }>();
    const hiddenKeys = new Set(hiddenWorkspaces.map((path) => normWs(path)));
    const ensureWs = (rawPath: string) => {
      const k = normWs(rawPath);
      if (!map.has(k)) {
        map.set(k, { displayPath: rawPath, items: [] });
      }
      return map.get(k)!;
    };

    if (cwd && !hiddenKeys.has(normWs(cwd))) ensureWs(cwd);
    for (const rc of recentCwds) {
      if (!rc) continue;
      const recentKey = normWs(rc);
      if (hiddenKeys.has(recentKey)) continue;
      const hasSession = sessions.some((s) => normWs(s.projectCwd ?? s.cwd) === recentKey);
      if (recentKey === normWs(cwd) || hasSession) {
        ensureWs(rc);
      }
    }
    const q = searchQuery.trim().toLowerCase();
    const archived = new Set(archivedSessionIds);
    for (const s of sessions) {
      if (archived.has(s.sessionId)) continue;
      if (s.sessionId !== currentSessionId && isSupersededSessionPath(s.sessionPath)) continue;
      const project = s.projectCwd ?? s.cwd;
      const wsKey = normWs(project);
      if (hiddenKeys.has(wsKey)) continue;
      // Keep created worktrees discoverable even before their first prompt.
      // A running session must never be hidden by a stale "no user message" snapshot:
      // it is clearly in use, and its row is patch-updated when the prompt is sent.
      const isRunningSession = Boolean(activeRunSessionIds[s.sessionId]);
      if (
        !s.hasUserMessage &&
        !s.projectCwd &&
        !isRunningSession &&
        s.sessionId !== currentSessionId
      ) {
        continue;
      }
      const ws = project || "__default__";
      const group = ensureWs(ws);
      const displayWsLabel = ws === "__default__" ? t("sidebar.defaultWorkspace") : ws;
      if (
        !q ||
        (s.name || "").toLowerCase().includes(q) ||
        s.previewText.toLowerCase().includes(q) ||
        displayWsLabel.toLowerCase().includes(q)
      ) {
        group.items.push(s);
      }
    }

    const pinRank = new Map(pinnedSessionIds.map((id, index) => [id, index]));
    for (const group of map.values()) {
      group.items.sort((a, b) => {
        const aRank = pinRank.get(a.sessionId);
        const bRank = pinRank.get(b.sessionId);
        if (aRank !== undefined || bRank !== undefined) {
          if (aRank === undefined) return 1;
          if (bRank === undefined) return -1;
          return aRank - bRank;
        }
        return b.updatedAt.localeCompare(a.updatedAt);
      });
    }

    let entries = Array.from(map.entries()).map(([key, { displayPath, items }]) => {
      const label =
        workspaceAliases[key] ||
        (key === "__default__"
          ? t("sidebar.defaultWorkspace")
          : displayPath.split(/[\\/]/).filter(Boolean).pop() || displayPath);
      return { wsPath: displayPath, wsKey: key, label, sessions: items };
    });

    if (q) {
      entries = entries.filter(
        (g) => g.sessions.length > 0 || g.wsPath.toLowerCase().includes(q)
      );
    }

    // Preserve user-defined order (and stable alphabetical order for newly discovered items);
    // never reshuffle workspaces when switching sessions or receiving activity.
    return sortWorkspaceGroups(entries, workspaceOrder);
  }, [
    sessions,
    cwd,
    recentCwds,
    searchQuery,
    t,
    pinnedSessionIds,
    archivedSessionIds,
    workspaceAliases,
    workspaceOrder,
    hiddenWorkspaces,
    currentSessionId,
    activeRunSessionIds,
  ]);

  // Seed newly discovered workspaces into persisted `workspaceOrder` so their positions
  // stay fixed even as new workspaces are opened later.
  useEffect(() => {
    if (searchQuery.trim() || workspaceGroups.length === 0) return;
    const normalizedExisting = normalizeWorkspaceOrderList(workspaceOrder);
    const existingSet = new Set(normalizedExisting);
    const missing = workspaceGroups
      .map((g) => g.wsKey)
      .filter((k) => !existingSet.has(k));
    if (missing.length > 0) {
      setWorkspaceOrder([...normalizedExisting, ...missing]);
    }
  }, [searchQuery, workspaceGroups, workspaceOrder, setWorkspaceOrder]);

  const startWorkspaceDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, sourceWsKey: string) => {
      if (e.button !== 0 || searchQuery.trim() || workspaceGroups.length < 2) return;
      if (e.target instanceof Element && e.target.closest("[data-ws-action], [role='menu']")) return;

      wsDragCleanupRef.current?.();
      const startX = e.clientX;
      const startY = e.clientY;
      const visibleKeys = workspaceGroups.map((g) => g.wsKey);
      const baseOrder = workspaceOrder;
      let active = false;
      let latestTarget: WorkspaceDropTarget | null = null;
      let prevUserSelect = "";
      let prevCursor = "";

      const updateTarget = (clientY: number) => {
        const rects = visibleKeys.flatMap((key) => {
          const el = wsGroupRefs.current.get(key);
          if (!el) return [];
          const rect = el.getBoundingClientRect();
          return rect.height > 0 ? [{ wsKey: key, top: rect.top, bottom: rect.bottom }] : [];
        });
        const next = resolveWorkspaceDropTarget(clientY, rects, sourceWsKey);
        latestTarget = next;
        setDropTarget((prev) =>
          prev?.wsKey === next?.wsKey && prev?.edge === next?.edge ? prev : next
        );
      };

      const onMove = (ev: PointerEvent) => {
        if (!active) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
          active = true;
          suppressWsClickRef.current = true;
          prevUserSelect = document.body.style.userSelect;
          prevCursor = document.body.style.cursor;
          document.body.style.userSelect = "none";
          document.body.style.cursor = "grabbing";
          window.getSelection()?.removeAllRanges();
          setMenuWorkspaceKey(null);
          setDragWsKey(sourceWsKey);
        }
        updateTarget(ev.clientY);
      };

      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("blur", onCancel);
        if (active) {
          document.body.style.userSelect = prevUserSelect;
          document.body.style.cursor = prevCursor;
          requestAnimationFrame(() => {
            suppressWsClickRef.current = false;
          });
        }
        setDragWsKey(null);
        setDropTarget(null);
        if (wsDragCleanupRef.current === cleanup) {
          wsDragCleanupRef.current = null;
        }
      };

      const onUp = (ev: PointerEvent) => {
        if (active) {
          updateTarget(ev.clientY);
          const target = latestTarget;
          if (target && target.wsKey !== sourceWsKey) {
            const next = reorderWorkspaceOrder(
              visibleKeys,
              baseOrder,
              sourceWsKey,
              target.wsKey,
              target.edge
            );
            setWorkspaceOrder(next);
          }
        }
        cleanup();
      };

      const onCancel = () => {
        cleanup();
      };

      wsDragCleanupRef.current = cleanup;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("blur", onCancel);
    },
    [searchQuery, workspaceGroups, workspaceOrder, setWorkspaceOrder]
  );

  const handleNewSession = async (targetCwd?: string) => {
    try {
      const dir = targetCwd || cwd;
      if (!dir) {
        await handleAddWorkspace();
        return;
      }
      await createNewSession(dir);
      onCloseDrawer?.();
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const closeAddWorkspaceMenu = () => {
    setAddWorkspaceMenuOpen(false);
    addWorkspaceButtonRef.current?.focus();
  };

  const handleAddWorkspaceMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const { key } = event;
    if (!addWorkspaceMenuOpen) {
      if (key === "ArrowDown" && event.target === addWorkspaceButtonRef.current) {
        event.preventDefault();
        setAddWorkspaceMenuOpen(true);
      }
      return;
    }
    if (key === "Escape" || key === "Tab") {
      if (key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
      closeAddWorkspaceMenu();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return;
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    if (!items.length) return;
    event.preventDefault();
    const current = items.findIndex((item) => item === document.activeElement);
    const last = items.length - 1;
    if (key === "Home") items[0]?.focus();
    if (key === "End") items[last]?.focus();
    if (key === "ArrowDown") items[(current + 1) % items.length]?.focus();
    if (key === "ArrowUp") items[current <= 0 ? last : current - 1]?.focus();
  };

  const handleAddWorkspace = async () => {
    closeAddWorkspaceMenu();
    try {
      const picked = await api.workspacePickDirectory();
      if (!picked) return;
      await createNewSession(picked);
      onCloseDrawer?.();
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenRemoteWorkspace = (mode: "ssh" | "wsl") => {
    closeAddWorkspaceMenu();
    onCloseDrawer?.();
    onOpenRemoteWorkspace(mode);
  };

  const handleOpenSession = useCallback(
    async (sessionPath: string) => {
      try {
        const loaded = await openSession(sessionPath);
        if (!loaded) return;
        onCloseDrawer?.();
      } catch (err) {
        appToast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [openSession, onCloseDrawer]
  );

  const openSearchHit = async (hit: SessionSearchHit) => {
    if (hit.branchLeafId && !await appConfirm({
      title: t("sidebar.searchOldBranch"),
      message: t("sidebar.searchOldBranchConfirm"),
      confirmLabel: t("sidebar.searchSwitchBranch"),
    })) return;
    try {
      let loaded = await openSession(hit.sessionPath);
      if (!loaded) return;
      if (loaded.sessionId !== hit.sessionId) throw new Error(t("sidebar.searchMessageTargetMissing"));
      if (hit.branchLeafId && !loaded.linearEntries.some((entry) => entry.id === hit.entryId)) {
        const next = await useSessionStore.getState().switchBranch(hit.branchLeafId, false, hit.entryId);
        if (!next) return;
        loaded = next;
      }
      const current = useSessionStore.getState().current;
      if (current?.sessionId !== loaded.sessionId || current.activeLeafId !== loaded.activeLeafId) return;
      if (!current.linearEntries.some((entry) => entry.id === hit.entryId)) throw new Error(t("sidebar.searchMessageTargetMissing"));
      useAppStore.setState({ activeMainView: "chat", sessionSearchTarget: { sessionId: loaded.sessionId, entryId: hit.entryId } });
      onCloseDrawer?.();
    } catch (error) {
      void appAlert({ title: t("sidebar.searchMessageOpenFailed"), message: String(error).replace(/^Error: /, "") });
    }
  };

  const handleRenameWorkspace = async (group: { wsKey: string; label: string }) => {
    setMenuWorkspaceKey(null);
    const next = await appPrompt({
      title: t("sidebar.renameWorkspacePrompt"),
      defaultValue: workspaceAliases[group.wsKey] || group.label,
    });
    if (next === null) return;
    renameWorkspace(group.wsKey, next.trim());
  };

  const handleRevealWorkspace = async (wsPath: string) => {
    setMenuWorkspaceKey(null);
    if (!wsPath || wsPath === "__default__") return;
    try {
      await api.workspaceOpenDir(wsPath);
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveWorkspace = async (group: { wsKey: string; wsPath: string; label: string }) => {
    setMenuWorkspaceKey(null);
    const ok = await appConfirm({
      title: t("sidebar.deleteWorkspace"),
      message: t("sidebar.deleteWorkspaceConfirm", { name: group.label }),
      destructive: true,
    });
    if (!ok) return;
    removeWorkspace(group.wsKey);
    if (cwd && normWs(cwd) === group.wsKey) {
      useSessionStore.setState({
        current: null,
        composerDraft: "",
        composerImages: [],
        sessionModifiedFiles: [],
        isRunning: false,
        runningSessionId: null,
        waitingForModel: false,
        streaming: null,
        liveTools: {},
        liveInlineBash: null,
        lastError: null,
        lastRunStatus: null,
        retryInfo: null,
        pendingPlanReview: null,
        pendingToolApproval: null,
        pendingUserQuestion: null,
        steeringQueue: [],
        followUpQueue: [],
      });
      await setCwd("");
    }
  };

  const toggleWorkspace = (wsKey: string, currentlyCollapsed: boolean) => {
    setCollapsedWorkspaces((prev) => ({
      ...prev,
      [wsKey]: !currentlyCollapsed,
    }));
  };

  const handleRenameFromMenu = useCallback(
    async (sessionId: string, sessionPath: string, name: string) => {
      setMenuSessionPath(null);
      const next = await appPrompt({
        title: t("header.renamePrompt"),
        defaultValue: name || "",
      });
      if (!next || !next.trim()) return;
      try {
        if (currentSessionId === sessionId) {
          await renameSession(next.trim());
        } else {
          await api.sessionRenameByPath(sessionPath, next.trim());
        }
        await loadSessionList();
      } catch (err) {
        appToast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [t, currentSessionId, renameSession, loadSessionList]
  );

  const handleArchiveSession = useCallback(
    async (sessionId: string, anchorRect: DOMRect) => {
      setMenuSessionPath(null);
      if (useSessionStore.getState().runStates[sessionId]?.isRunning) {
        void appAlert({
          title: t("sidebar.archiveSession"),
          message: t("sidebar.archiveRunning"),
        });
        return;
      }
      const confirmed = await appConfirm({
        title: t("sidebar.archiveSession"),
        message: t("sidebar.archiveConfirm"),
        confirmLabel: t("sidebar.archiveConfirmAction"),
        anchorRect,
      });
      if (!confirmed) return;
      archiveSession(sessionId);
      if (currentSessionId === sessionId) {
        useSessionStore.setState({
          current: null,
          composerDraft: "",
          composerImages: [],
          sessionModifiedFiles: [],
          isRunning: false,
          runningSessionId: null,
          waitingForModel: false,
          streaming: null,
          liveTools: {},
          liveInlineBash: null,
          lastError: null,
          lastRunStatus: null,
          retryInfo: null,
          pendingPlanReview: null,
          pendingToolApproval: null,
          pendingUserQuestion: null,
          steeringQueue: [],
          followUpQueue: [],
        });
      }
    },
    [t, currentSessionId, archiveSession]
  );

  const handleOpenInIde = useCallback(async (dir: string, ideId: string) => {
    setMenuSessionPath(null);
    if (!dir) return;
    try {
      await api.workspaceOpenInIde(dir, ideId);
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const handleToggleSessionMenu = useCallback((sessionPath: string) => {
    setMenuSessionPath((open) => (open === sessionPath ? null : sessionPath));
  }, []);

  const handleTogglePin = useCallback(
    (sessionId: string, nextPinned: boolean) => {
      pinSession(sessionId, nextPinned);
      setMenuSessionPath(null);
    },
    [pinSession]
  );

  const cycleTheme = () => {
    setTheme(theme === "light" ? "dark" : "light");
  };

  const ThemeIcon = theme === "light" ? Sun : Moon;
  const themeLabel = theme === "light" ? t("settings.theme.light") : t("settings.theme.dark");

  return (
    <aside
      aria-hidden={collapsed || undefined}
      style={{
        width: collapsed ? 0 : forceExpanded ? 288 : "var(--ui-sidebar-w)",
      }}
      className={`relative flex h-full shrink-0 flex-col bg-sidebar select-none ${
        collapseAnimating ? "transition-[width,opacity] duration-150 ease-[var(--ui-ease-snap)]" : ""
      } ${
        collapsed
          ? "pointer-events-none invisible overflow-hidden px-0 pt-0 pb-0 opacity-0"
          : "px-2.5 pt-2 pb-2 opacity-100 dsw-shadow-sidebar"
      }`}
    >
      {!forceExpanded && !collapsed && (
        <Tooltip content={t("sidebar.resizeTip")} side="top">
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("sidebar.resizeTip")}
            onPointerDown={onResizePointerDown}
            onDoubleClick={() => {
              setSidebarWidth(288);
              persistPrefs();
            }}
            className="absolute -right-1 top-0 bottom-0 w-2 cursor-col-resize z-20 group touch-none"
          >
            <div className="pragent-resize-rail mx-auto h-full w-[2px] bg-transparent group-hover:bg-accent/50 transition-colors" />
          </div>
        </Tooltip>
      )}

      {/* 侧栏主操作：克制的中性描边表面按钮，仅在图标与悬停态体现主题强调色 */}
      <div data-testid="sidebar-top-actions" className="pb-2 shrink-0">
        <button
          type="button"
          onClick={() => handleNewSession()}
          className="group flex h-9 w-full cursor-pointer items-center justify-center gap-1.5 rounded-[var(--ui-radius)] border-[0.5px] border-bd-strong/85 bg-surface px-3 text-[13.5px] font-medium text-tx-primary transition-[background-color,border-color,color] hover:border-accent/45 hover:bg-elevated focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 active:bg-hover"
        >
          <Plus className="h-3.5 w-3.5 shrink-0 text-accent transition-transform duration-150 group-hover:scale-105" strokeWidth={2.2} />
          <span className="truncate">{t("sidebar.newSession")}</span>
        </button>
      </div>

      {/* Workspaces Section Header */}
      <div className="border-t border-bd-divider pt-2 pb-1 px-2 flex items-center justify-between gap-2 shrink-0">
        <span className="text-[12.5px] font-medium text-tx-tertiary select-none">
          {t("sidebar.workspaces")}
        </span>
        <div className="flex items-center gap-0.5">
          <Tooltip content={t("sidebar.importSession")}>
            <button
              type="button"
              data-testid="sidebar-import-session"
              onClick={() => setSessionImportOpen(true)}
              aria-label={t("sidebar.importSession")}
              className="flex h-[24px] w-[24px] items-center justify-center rounded-md text-tx-tertiary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
            >
              <ImportIcon className="w-4 h-4" strokeWidth={1.5} />
            </button>
          </Tooltip>
          <div
            ref={addWorkspaceMenuRef}
            className="relative"
            onKeyDown={handleAddWorkspaceMenuKeyDown}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setAddWorkspaceMenuOpen(false);
            }}
          >
            <Tooltip content={t("sidebar.addWorkspace")} disabled={addWorkspaceMenuOpen}>
              <button
                ref={addWorkspaceButtonRef}
                type="button"
                onClick={() => {
                  setMenuSessionPath(null);
                  setMenuWorkspaceKey(null);
                  setAddWorkspaceMenuOpen((open) => !open);
                }}
                aria-label={t("sidebar.addWorkspace")}
                aria-haspopup="menu"
                aria-expanded={addWorkspaceMenuOpen}
                className="flex h-[24px] w-[24px] items-center justify-center rounded-md text-tx-tertiary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/30"
              >
                <Plus aria-hidden="true" className="w-4 h-4" strokeWidth={1.7} />
              </button>
            </Tooltip>
            {addWorkspaceMenuOpen && (
              <div
                data-sidebar-menu="true"
                role="menu"
                aria-label={t("sidebar.addWorkspace")}
                className="pragent-animate-popover absolute right-0 top-full z-50 mt-1.5 w-44 rounded-xl border-[0.5px] border-bd-strong bg-elevated p-1.5 text-[13px] dsw-shadow-popover"
              >
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => void handleAddWorkspace()}
                  className={addWorkspaceItemClass}
                >
                  <FolderOpen aria-hidden="true" className="h-3.5 w-3.5 text-tx-tertiary" />
                  <span>{t("sidebar.addWorkspaceLocal")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => handleOpenRemoteWorkspace("ssh")}
                  className={addWorkspaceItemClass}
                >
                  <Terminal aria-hidden="true" className="h-3.5 w-3.5 text-tx-tertiary" />
                  <span>{t("remote.ssh.title")}</span>
                </button>
                {supportsWsl && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    onClick={() => handleOpenRemoteWorkspace("wsl")}
                    className={addWorkspaceItemClass}
                  >
                    <Terminal aria-hidden="true" className="h-3.5 w-3.5 text-tx-tertiary" />
                    <span>{t("sidebar.addWorkspaceWsl")}</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 通过 /resume 打开的侧栏搜索 */}
      {searchOpen && (
        <div className="mb-1.5 shrink-0 px-0.5">
          <div className="flex w-full items-center gap-1.5 rounded-lg border border-bd-subtle bg-canvas px-2 h-8 focus-within:border-bd-focus">
            <Search className="w-3.5 h-3.5 text-tx-muted shrink-0" strokeWidth={1.5} />
            <input
              ref={searchInputRef}
              type="text"
              autoFocus
              value={searchQuery}
              maxLength={128}
              onChange={(e) => updateSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  void searchMessages();
                } else if (e.key === "Escape") {
                  e.stopPropagation();
                  closeSearch();
                }
              }}
              aria-label={t("sidebar.searchPlaceholder")}
              placeholder={t("sidebar.searchPlaceholder")}
              className="w-full bg-transparent text-[13px] text-tx-primary placeholder:text-tx-muted focus:outline-none"
            />
            <button
              type="button"
              onClick={closeSearch}
              className="text-tx-muted hover:text-tx-primary"
              aria-label={t("settings.clearSearch")}
            >
              <X className="w-3.5 h-3.5" strokeWidth={1.5} />
            </button>
          </div>
          {searchQuery.trim() && (
            <div className="mt-1.5 space-y-1.5 rounded-xl border border-bd-subtle bg-elevated/65 p-2 text-[12.5px] text-tx-secondary">
              <div>
                <Select
                  ariaLabel={t("sidebar.searchProject")}
                  value={searchProject}
                  onChange={(value) => {
                    setSearchProject(value);
                    resetSearchResults();
                  }}
                  className="h-7 w-full rounded-lg border border-bd-subtle bg-canvas pl-2 pr-2 text-[12.5px] text-tx-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-accent"
                >
                  <option value="">{t("sidebar.searchAllProjects")}</option>
                  {searchProjects.map(([key, path]) => (
                    <option key={key} value={path}>
                      {workspaceAliases[key] || path}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="flex gap-1.5">
                <div className="flex-1 min-w-0">
                  <Select
                    ariaLabel={t("sidebar.searchTime")}
                    value={String(searchDays)}
                    onChange={(value) => {
                      setSearchDays(Number(value));
                      resetSearchResults();
                    }}
                    className="h-7 w-full rounded-lg border border-bd-subtle bg-canvas pl-2 pr-2 text-[12.5px] text-tx-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-accent"
                  >
                    <option value="0">{t("sidebar.searchAnyTime")}</option>
                    {[7, 30, 90].map((days) => (
                      <option key={days} value={days}>
                        {t("sidebar.searchRecentDays", { days })}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="flex-1 min-w-0">
                  <Select
                    ariaLabel={t("sidebar.searchArchive")}
                    value={searchArchive}
                    onChange={(value) => {
                      setSearchArchive(value as SessionSearchFilters["archive"]);
                      resetSearchResults();
                    }}
                    className="h-7 w-full rounded-lg border border-bd-subtle bg-canvas pl-2 pr-2 text-[12.5px] text-tx-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-accent"
                  >
                    {(["active", "archived", "all"] as const).map((state) => (
                      <option key={state} value={state}>
                        {t(`sidebar.searchArchive.${state}`)}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>
              <div className="flex items-center justify-between gap-2 pt-0.5">
                <label className="flex items-center gap-1.5 text-[12px] text-tx-secondary cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={searchOldBranches}
                    onChange={(event) => {
                      setSearchOldBranches(event.currentTarget.checked);
                      resetSearchResults();
                    }}
                    className="accent-[var(--ui-accent)] rounded"
                  />
                  <span>{t("sidebar.searchIncludeOldBranches")}</span>
                </label>
                <button
                  type="button"
                  disabled={messageSearch === "loading"}
                  onClick={() => void searchMessages()}
                  className="h-6 rounded-md bg-accent-subtle px-2.5 text-[12px] font-medium text-accent-ink hover:bg-accent/20 focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-60 cursor-pointer transition-colors"
                >
                  {t("sidebar.searchMessages")}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Project Groups + Session Rows */}
      <div data-testid="sidebar-scroll-area" className="no-scrollbar flex-1 overflow-y-auto pb-2">
        {searchOpen && messageSearch !== null && (
          <section aria-label={t("sidebar.searchMessages")} className="mb-2 border-b border-bd-subtle pb-2">
            {messageSearch === "loading" || messageSearch === "error" ? (
              <p role="status" className="px-2 py-1 text-[13px] text-tx-secondary">
                {t(messageSearch === "loading" ? "sidebar.searchMessagesLoading" : "sidebar.searchMessagesFailed")}
              </p>
            ) : (
              <>
                <p role="status" className="px-2 py-1 text-[13px] text-tx-secondary">
                  {messageSearch.hits.length === 0 ? t("sidebar.searchMessagesEmpty") : t("sidebar.searchMessages")}
                  {messageSearch.limited && <span className="block">{t("sidebar.searchMessagesLimited")}</span>}
                </p>
                <p className="px-2 pb-1 text-[12px] text-tx-muted">{t(searchOldBranches ? "sidebar.searchScopeAll" : "sidebar.searchScopeActive")}</p>
                {messageSearch.hits.map((hit) => (
                  <button
                    type="button"
                    key={`${hit.sessionPath}:${hit.entryId}`}
                    onClick={() => void openSearchHit(hit)}
                    className="block w-full min-w-0 rounded-lg px-2 py-1.5 text-left text-tx-primary hover:bg-hover"
                  >
                    <span className="block truncate text-[12px] text-tx-secondary">{hit.sessionName || hit.cwd}</span>
                    {hit.branchLeafId && <span className="text-[12px] text-accent">{t("sidebar.searchOldBranch")}</span>}
                    <span className="block line-clamp-2 break-all text-[13px]">{hit.snippet}</span>
                  </button>
                ))}
              </>
            )}
          </section>
        )}
        {workspaceGroups.length === 0 ? (
          <div className="px-3 py-6 text-center text-[13px] text-tx-muted">
            {t("sidebar.noWorkspaces")}
          </div>
        ) : (
          workspaceGroups.map((group) => {
            const activeWsRaw = cwd;
            const isActiveWs = Boolean(activeWsRaw) && group.wsKey === normWs(activeWsRaw);
            const hasSearch = searchQuery.trim().length > 0;
            const isCollapsed = hasSearch
              ? false
              : collapsedWorkspaces[group.wsKey] ??
                (workspaceGroups.length > 1 && !isActiveWs);
            const isDraggingThis = dragWsKey === group.wsKey;
            const dropEdge = dropTarget?.wsKey === group.wsKey ? dropTarget.edge : null;
            const wsStatus = summarizeWorkspaceStatus(
              group.sessions,
              unreadCounts,
              runStates,
              activeRunSessionIds
            );
            const wsNeedsActionCount = wsStatus.questionCount + wsStatus.attentionCount;
            // A long workspace only previews its newest few sessions; pinned and currently
            // open ones always stay visible so this fold can never hide what you are using.
            const sessionsExpanded = Boolean(expandedSessionLists[group.wsKey]);
            const sessionSlice = splitSidebarSessions(group.sessions, {
              pinned: pinnedSet,
              activeSessionId: currentSessionId,
              expanded: sessionsExpanded,
              searching: hasSearch,
            });
            return (
              <div
                key={group.wsKey}
                ref={(el) => {
                  if (el) {
                    wsGroupRefs.current.set(group.wsKey, el);
                  } else {
                    wsGroupRefs.current.delete(group.wsKey);
                  }
                }}
                data-workspace-group={group.wsKey}
                className={`relative mt-0.5 first:mt-0 transition-opacity ${
                  isDraggingThis ? "opacity-50" : ""
                }`}
              >
                {dropEdge === "before" && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute -top-0.5 left-2 right-2 h-[2px] rounded-full bg-accent"
                  />
                )}
                {/* Project Group Row */}
                <div
                  onPointerDown={(e) => startWorkspaceDrag(e, group.wsKey)}
                  className={`group relative flex h-8 items-center justify-between rounded-[var(--ui-radius-pill)] px-1.5 text-[14px] transition-colors ${
                    hasSearch ? "cursor-pointer" : "cursor-grab active:cursor-grabbing"
                  } ${dropEdge ? "bg-hover" : "hover:bg-hover"}`}
                  title={
                    group.wsKey === "__default__"
                      ? group.label
                      : hasSearch
                        ? group.wsPath
                        : `${group.wsPath} · ${t("sidebar.dragWorkspace")}`
                  }
                >
                  <button
                    type="button"
                    aria-expanded={!isCollapsed}
                    onClick={() => {
                      if (suppressWsClickRef.current) {
                        suppressWsClickRef.current = false;
                        return;
                      }
                      toggleWorkspace(group.wsKey, isCollapsed);
                    }}
                    className="flex h-full flex-1 items-center gap-1.5 min-w-0 text-left rounded-md focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent"
                  >
                    <ChevronRight
                      className={`w-4 h-4 shrink-0 transition-transform duration-150 ${
                        isActiveWs ? "text-tx-secondary" : "text-tx-muted group-hover:text-tx-secondary"
                      } ${isCollapsed ? "" : "rotate-90"}`}
                      strokeWidth={1.6}
                    />
                    <span
                      aria-hidden="true"
                      className={`flex h-4 w-4 shrink-0 items-center justify-center transition-colors ${
                        isActiveWs
                          ? "text-accent"
                          : "text-tx-tertiary group-hover:text-tx-secondary"
                      }`}
                    >
                      {isActiveWs ? (
                        <FolderOpen className="w-4 h-4" strokeWidth={1.6} />
                      ) : (
                        <Folder className="w-4 h-4" strokeWidth={1.6} />
                      )}
                    </span>
                    <span
                      className={`truncate ${
                        isActiveWs
                          ? "font-semibold text-tx-primary"
                          : "font-medium text-tx-secondary group-hover:text-tx-primary"
                      }`}
                    >
                      {group.label}
                    </span>
                    {isCollapsed && wsNeedsActionCount > 0 && (
                      <span
                        data-ws-badge="question"
                        title={t("sidebar.workspaceAttentionTitle", { count: wsNeedsActionCount })}
                        className="inline-flex items-center gap-1 rounded-[4px] bg-warning/15 px-1.5 py-[1px] text-[11px] leading-[15px] font-medium text-warning tabular-nums shrink-0"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-warning" />
                        {wsNeedsActionCount}
                      </span>
                    )}
                    {isCollapsed && wsStatus.completedUnreadCount > 0 && (
                      <span
                        data-ws-badge="completed"
                        title={t("sidebar.workspaceUnreadTitle", { count: wsStatus.completedUnreadCount })}
                        className="inline-flex items-center gap-1 rounded-[4px] bg-success/15 px-1.5 py-[1px] text-[11px] leading-[15px] font-medium text-success tabular-nums shrink-0"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-success" />
                        {wsStatus.completedUnreadCount}
                      </span>
                    )}
                    {isCollapsed && wsStatus.errorCount > 0 && (
                      <span
                        data-ws-badge="error"
                        className="h-2 w-2 rounded-full bg-danger shrink-0"
                      />
                    )}
                    {isCollapsed && wsStatus.runningCount > 0 && (
                      <Loader2 className="w-3 h-3 shrink-0 animate-spin text-accent" />
                    )}
                  </button>

                  <div className="flex items-center gap-0.5">
                    <Tooltip content={t("sidebar.workspaceMore")} disabled={menuWorkspaceKey === group.wsKey}>
                      <button
                        type="button"
                        data-ws-action="true"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (menuWorkspaceKey !== group.wsKey) {
                            setMenuWorkspaceStyle(
                              computeAnchoredMenuStyle(e.currentTarget.getBoundingClientRect(), {
                                menuWidth: 176,
                                estimatedHeight: 168,
                                align: "right",
                              })
                            );
                          }
                          setMenuWorkspaceKey((open) =>
                            open === group.wsKey ? null : group.wsKey
                          );
                        }}
                        className={`${
                          menuWorkspaceKey === group.wsKey
                            ? "opacity-100"
                            : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100"
                        } flex h-5 w-5 items-center justify-center rounded-md hover:bg-hover-solid text-tx-tertiary hover:text-tx-primary transition-opacity cursor-pointer`}
                        aria-label={t("sidebar.workspaceMore")}
                        aria-haspopup="menu"
                        aria-expanded={menuWorkspaceKey === group.wsKey}
                      >
                        <MoreHorizontal className="w-3.5 h-3.5" strokeWidth={1.5} />
                      </button>
                    </Tooltip>
                    {group.wsKey !== "__default__" && (
                      <Tooltip content={t("sidebar.newInWorkspace")}>
                        <button
                          type="button"
                          data-ws-action="true"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleNewSession(group.wsPath);
                          }}
                          className="flex h-5 w-5 items-center justify-center rounded-md opacity-0 text-tx-tertiary transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 hover:bg-hover-solid hover:text-tx-primary cursor-pointer"
                          aria-label={t("sidebar.newInWorkspace")}
                        >
                          <Plus className="w-3.5 h-3.5" strokeWidth={1.5} />
                        </button>
                      </Tooltip>
                    )}
                  </div>

                  {menuWorkspaceKey === group.wsKey && menuWorkspaceStyle && typeof document !== "undefined" && createPortal(
                      <div
                        data-sidebar-menu="true"
                        role="menu"
                        style={{
                          top: menuWorkspaceStyle.top,
                          bottom: menuWorkspaceStyle.bottom,
                          left: menuWorkspaceStyle.left,
                          maxHeight: menuWorkspaceStyle.maxHeight,
                        }}
                        className="pragent-animate-popover fixed z-50 w-44 overflow-y-auto rounded-2xl border-[0.5px] border-bd-strong bg-elevated dsw-shadow-popover p-1.5 text-[13px]"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => handleRenameWorkspace(group)}
                          className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                          <span>{t("sidebar.renameWorkspace")}</span>
                        </button>
                        {group.wsKey !== "__default__" && (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => handleRevealWorkspace(group.wsPath)}
                            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer"
                          >
                            <FolderOpen className="w-3.5 h-3.5" />
                            <span>{t(fileManagerLabelKey())}</span>
                          </button>
                        )}
                        <div className="my-1 h-[0.5px] bg-bd-subtle" />
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => handleRemoveWorkspace(group)}
                          className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-danger transition-colors hover:bg-danger-bg cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>{t("sidebar.deleteWorkspace")}</span>
                        </button>
                      </div>,
                    document.body
                  )}
                </div>

                {/* Nested Sessions under Workspace */}
                {group.sessions.length > 0 && (
                  <div
                    className="pragent-sidebar-collapse"
                    data-open={!isCollapsed ? "true" : "false"}
                    aria-hidden={isCollapsed}
                  >
                    <div className="pragent-sidebar-collapse-inner">
                      <div className="pragent-sidebar-branch ml-[14px] border-l border-bd-divider pl-1.5 mt-0.5 mb-1.5 space-y-[2px]">
                        {sessionSlice.visible.map((s) => {
                          const isActiveSess = Boolean(
                            currentSessionId &&
                              (s.sessionId === currentSessionId ||
                                (currentSessionPath && normWs(s.sessionPath) === normWs(currentSessionPath)))
                          );
                          const unread = unreadCounts[s.sessionId] ?? 0;
                          const effectiveName = s.name || (isActiveSess ? currentSessionName : "") || "";
                          const rowLabel =
                            effectiveName || (isActiveSess ? activeFallbackTitle : "") || s.previewText;
                          return (
                            <SessionRow
                              key={s.sessionPath}
                              sessionId={s.sessionId}
                              sessionPath={s.sessionPath}
                              cwd={s.cwd}
                              isolated={Boolean(s.projectCwd)}
                              name={effectiveName}
                              label={rowLabel}
                              isActive={isActiveSess}
                              isPinned={pinnedSet.has(s.sessionId)}
                              unread={unread}
                              relTime={formatRelativeTime(s.updatedAt, t)}
                              menuOpen={menuSessionPath === s.sessionPath}
                              onOpen={handleOpenSession}
                              onToggleMenu={handleToggleSessionMenu}
                              onTogglePin={handleTogglePin}
                              onRename={handleRenameFromMenu}
                              onOpenInIde={handleOpenInIde}
                              onArchive={handleArchiveSession}
                            />
                          );
                        })}
                        {!hasSearch && shouldShowSidebarSessionFold(sessionSlice, sessionsExpanded) && (
                          <button
                            type="button"
                            aria-expanded={sessionsExpanded}
                            onClick={() =>
                              setExpandedSessionLists((prev) => ({
                                ...prev,
                                [group.wsKey]: !prev[group.wsKey],
                              }))
                            }
                            className="flex w-full items-center gap-1.5 rounded-[var(--ui-radius-pill)] px-3 py-1.5 text-left text-[12.5px] text-tx-tertiary transition-colors hover:bg-hover hover:text-tx-secondary cursor-pointer"
                          >
                            <ChevronDown
                              aria-hidden="true"
                              className={`w-3.5 h-3.5 shrink-0 transition-transform duration-150 ${
                                sessionsExpanded ? "rotate-180" : ""
                              }`}
                              strokeWidth={1.5}
                            />
                            <span>
                              {sessionsExpanded
                                ? t("sidebar.hideOlderSessions")
                                : t("sidebar.showOlderSessions", {
                                    count: sessionSlice.hidden.length,
                                  })}
                            </span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}
                {dropEdge === "after" && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute -bottom-1.5 left-2 right-2 h-[2px] rounded-full bg-accent"
                  />
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Bottom User Row & Quick Tools */}
      <div className="border-t-[0.5px] border-bd-divider/70 bg-gradient-to-t from-sidebar via-sidebar/95 to-transparent pt-2.5 px-0.5 flex items-center justify-between gap-1 shrink-0">
        <Tooltip content={t("sidebar.appSettings")}>
          <button
            type="button"
            onClick={() => openSettings("general")}
            className="flex flex-1 items-center gap-2 rounded-[var(--ui-radius-pill)] px-1.5 py-1.5 text-[13.5px] font-medium text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors min-w-0 cursor-pointer"
            aria-label={`${t("sidebar.appSettings")}: ${activeProviderLabel}`}
          >
            <BrandLogo variant="badge" size={23} className="rounded-[6px]" />
            <span className="truncate">{activeProviderLabel}</span>
            <ChevronDown className="w-3.5 h-3.5 shrink-0 text-tx-tertiary" strokeWidth={1.5} />
          </button>
        </Tooltip>

        {(updateStatus === "available" ||
          updateStatus === "downloading" ||
          updateStatus === "ready" ||
          updateStatus === "installing" ||
          (updateStatus === "error" && Boolean(updateError))) && (
          <Tooltip
            content={
              updateStatus === "ready"
                ? t("updater.sidebarInstalledTip", {
                    version: downloadedVersion ?? availableUpdate?.version ?? "",
                  })
                : updateStatus === "installing"
                  ? t("settings.updates.installing")
                  : updateStatus === "error"
                    ? t("updater.sidebarFailedTip")
                    : t("updater.sidebarTip", { version: availableUpdate?.version ?? "" })
            }
          >
            <button
              type="button"
              onClick={openUpdateModal}
              className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-[12px] font-medium transition-colors cursor-pointer ${
                updateStatus === "ready" || updateStatus === "installing"
                  ? "bg-success-bg text-success hover:opacity-90"
                  : updateStatus === "error"
                    ? "bg-danger-bg text-danger hover:opacity-90"
                    : "border border-accent/30 bg-accent-subtle text-accent hover:bg-accent/20"
              }`}
            >
              {updateStatus === "ready" || updateStatus === "installing" ? (
                <RefreshCw
                  className={`h-3 w-3 shrink-0 ${
                    updateStatus === "installing" ? "animate-spin" : ""
                  }`}
                />
              ) : updateStatus === "error" ? (
                <AlertCircle className="h-3 w-3 shrink-0" />
              ) : (
                <Download
                  className={`h-3 w-3 shrink-0 ${updateStatus === "downloading" ? "animate-pulse" : ""}`}
                />
              )}
              <span className="tabular-nums">
                {updateStatus === "downloading"
                  ? t("updater.sidebarDownloading", { pct: updateProgressPct })
                  : updateStatus === "ready"
                    ? t("updater.sidebarReady")
                    : updateStatus === "installing"
                      ? t("titlebar.updateInstalling")
                      : updateStatus === "error"
                        ? t("titlebar.updateFailed")
                        : t("updater.sidebarNewVersion")}
              </span>
            </button>
          </Tooltip>
        )}

        <div className="flex items-center gap-0.5 shrink-0">
          <Tooltip content={`${t("settings.theme")}: ${themeLabel}`}>
            <button
              type="button"
              onClick={cycleTheme}
              className="flex h-8 w-8 items-center justify-center rounded-[var(--ui-radius-pill)] text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
              aria-label={`${t("settings.theme")}: ${themeLabel}`}
            >
              <ThemeIcon className="w-4 h-4" strokeWidth={1.5} />
            </button>
          </Tooltip>
        </div>
      </div>
    </aside>
  );
};
