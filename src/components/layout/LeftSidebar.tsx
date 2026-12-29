import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as m from "motion/react-m";
import { AnimatePresence, useIsPresent } from "motion/react";
import { projectRunState } from "@/stores/sessionRunState";
import { computeAnchoredMenuStyle, handleMenuKeyDown, openMenuOnArrow, type AnchoredMenuStyle } from "@/lib/floatingMenu";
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
  BarChart3,
  Trash2,
  AlertCircle,
  Import as ImportIcon,
  FileUp,
  Terminal,
} from "lucide-react";
import { SIDEBAR_WIDTH_DEFAULT, SIDEBAR_WIDTH_MAX, SIDEBAR_WIDTH_MIN, useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useTerminalStore } from "@/stores/useTerminalStore";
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
import {
  matchesSidebarWorkspaceQuery,
  shouldShowSidebarSessionFold,
  splitSidebarSessions,
} from "@/lib/sidebarSessions";
import { useI18n, fileManagerLabelKey, type I18nKey } from "@/lib/i18n";
import { FileManagerIcon, IdeIcon } from "@/components/ui/AppIcons";
import { appAlert, appConfirm, appPrompt } from "@/components/ui/AppDialog";
import { openFolderWithFeedback } from "@/lib/actionFeedback";
import { appToast } from "@/lib/toast";
import { BrandLogo } from "@/components/ui/BrandLogo";
import { Collapse } from "@/components/ui/Collapse";
import { Tooltip } from "@/components/ui/Tooltip";
import { useDelayedPresence } from "@/hooks/useDelayedPresence";
import { useOutsideDismiss } from "@/hooks/useOutsideDismiss";
import { Select } from "@/components/ui/Select";
import { UserFileReferenceText } from "@/components/ui/UserFileReference";
import { stripUserFileReferences } from "@/lib/userMessageLayout";
import type { InstalledIde, SessionSearchFilters, SessionSearchHit, SessionSearchResult, SessionSummary } from "@/types/ipc";
import { useMotionEnabled } from "@/lib/useMotionEnabled";
import { exitTransition, springs } from "@/lib/motionTokens";
import { useSidebarWidth } from "./useSidebarWidth";
import "./layoutMotion.css";
import { ThemePicker } from "./ThemePicker";

interface LeftSidebarProps {
  forceExpanded?: boolean;
  onCloseDrawer?: () => void;
  onOpenRemoteWorkspace: (mode: "ssh" | "wsl") => void;
}

interface RowMenu {
  kind: "session" | "workspace";
  key: string;
  trigger: HTMLButtonElement;
  style: AnchoredMenuStyle;
}

const rowMenuMaxWidth = 188;
const rowMenuClass = "pragent-nav-menu pragent-animate-popover fixed z-50 overflow-y-auto text-tx-secondary dsw-shadow-popover";

function rowMenuStyle(menu: RowMenu): React.CSSProperties {
  return {
    ...menu.style,
    left: "auto",
    right: Math.max(8, window.innerWidth - menu.trigger.getBoundingClientRect().right),
    maxWidth: `min(${rowMenuMaxWidth}px, calc(100vw - 16px))`,
  };
}

function WorkspaceStatusBadges({ sessions }: { sessions: SessionSummary[] }) {
  const { t } = useI18n();
  const unreadCounts = useSessionStore((s) => s.unreadCounts);
  const runStates = useSessionStore((s) => s.runStates);
  const activeRuns = useSessionStore((s) => s.activeRunSessionIds);
  const wsStatus = useMemo(
    () => summarizeWorkspaceStatus(sessions, unreadCounts, runStates, activeRuns),
    [sessions, unreadCounts, runStates, activeRuns]
  );
  const wsNeedsActionCount = wsStatus.questionCount + wsStatus.attentionCount;
  return (
    <>
      {wsNeedsActionCount > 0 && (
        <span
          data-ws-badge="question"
          title={t("sidebar.workspaceAttentionTitle", { count: wsNeedsActionCount })}
          className="inline-flex items-center gap-1 rounded-[4px] bg-warning/15 px-1.5 py-[1px] text-[11px] leading-[15px] font-medium text-warning tabular-nums shrink-0"
        >
          <span className="h-1.5 w-1.5 rounded-full bg-warning" />
          {wsNeedsActionCount}
        </span>
      )}
      {wsStatus.completedUnreadCount > 0 && (
        <span
          data-ws-badge="completed"
          title={t("sidebar.workspaceUnreadTitle", { count: wsStatus.completedUnreadCount })}
          className="inline-flex items-center gap-1 rounded-[4px] bg-success/15 px-1.5 py-[1px] text-[11px] leading-[15px] font-medium text-success tabular-nums shrink-0"
        >
          <span className="h-1.5 w-1.5 rounded-full bg-success" />
          {wsStatus.completedUnreadCount}
        </span>
      )}
      {wsStatus.errorCount > 0 && (
        <span
          data-ws-badge="error"
          role="img"
          aria-label={t("sidebar.sessionErrorHint")}
          title={t("sidebar.sessionErrorHint")}
          className="h-2 w-2 rounded-full bg-danger shrink-0"
        />
      )}
      {wsStatus.runningCount > 0 && (
        <Loader2 className="w-3 h-3 shrink-0 animate-spin text-accent" />
      )}
    </>
  );
}

const SidebarSessionStatus: React.FC<{ badge: SidebarSessionBadgeKind | null; paused?: boolean }> = React.memo(({ badge, paused = false }) => {
  const { t } = useI18n();
  if (badge === "question") {
    const label = t("session.status.awaitingAnswer");
    return (
      <span role="img" aria-label={label} title={label} className="relative flex h-2 w-2 shrink-0">
        {!paused && (
          <span
            aria-hidden="true"
            className="absolute inline-flex h-full w-full animate-ping rounded-full bg-warning opacity-75"
          />
        )}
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
    const label = t("sidebar.sessionErrorHint");
    return <span role="img" aria-label={label} title={label} className="h-2 w-2 rounded-full bg-danger shrink-0" />;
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

const RUNNING_BAR_INDICES = [0, 1, 2, 3, 4] as const;

const SessionRowRightBadge: React.FC<{
  badge: SidebarSessionBadgeKind | null;
  unread: number;
  relTime: string;
  menuOpen: boolean;
}> = memo(({ badge, unread, relTime, menuOpen }) => {
  const { t } = useI18n();

  if (badge === "running") {
    const label = t("session.status.running");
    return (
      <span
        data-session-badge="running"
        role="img"
        aria-label={label}
        title={label}
        className={`pragent-running-orb mr-2 ${
          menuOpen ? "hidden" : "inline-flex items-center justify-center"
        }`}
      >
        {RUNNING_BAR_INDICES.map((idx) => (
          <span key={idx} aria-hidden="true" className="pragent-running-bar" />
        ))}
      </span>
    );
  }
  if (badge === "question") {
    return (
      <span
        data-session-badge="question"
        className="shrink-0 rounded-[4px] bg-warning/15 px-1.5 py-[1px] text-[11px] leading-[15px] font-medium text-warning"
      >
        {t("sidebar.sessionQuestionHint")}
      </span>
    );
  }
  if (badge === "attention") {
    return (
      <span
        data-session-badge="attention"
        className="shrink-0 rounded-[4px] bg-warning/15 px-1.5 py-[1px] text-[11px] leading-[15px] font-medium text-warning"
      >
        {t("sidebar.sessionAttentionHint")}
      </span>
    );
  }
  if (badge === "error" && unread > 0) {
    return (
      <span
        data-session-badge="error"
        className="shrink-0 rounded-[4px] bg-danger-bg px-1.5 py-[1px] text-[11px] leading-[15px] font-medium text-danger"
      >
        {t("sidebar.sessionErrorHint")}
      </span>
    );
  }
  if (badge === "error") {
    return (
      <span
        data-session-badge="error"
        className="shrink-0 rounded-[4px] bg-danger-bg px-1.5 py-[1px] text-[11.5px] leading-[15px] font-medium text-danger"
      >
        {t("sidebar.sessionErrorHint")}
      </span>
    );
  }
  if (badge === "completed") {
    return (
      <span
        data-session-badge="completed"
        className="shrink-0 rounded-[4px] bg-success/15 px-1.5 py-[1px] text-[11px] leading-[15px] font-medium text-success tabular-nums"
      >
        {t("sidebar.sessionCompletedHint")}
        {unread > 1 ? ` · ${unread}` : ""}
      </span>
    );
  }
  if (unread > 0) {
    return (
      <span className="shrink-0 rounded-[4px] bg-selector px-1.5 py-[1px] text-[11.5px] leading-[15px] font-medium text-tx-secondary tabular-nums">
        {unread}
      </span>
    );
  }
  if (relTime) {
    return (
      <span className="pr-1 text-[12px] font-normal text-tx-secondary tabular-nums">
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
  menu: RowMenu | null;
  onOpen: (sessionPath: string) => void;
  onToggleMenu: (kind: RowMenu["kind"], key: string, trigger: HTMLButtonElement) => void;
  onCloseMenu: () => void;
  onTogglePin: (sessionId: string, nextPinned: boolean) => void;
  onRename: (sessionId: string, sessionPath: string, name: string) => void;
  onExport: (sessionId: string) => void;
  onArchive: (sessionId: string, trigger: HTMLButtonElement) => void;
}

// 仅向打开菜单的行传递定位信息，避免其他会话随之重绘。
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
    menu,
    onOpen,
    onToggleMenu,
    onCloseMenu,
    onTogglePin,
    onRename,
    onExport,
    onArchive,
  }) => {
    const { t } = useI18n();
    const isPresent = useIsPresent();
    const motionEnabled = useMotionEnabled();
    const menuOpen = Boolean(menu);

    const isRunningBadge = useSessionStore((s) => Boolean(s.activeRunSessionIds[sessionId]));
    const run = useSessionStore((s) => s.runStates[sessionId]);
    const badge = resolveSidebarSessionBadge({
      awaitingAnswer: Boolean(run?.pendingUserQuestion),
      needsAttention: Boolean(run?.pendingToolApproval || run?.pendingPlanReview),
      isRunning: isRunningBadge,
      hasError: Boolean(run?.lastError || run?.lastRunStatus === "error"),
      unreadCount: unread,
      lastRunStatus: run?.lastRunStatus ?? null,
    });
    const tooltipLabel = stripUserFileReferences(label, "path");

    return (
      <div
        data-session-row={sessionPath}
        data-active={isActive ? "true" : undefined}
        data-running={isRunningBadge ? "true" : undefined}
        data-exiting={!isPresent || undefined}
        inert={!isPresent}
        aria-hidden={!isPresent || undefined}
        className={`pragent-session-row group relative flex h-[34px] items-center rounded-[var(--ui-radius)] border border-transparent pl-[14px] pr-[4px] text-[13.5px] transition-[background-color,border-color,color,box-shadow] ${
          !isPresent ? "pointer-events-none" : ""
        } ${
          isActive
            ? "text-tx-primary font-medium"
            : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
        }`}
      >
        {isActive && (
          <m.span
            aria-hidden="true"
            layoutId={motionEnabled ? "pragent-sidebar-active-indicator" : undefined}
            transition={springs.precise}
            className="pragent-sidebar-indicator pointer-events-none absolute left-[4px] top-1/2 -translate-y-1/2"
          />
        )}
        <Tooltip content={relTime ? `${tooltipLabel} · ${relTime}` : tooltipLabel} disabled={menuOpen}>
          <button
            type="button"
            aria-current={isActive ? "page" : undefined}
            onClick={() => onOpen(sessionPath)}
            className="flex h-full min-w-0 flex-1 items-center gap-[5px] text-left cursor-pointer"
          >
            {isPinned && <Pin className="w-3.5 h-3.5 shrink-0 text-accent" strokeWidth={1.5} />}
            {isolated && <GitBranch className="size-3.5 shrink-0 text-accent" role="img" aria-label={t("worktree.label")}><title>{cwd}</title></GitBranch>}
            <SidebarSessionStatus badge={badge} />
            <span className={`truncate min-w-0 flex-1 ${unread > 0 && !isActive ? "font-medium text-tx-primary" : ""}`}>
              <UserFileReferenceText text={label} onOpenFile={isActive ? undefined : null} showPathTooltip={false} />
            </span>
            <span className="pragent-session-meta flex min-w-[48px] shrink-0 justify-end">
              <SessionRowRightBadge badge={badge} unread={unread} relTime={relTime} menuOpen={menuOpen} />
            </span>
          </button>
        </Tooltip>
        <Tooltip content={t("sidebar.archiveSession")}>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onArchive(sessionId, e.currentTarget);
            }}
            className="pragent-sidebar-action absolute right-[28px]"
            aria-label={t("sidebar.archiveSession")}
          >
            <Archive className="w-3.5 h-3.5" strokeWidth={1.5} />
          </button>
        </Tooltip>
        <Tooltip content={t("sidebar.moreActions")} disabled={menuOpen}>
          <button
            type="button"
            onKeyDown={openMenuOnArrow}
            onClick={(e) => onToggleMenu("session", sessionPath, e.currentTarget)}
            className="pragent-sidebar-action absolute right-[4px]"
            aria-label={t("sidebar.moreActions")}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
          >
            <MoreHorizontal className="w-3.5 h-3.5" strokeWidth={1.5} />
          </button>
        </Tooltip>

        {menu && isPresent && createPortal(
          <div
            data-sidebar-menu="true"
            role="menu"
            aria-label={t("sidebar.moreActions")}
            style={rowMenuStyle(menu)}
            className={rowMenuClass}
            onKeyDown={(e) => handleMenuKeyDown(e, menu.trigger, onCloseMenu)}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              role="menuitem"
              autoFocus
              onClick={() => {
                menu.trigger.focus({ preventScroll: true });
                onTogglePin(sessionId, !isPinned);
              }}
            >
              {isPinned ? <PinOff className="w-3.5 h-3.5" /> : <Pin className="w-3.5 h-3.5" />}
              <span>{isPinned ? t("sidebar.unpinSession") : t("sidebar.pinSession")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                menu.trigger.focus({ preventScroll: true });
                onRename(sessionId, sessionPath, name);
              }}
            >
              <Pencil className="w-3.5 h-3.5" />
              <span>{t("sidebar.renameSession")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              data-testid="sidebar-export-pragent"
              onClick={() => {
                menu.trigger.focus({ preventScroll: true });
                onExport(sessionId);
              }}
            >
              <FileUp className="w-3.5 h-3.5" />
              <span>{t("sidebar.exportSessionFile")}</span>
            </button>
          </div>,
          document.body
        )}
      </div>
    );
  }
);
SessionRow.displayName = "SessionRow";

const SESSION_ROW_LAYOUT_LIMIT = 10;
const WORKSPACE_LAYOUT_LIMIT = 20;

/**
 * 会话行的 Motion 布局槽：进入/退场由 AnimatePresence(mode="popLayout") 驱动，
 * 退场时 PopChild 将其脱离文档流，其余行立刻由 layout="position" 补位。
 */
const SessionRowSlot = React.forwardRef<
  HTMLDivElement,
  { animateRows: boolean; children: React.ReactNode }
>(function SessionRowSlot({ animateRows, children }, ref) {
  const isPresent = useIsPresent();
  const slotRef = useRef<HTMLDivElement>(null);
  const setSlotRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      slotRef.current = node;
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [ref]
  );
  // 布局补位进行时只临时允许父级展示位移中的行，结束后恢复折叠所需的裁切。
  const markLayoutMotion = (active: boolean) => {
    if (active) slotRef.current?.setAttribute("data-motion-active", "true");
    else slotRef.current?.removeAttribute("data-motion-active");
  };
  // 只在挂载时就已启用动效的新行上做入场；功能包加载前已存在的行不重放。
  const allowEnter = useRef(animateRows).current;
  return (
    <m.div
      ref={setSlotRef}
      className="pragent-session-slot"
      layout={animateRows && isPresent ? "position" : false}
      initial={allowEnter && animateRows ? { opacity: 0, y: -6 } : false}
      animate={animateRows ? { opacity: 1, y: 0 } : undefined}
      exit={
        animateRows
          ? { opacity: 0, y: -4, transition: exitTransition }
          : undefined
      }
      transition={springs.natural}
      onLayoutAnimationStart={() => markLayoutMotion(true)}
      onLayoutAnimationComplete={() => markLayoutMotion(false)}
    >
      {children}
    </m.div>
  );
});
SessionRowSlot.displayName = "SessionRowSlot";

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
  const toolsRef = useRef<HTMLDivElement>(null);
  const toolsButtonRef = useRef<HTMLButtonElement>(null);
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsPresence = useDelayedPresence(toolsOpen);
  useOutsideDismiss(toolsRef, toolsOpen, () => setToolsOpen(false));
  useEffect(() => {
    if (!toolsOpen) return;
    toolsRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [toolsOpen]);
  const setSessionImportOpen = useAppStore((s) => s.setSessionImportOpen);
  const lastProvider = useAppStore((s) => s.lastProvider);
  const recentCwds = useAppStore((s) => s.recentCwds);
  const sessionSearchTrigger = useAppStore((s) => s.sessionSearchTrigger);
  const { t } = useI18n();

  const collapsed = forceExpanded ? false : sidebarCollapsed;
  const motionEnabled = useMotionEnabled();
  const supportsWsl = /Windows/i.test(navigator.userAgent);
  const [addWorkspaceMenuOpen, setAddWorkspaceMenuOpen] = useState(false);
  const addWsPresence = useDelayedPresence(addWorkspaceMenuOpen);
  const addWorkspaceMenuRef = useRef<HTMLDivElement>(null);
  const addWorkspaceButtonRef = useRef<HTMLButtonElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const { ref: asideRef, animating: animatingCollapse } = useSidebarWidth<HTMLElement>(collapsed, surfaceRef);
  const settledCollapsed = collapsed && !animatingCollapse;
  useLayoutEffect(() => {
    if (collapsed) setAddWorkspaceMenuOpen(false);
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
  const unarchiveSession = useAppStore((s) => s.unarchiveSession);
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
  const [rowMenu, setRowMenu] = useState<RowMenu | null>(null);
  const workspaceMenu = rowMenu?.kind === "workspace" ? rowMenu : null;
  const menuWorkspaceKey = workspaceMenu?.key ?? null;
  const closeRowMenu = useCallback(() => setRowMenu(null), []);
  const appMenuButtonRef = useRef<HTMLButtonElement>(null);
  const appSubmenuRef = useRef<HTMLDivElement>(null);
  const submenuCloseTimerRef = useRef<number | null>(null);
  const focusSubmenu = useRef(false);
  const [appSubmenuOpen, setAppSubmenuOpen] = useState(false);
  const [installedIdes, setInstalledIdes] = useState<InstalledIde[] | null>(null);
  const [idesLoading, setIdesLoading] = useState(false);
  const [idesError, setIdesError] = useState(false);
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
  const sidebarScrollRef = useRef<HTMLDivElement>(null);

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
    if (!rowMenu) return;
    const onOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && !rowMenu.trigger.contains(target) && !target.closest("[data-sidebar-menu]")) {
        closeRowMenu();
      }
    };
    document.addEventListener("pointerdown", onOutside);
    document.addEventListener("focusin", onOutside);
    window.addEventListener("resize", closeRowMenu);
    return () => {
      document.removeEventListener("pointerdown", onOutside);
      document.removeEventListener("focusin", onOutside);
      window.removeEventListener("resize", closeRowMenu);
    };
  }, [rowMenu, closeRowMenu]);

  useEffect(() => {
    if (!workspaceMenu) {
      if (submenuCloseTimerRef.current !== null) {
        window.clearTimeout(submenuCloseTimerRef.current);
        submenuCloseTimerRef.current = null;
      }
      setAppSubmenuOpen(false);
      focusSubmenu.current = false;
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
  }, [workspaceMenu]);

  useEffect(() => () => {
    if (submenuCloseTimerRef.current !== null) {
      window.clearTimeout(submenuCloseTimerRef.current);
    }
  }, []);

  // 按主菜单的布局边界定位，避免快速按键时把入场动画的缩放、位移算进间距。
  useLayoutEffect(() => {
    const panel = appSubmenuRef.current;
    if (!panel) return;
    const trigger = appMenuButtonRef.current;
    if (!trigger) return;
    const parent = trigger.parentElement!;
    const anchor = new DOMRect(parent.offsetLeft, parent.offsetTop, parent.offsetWidth, parent.offsetHeight);
    const width = panel.offsetWidth;
    const right = anchor.right + 4;
    const left = anchor.left - width - 4;
    if (right + width > window.innerWidth - 8 && left < 8) {
      const pos = computeAnchoredMenuStyle(anchor, {
        menuWidth: width, estimatedHeight: panel.scrollHeight, minHeight: 0,
      });
      panel.style.left = `${pos.left}px`;
      panel.style.maxHeight = `${pos.maxHeight}px`;
      panel.style.top = pos.top == null ? "auto" : `${pos.top}px`;
      panel.style.bottom = pos.bottom == null ? "auto" : `${pos.bottom}px`;
    } else {
      panel.style.left = `${right + width <= window.innerWidth - 8 ? right : left}px`;
      const itemTop = anchor.top + trigger.offsetTop - parent.scrollTop - parseFloat(getComputedStyle(parent).paddingTop);
      panel.style.top = `${Math.max(8, Math.min(itemTop, window.innerHeight - panel.offsetHeight - 8))}px`;
    }
    if (focusSubmenu.current && document.activeElement === trigger) panel.querySelector("button")?.focus();
  }, [appSubmenuOpen, idesLoading, installedIdes]);

  const onResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    dragCleanupRef.current?.();
    draggingRef.current = true;
    const handle = e.currentTarget;
    const pointerId = e.pointerId;
    handle.setAttribute("data-resizing", "true");
    handle.setPointerCapture?.(pointerId);
    const startX = e.clientX;
    const startWidth = sidebarWidth;
    let latestWidth = startWidth;
    let rafId: number | null = null;
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const applyDomWidth = (width: number) => {
      const clamped = Math.max(SIDEBAR_WIDTH_MIN, Math.min(SIDEBAR_WIDTH_MAX, Math.round(width)));
      latestWidth = clamped;
      document.documentElement.style.setProperty("--ui-sidebar-w", `${clamped}px`);
      handle.setAttribute("aria-valuenow", String(clamped));
    };

    const onMove = (pe: PointerEvent) => {
      if (!draggingRef.current) return;
      const target = startWidth + (pe.clientX - startX);
      latestWidth = Math.max(SIDEBAR_WIDTH_MIN, Math.min(SIDEBAR_WIDTH_MAX, Math.round(target)));
      if (rafId === null) {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          applyDomWidth(latestWidth);
        });
      }
    };

    const cleanup = () => {
      draggingRef.current = false;
      handle.removeAttribute("data-resizing");
      if (handle.hasPointerCapture?.(pointerId)) {
        handle.releasePointerCapture?.(pointerId);
      }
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
      handle.setAttribute("aria-valuenow", String(startWidth));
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
      const workspaceAlias = workspaceAliases[normWs(ws)] ?? "";
      if (
        !q ||
        (s.name || "").toLowerCase().includes(q) ||
        s.previewText.toLowerCase().includes(q) ||
        matchesSidebarWorkspaceQuery(q, displayWsLabel, workspaceAlias)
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
        (group) =>
          group.sessions.length > 0 ||
          matchesSidebarWorkspaceQuery(q, group.wsPath, workspaceAliases[group.wsKey] ?? "")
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

  // 工作区过多时保留落点指示线，避免滚动区之外的元素也逐个测量。
  const previewGroups = !searchQuery.trim() && workspaceGroups.length <= WORKSPACE_LAYOUT_LIMIT;
  const animateGroups = motionEnabled && !collapsed && previewGroups;
  // 拖动中按预览顺序渲染，Motion 布局动画负责顺滑补位；落点仍由起拖几何决定。
  const displayedWorkspaceGroups = useMemo(() => {
    if (!animateGroups || !dragWsKey || !dropTarget) return workspaceGroups;
    const keys = workspaceGroups.map((group) => group.wsKey);
    if (!keys.includes(dragWsKey) || !keys.includes(dropTarget.wsKey)) return workspaceGroups;
    const previewKeys = reorderWorkspaceOrder(keys, [], dragWsKey, dropTarget.wsKey, dropTarget.edge);
    const byKey = new Map(workspaceGroups.map((group) => [group.wsKey, group]));
    return previewKeys.flatMap((key) => {
      const group = byKey.get(key);
      return group ? [group] : [];
    });
  }, [animateGroups, dragWsKey, dropTarget, workspaceGroups]);

  // Seed newly discovered workspaces into persisted `workspaceOrder` so their positions
  // stay fixed even as new workspaces are opened later; new ones go to the top.
  useEffect(() => {
    if (searchQuery.trim() || workspaceGroups.length === 0) return;
    const normalizedExisting = normalizeWorkspaceOrderList(workspaceOrder);
    const existingSet = new Set(normalizedExisting);
    const missing = workspaceGroups
      .map((g) => g.wsKey)
      .filter((k) => !existingSet.has(k));
    if (missing.length > 0) {
      setWorkspaceOrder([...missing, ...normalizedExisting]);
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
      let baseRects: Array<{ wsKey: string; top: number; bottom: number }> = [];
      let baseScrollTop = 0;
      let prevUserSelect = "";
      let prevCursor = "";

      const updateTarget = (clientY: number) => {
        if (baseRects.length === 0) {
          latestTarget = null;
          setDropTarget((prev) => (prev === null ? prev : null));
          return;
        }
        // 预览补位只改变视觉顺序，碰撞检测固定使用起拖时的布局几何与滚动偏移，
        // 避免被 Motion 的位移反馈干扰。
        const scrollDelta = (sidebarScrollRef.current?.scrollTop ?? 0) - baseScrollTop;
        const next = resolveWorkspaceDropTarget(clientY + scrollDelta, baseRects, sourceWsKey);
        latestTarget = next;
        setDropTarget((prev) =>
          prev?.wsKey === next?.wsKey && prev?.edge === next?.edge ? prev : next
        );
      };

      const onMove = (ev: PointerEvent) => {
        if (!active) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
          active = true;
          baseScrollTop = sidebarScrollRef.current?.scrollTop ?? 0;
          baseRects = visibleKeys.flatMap((key) => {
            const el = wsGroupRefs.current.get(key);
            if (!el) return [];
            const rect = el.getBoundingClientRect();
            return rect.height > 0 ? [{ wsKey: key, top: rect.top, bottom: rect.bottom }] : [];
          });
          suppressWsClickRef.current = true;
          prevUserSelect = document.body.style.userSelect;
          prevCursor = document.body.style.cursor;
          document.body.style.userSelect = "none";
          document.body.style.cursor = "grabbing";
          window.getSelection()?.removeAllRanges();
          setRowMenu(null);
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
      useAppStore.setState({ activeMainView: "chat", sessionSearchTarget: {
        sessionId: loaded.sessionId, entryId: hit.entryId, query: searchQuery.trim(),
      } });
      onCloseDrawer?.();
    } catch (error) {
      void appAlert({ title: t("sidebar.searchMessageOpenFailed"), message: String(error).replace(/^Error: /, "") });
    }
  };

  const handleRenameWorkspace = async (group: { wsKey: string; label: string }) => {
    rowMenu?.trigger.focus({ preventScroll: true });
    setRowMenu(null);
    const next = await appPrompt({
      title: t("sidebar.renameWorkspacePrompt"),
      defaultValue: workspaceAliases[group.wsKey] || group.label,
    });
    if (next === null) return;
    renameWorkspace(group.wsKey, next.trim());
  };

  const handleRevealWorkspace = async (wsPath: string) => {
    rowMenu?.trigger.focus({ preventScroll: true });
    setRowMenu(null);
    if (!wsPath || wsPath === "__default__") return;
    await openFolderWithFeedback(wsPath);
  };

  const handleRemoveWorkspace = async (group: { wsKey: string; wsPath: string; label: string }) => {
    rowMenu?.trigger.focus({ preventScroll: true });
    setRowMenu(null);
    const { projectTabs, projectStarting, closeTab } = useTerminalStore.getState();
    if (projectStarting(group.wsKey)) {
      appToast.info(t("term.starting"));
      return;
    }
    const terminalTabs = projectTabs(group.wsKey);
    const warning = terminalTabs.length ? `\n${t("term.closeProject", { count: terminalTabs.length })}` : "";
    const ok = await appConfirm({
      title: t("sidebar.deleteWorkspace"),
      message: t("sidebar.deleteWorkspaceConfirm", { name: group.label }) + warning,
      destructive: true,
    });
    if (!ok) return;
    // 侧栏只加载最近 200 条；工作树会话按所属项目归档，不能只查目录。
    let allSessions: SessionSummary[];
    try {
      allSessions = await api.sessionList(undefined, Number.MAX_SAFE_INTEGER);
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
      return;
    }
    const state = useSessionStore.getState();
    const ids = new Set(allSessions
      .filter((s) => normWs(s.projectCwd ?? s.cwd) === group.wsKey)
      .map((s) => s.sessionId));
    const activeCwd = useWorkspaceStore.getState().projectCwd;
    const removingCurrent = activeCwd && normWs(activeCwd) === group.wsKey;
    const currentProject = state.current?.worktree?.projectCwd ?? state.current?.cwd;
    if (state.current && currentProject && normWs(currentProject) === group.wsKey) {
      ids.add(state.current.sessionId);
    }
    if ([...ids].some((id) => state.runStates[id]?.isRunning || state.activeRunSessionIds[id])) {
      await appAlert({ title: t("sidebar.deleteWorkspace"), message: t("sidebar.archiveRunning") });
      return;
    }
    try {
      await Promise.all(terminalTabs.map((tab) => closeTab(tab.id)));
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
      return;
    }
    // 等待确认或 IPC 时新开的终端不在本次授权范围内。
    if (projectStarting(group.wsKey) || projectTabs(group.wsKey).length) {
      appToast.info(t("term.changed"));
      return;
    }
    removeWorkspace(group.wsKey, ids);
    if (removingCurrent) {
      useSessionStore.setState({
        current: null,
        composerDraft: "",
        composerImages: [],
        sessionModifiedFiles: [],
        ...projectRunState(null),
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
      setRowMenu(null);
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

  const handleExportSession = useCallback(
    async (sessionId: string) => {
      setRowMenu(null);
      try {
        const exported = await api.sessionExportPragent(sessionId);
        // 只有后端确认已真实写入时才提示成功；用户取消时不提示并直接返回。
        if (!exported) return;
        appToast.success(t("sidebar.exportSessionFileDone"));
      } catch (err) {
        appToast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [t]
  );

  const handleArchiveSession = useCallback(
    (sessionId: string, trigger: HTMLButtonElement) => {
      setRowMenu(null);
      const sessionBeforeArchive = useSessionStore.getState();
      if (sessionBeforeArchive.runStates[sessionId]?.isRunning) {
        void appAlert({
          title: t("sidebar.archiveSession"),
          message: t("sidebar.archiveRunning"),
        });
        return;
      }

      const sidebar = trigger.closest("aside");
      const row = trigger.closest("[data-session-row]");
      const wasPinned = useAppStore.getState().pinnedSessionIds.includes(sessionId);
      const wasCurrent = sessionBeforeArchive.current?.sessionId === sessionId;
      const currentSnapshot = wasCurrent
        ? {
            current: sessionBeforeArchive.current,
            composerDraft: sessionBeforeArchive.composerDraft,
            composerImages: sessionBeforeArchive.composerImages,
            sessionModifiedFiles: sessionBeforeArchive.sessionModifiedFiles,
          }
        : null;
      if (sidebar && row && (row.contains(document.activeElement) || document.activeElement === document.body)) {
        const rows = Array.from(sidebar.querySelectorAll("[data-session-row]")).filter((el) => !el.closest("[inert]"));
        const index = rows.indexOf(row);
        const adjacent = rows[index + 1] ?? rows[index - 1];
        const next = adjacent?.querySelector("button") ?? sidebar.querySelector<HTMLButtonElement>('[data-testid="sidebar-top-actions"] button');
        next?.focus({ preventScroll: true });
      }

      archiveSession(sessionId);
      if (wasCurrent) {
        useSessionStore.setState({
          current: null,
          composerDraft: "",
          composerImages: [],
          sessionModifiedFiles: [],
          ...projectRunState(null),
        });
      }
      appToast.success(t("sidebar.archiveDone"), {
        durationMs: 2000,
        placement: "bottom-center",
        pauseOnInteraction: false,
        action: {
          label: t("common.undo"),
          onClick: () => {
            unarchiveSession(sessionId);
            if (wasPinned) pinSession(sessionId, true);
            const session = useSessionStore.getState();
            if (currentSnapshot && !session.current && !session.composerDraft && !session.composerImages.length && !session.sessionModifiedFiles.length) {
              useSessionStore.setState({
                ...currentSnapshot,
                ...projectRunState(sessionId, session.runStates[sessionId]),
              });
            }
          },
        },
      });
    },
    [t, archiveSession, unarchiveSession, pinSession]
  );

  const handleOpenInIde = useCallback(async (dir: string, ideId: string) => {
    setRowMenu(null);
    if (!dir) return;
    try {
      await api.workspaceOpenInIde(dir, ideId);
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const clearSubmenuCloseTimer = () => {
    if (submenuCloseTimerRef.current !== null) {
      window.clearTimeout(submenuCloseTimerRef.current);
      submenuCloseTimerRef.current = null;
    }
  };

  const openAppSubmenu = (keyboard: boolean) => {
    clearSubmenuCloseTimer();
    focusSubmenu.current = keyboard;
    setAppSubmenuOpen(true);
  };

  const closeAppSubmenu = (event: React.KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    clearSubmenuCloseTimer();
    setAppSubmenuOpen(false);
    appMenuButtonRef.current?.focus();
  };

  const scheduleCloseAppSubmenu = () => {
    clearSubmenuCloseTimer();
    submenuCloseTimerRef.current = window.setTimeout(() => {
      if (!appSubmenuRef.current?.matches(":focus-within")) setAppSubmenuOpen(false);
      submenuCloseTimerRef.current = null;
    }, 140);
  };

  const toggleRowMenu = useCallback((kind: RowMenu["kind"], key: string, trigger: HTMLButtonElement) => {
    const style = computeAnchoredMenuStyle(trigger.getBoundingClientRect(), {
      menuWidth: rowMenuMaxWidth,
      estimatedHeight: 128,
      minHeight: 0,
      gap: 6,
    });
    setRowMenu((open) => open?.trigger === trigger ? null : { kind, key, trigger, style });
  }, []);

  const handleTogglePin = useCallback(
    (sessionId: string, nextPinned: boolean) => {
      pinSession(sessionId, nextPinned);
      setRowMenu(null);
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
      ref={asideRef}
      inert={collapsed}
      aria-hidden={collapsed || undefined}
      style={{
        width: collapsed ? 0 : forceExpanded ? SIDEBAR_WIDTH_DEFAULT : "var(--ui-sidebar-w)",
      }}
      className={`relative flex h-full shrink-0 flex-col bg-sidebar select-none ${
        animatingCollapse ? "overflow-hidden" : ""
      } ${
        collapsed
          ? `pointer-events-none overflow-hidden ${settledCollapsed ? "invisible" : ""}`
          : "dsw-shadow-sidebar"
      }`}
    >
      {!forceExpanded && !collapsed && (
        <Tooltip content={t("sidebar.resizeTip")} side="top">
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("sidebar.resizeTip")}
            tabIndex={0}
            aria-valuenow={sidebarWidth}
            aria-valuemin={SIDEBAR_WIDTH_MIN}
            aria-valuemax={SIDEBAR_WIDTH_MAX}
            onPointerDown={onResizePointerDown}
            onKeyDown={(event) => {
              if (event.ctrlKey || event.metaKey || event.altKey) return;
              const step = event.shiftKey ? 1 : 8;
              const next = event.key === "ArrowLeft" ? sidebarWidth - step
                : event.key === "ArrowRight" ? sidebarWidth + step
                : event.key === "Home" ? SIDEBAR_WIDTH_MIN
                : event.key === "End" ? SIDEBAR_WIDTH_MAX : null;
              if (next === null) return;
              event.preventDefault();
              setSidebarWidth(next);
            }}
            onKeyUp={(event) => {
              if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
                persistPrefs();
              }
            }}
            onDoubleClick={() => {
              setSidebarWidth(SIDEBAR_WIDTH_DEFAULT);
              persistPrefs();
            }}
            className="absolute -right-1 top-0 bottom-0 w-2 cursor-col-resize z-20 group touch-none focus:outline-none"
          >
            <div className="mx-auto h-full w-[2px] bg-transparent transition-colors delay-100 group-hover:bg-accent/50 group-focus-visible:bg-accent/70 group-data-[resizing=true]:bg-accent/70 group-data-[resizing=true]:delay-0" />
          </div>
        </Tooltip>
      )}

      {/* 内容保持固定宽度，收放时由外层裁切，避免文字和行在宽度动画中反复重排。 */}
      <div
        ref={surfaceRef}
        data-collapsed={collapsed ? "true" : undefined}
        style={{ width: forceExpanded ? SIDEBAR_WIDTH_DEFAULT : "var(--ui-sidebar-w)" }}
        className="pragent-sidebar-surface flex h-full min-h-0 min-w-0 flex-col px-2.5 pt-2 pb-2"
      >
      {/* 新建会话保留主题表面的纹理，焦点轮廓不参与布局。 */}
      <div data-testid="sidebar-top-actions" className="pb-3 shrink-0">
        <button
          type="button"
          onClick={() => handleNewSession()}
          className="pragent-new-session flex h-[36px] w-full cursor-pointer items-center justify-center gap-2 rounded-[var(--ui-radius)] border px-3 text-[13.5px] font-medium text-tx-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ink"
        >
          <Plus className="size-[16px] shrink-0 text-accent-ink" strokeWidth={1.8} />
          <span className="truncate">{t("sidebar.newSession")}</span>
        </button>
      </div>

      {/* Workspaces Section Header */}
      <div className="border-t border-bd-divider pt-3 pb-1 px-[8px] flex items-center justify-between gap-2 shrink-0">
        <span className="text-[12px] font-medium text-tx-secondary select-none">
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
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setAddWorkspaceMenuOpen(false);
            }}
          >
            <Tooltip content={t("sidebar.addWorkspace")} disabled={addWorkspaceMenuOpen}>
              <button
                ref={addWorkspaceButtonRef}
                onKeyDown={openMenuOnArrow}
                type="button"
                onClick={() => {
                  closeRowMenu();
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
            {addWsPresence.mounted && (
              <div
                data-sidebar-menu="true"
                data-state={addWsPresence.state}
                inert={!addWorkspaceMenuOpen || undefined}
                role="menu"
                aria-label={t("sidebar.addWorkspace")}
                onKeyDown={(e) => handleMenuKeyDown(e, addWorkspaceButtonRef.current!, () => setAddWorkspaceMenuOpen(false))}
                className="pragent-nav-menu pragent-animate-popover absolute right-0 top-full z-50 mt-[6px] text-tx-secondary dsw-shadow-popover"
              >
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => void handleAddWorkspace()}
                >
                  <FolderOpen aria-hidden="true" className="h-3.5 w-3.5 text-tx-tertiary" />
                  <span>{t("sidebar.addWorkspaceLocal")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => handleOpenRemoteWorkspace("ssh")}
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
      <Collapse open={searchOpen}>
        <div className="mb-1.5 shrink-0 px-0.5">
          <div className="pragent-search-field">
            <Search aria-hidden="true" />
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
            />
            <button
              type="button"
              onClick={closeSearch}
              className="pragent-dismiss"
              aria-label={t("settings.clearSearch")}
            >
              <X className="w-3.5 h-3.5" strokeWidth={1.5} />
            </button>
          </div>
          <Collapse open={Boolean(searchQuery.trim())}>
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
              <button type="button" className="flex items-center gap-1.5 self-start rounded-md px-1 py-1 text-[12px] text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer" onClick={() => void openSettings("archived")}>
                <Archive size={14} aria-hidden="true" />{t("sidebar.manageArchived")}
              </button>
              <p className="text-[11px] text-tx-muted">{t("sidebar.searchQueryLimit")}</p>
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
                  className="pragent-search-submit cursor-pointer rounded-md bg-accent-subtle px-2.5 text-[12px] font-medium transition-colors enabled:hover:bg-accent/20 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {t("sidebar.searchMessages")}
                </button>
              </div>
            </div>
          </Collapse>
        </div>
      </Collapse>

      {/* Project Groups + Session Rows */}
      <div
        ref={sidebarScrollRef}
        data-testid="sidebar-scroll-area"
        onScroll={rowMenu ? closeRowMenu : undefined}
        className="no-scrollbar flex-1 overflow-y-auto pb-2"
      >
        {searchOpen && messageSearch !== null && (
          <section aria-label={t("sidebar.searchMessages")} className="mb-2 border-b border-bd-subtle pb-2">
            <div className="pragent-search-feedback" role="status">
              {messageSearch === "loading" ? (
                <><Loader2 aria-hidden="true" size={15} className="animate-spin text-accent-ink" />{t("sidebar.searchMessagesLoading")}</>
              ) : messageSearch === "error" ? (
                <><AlertCircle aria-hidden="true" size={15} className="text-danger" />{t("sidebar.searchMessagesFailed")}</>
              ) : (
                <>
                  <Search aria-hidden="true" size={15} />
                  <span>
                    {t(messageSearch.hits.length ? "sidebar.searchMessages" : "sidebar.searchMessagesEmpty")}
                    {messageSearch.limited && (
                      <span className="block">
                        {messageSearch.limitReason === "hits"
                          ? t("sidebar.searchMessagesLimitedHits")
                          : messageSearch.limitReason === "scanBudget"
                            ? t("sidebar.searchMessagesLimitedScanBudget")
                            : messageSearch.limitReason === "sessionCount"
                              ? t("sidebar.searchMessagesLimitedSessionCount")
                              : messageSearch.limitReason === "directoryEntries"
                                ? t("sidebar.searchMessagesLimitedDirectoryEntries")
                                : t("sidebar.searchMessagesLimited")}
                      </span>
                    )}
                  </span>
                </>
              )}
            </div>
            <p className="px-2 pb-1 text-[12px] text-tx-secondary">{t(searchOldBranches ? "sidebar.searchScopeAll" : "sidebar.searchScopeActive")}</p>
            {typeof messageSearch === "object" && messageSearch.hits.map((hit) => (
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
          </section>
        )}
        {workspaceGroups.length === 0 ? (
          messageSearch === null && (
            <div role="status" className="px-3 py-6 text-center text-[13px] text-tx-secondary">
              {t(searchQuery.trim() ? "sidebar.searchNamesEmpty" : "sidebar.noWorkspaces")}
            </div>
          )
        ) : (
          displayedWorkspaceGroups.map((group) => {
            const activeWsRaw = cwd;
            const isActiveWs = Boolean(activeWsRaw) && group.wsKey === normWs(activeWsRaw);
            const hasSearch = searchQuery.trim().length > 0;
            const isCollapsed = hasSearch
              ? false
              : collapsedWorkspaces[group.wsKey] ??
                (workspaceGroups.length > 1 && !isActiveWs);
            const isDraggingThis = dragWsKey === group.wsKey;
            const dropEdge = dropTarget?.wsKey === group.wsKey ? dropTarget.edge : null;
            // A long workspace only previews its newest few sessions; pinned and currently
            // open ones always stay visible so this fold can never hide what you are using.
            const sessionsExpanded = Boolean(expandedSessionLists[group.wsKey]);
            const sessionSlice = splitSidebarSessions(group.sessions, {
              pinned: pinnedSet,
              activeSessionId: currentSessionId,
              expanded: sessionsExpanded,
              searching: hasSearch,
            });
            // 搜索结果和展开的历史直接渲染会话行，批量收起时不创建或测量退场副本。
            // 是否使用布局槽不依赖异步加载状态，加载完成不会重建已聚焦的行。
            const preview = previewGroups && !sessionsExpanded && sessionSlice.visible.length <= SESSION_ROW_LAYOUT_LIMIT;
            const rowsAnimate = animateGroups && !dragWsKey && !isCollapsed && preview;
            const rows = sessionSlice.visible.map((s) => {
              const isActiveSess = Boolean(
                currentSessionId &&
                  (s.sessionId === currentSessionId ||
                    (currentSessionPath && normWs(s.sessionPath) === normWs(currentSessionPath)))
              );
              const unread = unreadCounts[s.sessionId] ?? 0;
              const effectiveName = s.name || (isActiveSess ? currentSessionName : "") || "";
              const rowLabel =
                effectiveName || (isActiveSess ? activeFallbackTitle : "") || s.previewText;
              const row = (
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
                  menu={rowMenu?.kind === "session" && rowMenu.key === s.sessionPath ? rowMenu : null}
                  onOpen={handleOpenSession}
                  onToggleMenu={toggleRowMenu}
                  onCloseMenu={closeRowMenu}
                  onTogglePin={handleTogglePin}
                  onRename={handleRenameFromMenu}
                  onExport={handleExportSession}
                  onArchive={handleArchiveSession}
                />
              );
              return preview ? (
                <SessionRowSlot key={s.sessionPath} animateRows={rowsAnimate}>{row}</SessionRowSlot>
              ) : row;
            });
            return (
              <m.div
                key={group.wsKey}
                ref={(el) => {
                  if (el) {
                    wsGroupRefs.current.set(group.wsKey, el);
                  } else {
                    wsGroupRefs.current.delete(group.wsKey);
                  }
                }}
                layout={animateGroups ? "position" : false}
                transition={springs.natural}
                data-workspace-group={group.wsKey}
                className={`relative mt-0.5 first:mt-0 transition-[opacity,transform,box-shadow,background-color] duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${
                  isDraggingThis ? "z-10 scale-[1.01] rounded-[var(--ui-radius)] bg-elevated opacity-85 ring-1 ring-accent/35 shadow-sm" : ""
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
                  className={`pragent-workspace-row group relative flex h-[34px] items-center justify-between rounded-[var(--ui-radius)] pl-[6px] pr-[4px] text-[14px] transition-colors ${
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
                    className="flex h-full flex-1 items-center gap-[5px] min-w-0 text-left"
                  >
                    <ChevronRight
                      className={`size-[16px] shrink-0 transition-transform duration-[var(--ui-dur-base)] ease-[var(--ui-ease-snap)] ${
                        isActiveWs ? "text-tx-secondary" : "text-tx-muted group-hover:text-tx-secondary"
                      } ${isCollapsed ? "" : "rotate-90"}`}
                      strokeWidth={1.6}
                    />
                    <span
                      aria-hidden="true"
                      className={`flex size-[16px] shrink-0 items-center justify-center transition-colors ${
                        isActiveWs
                          ? "text-accent"
                          : "text-tx-tertiary group-hover:text-tx-secondary"
                      }`}
                    >
                      {isActiveWs ? (
                        <FolderOpen className="size-[16px]" strokeWidth={1.6} />
                      ) : (
                        <Folder className="size-[16px]" strokeWidth={1.6} />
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
                    {isCollapsed && <WorkspaceStatusBadges sessions={group.sessions} />}
                  </button>

                  <div className="flex shrink-0 items-center">
                    <Tooltip content={t("sidebar.workspaceMore")} disabled={menuWorkspaceKey === group.wsKey}>
                      <button
                        type="button"
                        data-ws-action="true"
                        onKeyDown={openMenuOnArrow}
                        onClick={(e) => toggleRowMenu("workspace", group.wsKey, e.currentTarget)}
                        className="pragent-sidebar-action"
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
                          className="pragent-sidebar-action"
                          aria-label={t("sidebar.newInWorkspace")}
                        >
                          <Plus className="w-3.5 h-3.5" strokeWidth={1.5} />
                        </button>
                      </Tooltip>
                    )}
                  </div>

                  {rowMenu && menuWorkspaceKey === group.wsKey && createPortal(
                      <>
                      <div
                        data-sidebar-menu="true"
                        role="menu"
                        aria-label={t("sidebar.workspaceMore")}
                        style={rowMenuStyle(rowMenu)}
                        className={rowMenuClass}
                        onKeyDown={(e) => {
                          if (appSubmenuOpen && (e.key === "Escape" || e.key === "ArrowLeft")) {
                            closeAppSubmenu(e);
                            return;
                          }
                          handleMenuKeyDown(e, rowMenu.trigger, closeRowMenu);
                        }}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          role="menuitem"
                          autoFocus
                          onClick={() => handleRenameWorkspace(group)}
                        >
                          <Pencil className="w-3.5 h-3.5" />
                          <span>{t("sidebar.renameWorkspace")}</span>
                        </button>
                        {group.wsKey !== "__default__" && (
                          <button
                            ref={appMenuButtonRef}
                            type="button"
                            role="menuitem"
                            aria-haspopup="menu"
                            aria-expanded={appSubmenuOpen}
                            onMouseEnter={() => openAppSubmenu(false)}
                            onMouseLeave={scheduleCloseAppSubmenu}
                            onClick={(e) => openAppSubmenu(e.detail === 0)}
                            onKeyDown={(e) => {
                              if (e.key === "ArrowRight") {
                                e.preventDefault();
                                openAppSubmenu(true);
                              }
                            }}
                          >
                            <Code2 className="w-3.5 h-3.5" />
                            <span className="flex-1">{t("sidebar.openInApp")}</span>
                            <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                          </button>
                        )}
                        <div className="my-1 h-[0.5px] bg-bd-subtle" />
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => handleRemoveWorkspace(group)}
                          className="text-danger hover:bg-danger-bg focus-visible:bg-danger-bg"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>{t("sidebar.deleteWorkspace")}</span>
                        </button>
                      </div>
                      {appSubmenuOpen && group.wsKey !== "__default__" && (
                        <div
                          ref={appSubmenuRef}
                          data-sidebar-menu="true"
                          role="menu"
                          aria-label={t("sidebar.openInApp")}
                          style={{ maxHeight: "calc(100dvh - 16px)", maxWidth: `min(${rowMenuMaxWidth}px, calc(100vw - 16px))` }}
                          className={rowMenuClass}
                          onClick={(e) => e.stopPropagation()}
                          onMouseEnter={clearSubmenuCloseTimer}
                          onMouseLeave={scheduleCloseAppSubmenu}
                          onKeyDown={(e) => {
                            if (e.key === "ArrowLeft" || e.key === "Escape") closeAppSubmenu(e);
                            else handleMenuKeyDown(e, rowMenu.trigger, closeRowMenu);
                          }}
                        >
                          <button
                            type="button"
                            role="menuitem"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleRevealWorkspace(group.wsPath);
                            }}
                          >
                            <FileManagerIcon className="h-3.5 w-3.5 shrink-0" />
                            <span>{t(fileManagerLabelKey())}</span>
                          </button>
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
                                  rowMenu.trigger.focus({ preventScroll: true });
                                  setAppSubmenuOpen(false);
                                  handleOpenInIde(group.wsPath, ide.id);
                                }}
                              >
                                <IdeIcon id={ide.id} className="h-3.5 w-3.5 shrink-0 object-contain" />
                                <span className="truncate">{ide.name}</span>
                              </button>
                            ))}
                        </div>
                      )}
                      </>,
                      document.body
                    )}
                </div>

                {/* Nested Sessions under Workspace */}
                {group.sessions.length > 0 && (
                  <div
                    className="pragent-sidebar-collapse"
                    data-open={!isCollapsed ? "true" : "false"}
                    aria-hidden={isCollapsed}
                    inert={isCollapsed}
                  >
                    <div className="pragent-sidebar-collapse-inner">
                      <div className="pragent-sidebar-branch relative ml-[14px] border-l border-bd-divider pl-[6px] mt-[2px] mb-[6px] space-y-[2px]">
                        {preview ? (
                          <AnimatePresence mode={rowsAnimate ? "popLayout" : "sync"} initial={false}>
                            {rows}
                          </AnimatePresence>
                        ) : rows}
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
                              className={`w-3.5 h-3.5 shrink-0 transition-transform duration-[var(--ui-dur-base)] ease-[var(--ui-ease-snap)] ${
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
              </m.div>
            );
          })
        )}
      </div>

      {/* Bottom User Row & Quick Tools */}
      <div className="border-t border-bd-divider bg-gradient-to-t from-sidebar via-sidebar/95 to-transparent pt-2.5 px-0.5 flex items-center justify-between gap-1 shrink-0">
        <Tooltip content={t("sidebar.appSettings")}>
          <button
            type="button"
            onClick={() => void openSettings("general")}
            className="flex flex-1 items-center gap-2 rounded-[var(--ui-radius-pill)] px-1.5 py-1.5 text-[13.5px] font-medium text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors min-w-0 cursor-pointer"
            aria-label={`${t("sidebar.appSettings")}: ${activeProviderLabel}`}
          >
            <BrandLogo variant="badge" size={23} className="rounded-[6px]" />
            <span className="truncate">{activeProviderLabel}</span>

          </button>
        </Tooltip>

        <div className="flex items-center gap-0.5 shrink-0">
          <div ref={toolsRef} className="relative">
            <button
              ref={toolsButtonRef}
              type="button"
              aria-label={t("sidebar.tools")}
              title={t("sidebar.tools")}
              aria-haspopup="menu"
              aria-expanded={toolsOpen}
              onKeyDown={(event) => {
                if (toolsOpen) handleMenuKeyDown(event, event.currentTarget, () => setToolsOpen(false));
                else openMenuOnArrow(event);
              }}
              className="grid size-8 cursor-pointer place-items-center rounded-lg text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
              onClick={() => setToolsOpen(!toolsOpen)}
            >
              <MoreHorizontal size={17} aria-hidden="true" />
            </button>
            {toolsPresence.mounted && (
              <div
                data-sidebar-menu="true"
                data-state={toolsPresence.state}
                inert={!toolsOpen || undefined}
                role="menu"
                aria-label={t("sidebar.tools")}
                onKeyDown={(event) => handleMenuKeyDown(event, toolsButtonRef.current!, () => setToolsOpen(false))}
                className="pragent-nav-menu pragent-animate-popover absolute bottom-full right-0 z-30 mb-2 w-40 bg-popover text-tx-primary dsw-shadow-popover"
              >
                {(["usage", "archived"] as const).map((id) => (
                  <button
                    key={id}
                    type="button"
                    role="menuitem"
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-[13px] text-tx-primary transition-colors hover:bg-hover"
                    onClick={() => {
                      toolsButtonRef.current?.focus({ preventScroll: true });
                      setToolsOpen(false);
                      void openSettings(id);
                    }}
                  >
                    {id === "usage" ? <BarChart3 size={15} aria-hidden="true" /> : <Archive size={15} aria-hidden="true" />}
                    {t(id === "usage" ? "settings.nav.usage" : "sidebar.manageArchived")}
                  </button>
                ))}
              </div>
            )}
          </div>
          {!settledCollapsed && <ThemePicker />}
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
      </div>
    </aside>
  );
};
