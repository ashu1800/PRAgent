import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Plus,
  FolderOpen,
  Folder,
  FolderPlus,
  Settings,
  Sun,
  Moon,
  Monitor,
  Search,
  ChevronsUpDown,
  Cpu,
  Blocks,
  Loader2,
  X,
  MoreHorizontal,
  Pin,
  PinOff,
  Pencil,
  ExternalLink,
  Archive,
  Trash2,
} from "lucide-react";
import { openPath } from "@tauri-apps/plugin-opener";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { api } from "@/lib/tauri";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import { useI18n, type I18nKey } from "@/lib/i18n";
import type { SessionSummary } from "@/types/ipc";

interface LeftSidebarProps {
  forceExpanded?: boolean;
  onCloseDrawer?: () => void;
}

const SidebarSessionStatus: React.FC<{ sessionId: string }> = React.memo(({ sessionId }) => {
  const isRunning = useSessionStore((s) => Boolean(s.activeRunSessionIds[sessionId]));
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
  if (isRunning) return <Loader2 className="w-3 h-3 shrink-0 animate-spin text-accent" />;
  if (needsAttention) return <span className="h-2 w-2 rounded-full bg-warning shrink-0" />;
  if (hasError) return <span className="h-2 w-2 rounded-full bg-danger shrink-0" />;
  return null;
});

SidebarSessionStatus.displayName = "SidebarSessionStatus";

const WHALE_PATH =
  "M22.212 1.242C21.978 1.132 21.855 1.351 21.703 1.454C21.652 1.488 21.606 1.533 21.56 1.575C21.17 1.926 20.731 2.14 20.183 2.052C19.366 1.894 18.636 2.043 17.971 2.571C17.873 1.801 17.436 1.303 16.745 0.957C16.38 0.787 16.011 0.622 15.754 0.289C15.576 0.053 15.526 -0.206 15.434 -0.462C15.377 -0.617 15.319 -0.775 15.128 -0.801C14.922 -0.831 14.843 -0.668 14.765 -0.533C14.458 0.023 14.348 0.633 14.37 1.25C14.42 2.636 15.026 3.732 16.196 4.534C16.326 4.628 16.359 4.718 16.317 4.846C16.238 5.109 16.148 5.366 16.069 5.63C16.02 5.8 15.943 5.837 15.759 5.761C15.123 5.498 14.568 5.11 14.074 4.642C13.234 3.857 12.47 2.989 11.526 2.314C11.304 2.156 11.083 2.01 10.854 1.871C9.886 0.965 10.949 0.187 11.196 0.092C11.454 -0.007 11.278 -0.327 10.437 -0.308C9.596 -0.29 8.831 0.006 7.857 0.398C7.714 0.457 7.564 0.501 7.41 0.538C6.517 0.384 5.591 0.363 4.627 0.489C2.812 0.724 1.374 1.61 0.332 3.097C-0.919 4.883 -1.186 6.893 -0.779 8.977C-0.352 11.174 0.805 12.979 2.559 14.375C4.376 15.822 6.454 16.51 8.806 16.33C10.235 16.221 11.824 16.002 13.594 14.45C14.051 14.668 14.528 14.749 15.318 14.802C15.927 14.848 16.51 14.751 16.961 14.649C17.667 14.486 17.606 13.83 17.348 13.715C15.252 12.782 15.716 13.168 15.295 12.856C16.329 11.588 17.903 9.338 18.374 6.292C18.42 5.951 18.484 5.474 18.477 5.202C18.473 5.034 18.511 4.97 18.698 4.948C19.214 4.883 19.713 4.74 20.17 4.499C21.525 3.765 22.078 2.52 22.309 1.076C22.345 0.854 22.337 1.384 22.212 1.242Z";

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

export const LeftSidebar: React.FC<LeftSidebarProps> = ({
  forceExpanded = false,
  onCloseDrawer,
}) => {
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const openSettings = useAppStore((s) => s.openSettings);
  const setActiveWorkbenchTab = useAppStore((s) => s.setActiveWorkbenchTab);
  const pushRecentCwd = useAppStore((s) => s.pushRecentCwd);
  const recentCwds = useAppStore((s) => s.recentCwds);
  const sessionSearchTrigger = useAppStore((s) => s.sessionSearchTrigger);
  const { t } = useI18n();

  const collapsed = forceExpanded ? false : sidebarCollapsed;

  const sessions = useSessionStore((s) => s.sessions);
  const current = useSessionStore((s) => s.current);
  const loadSessionList = useSessionStore((s) => s.loadSessionList);
  const createNewSession = useSessionStore((s) => s.createNewSession);
  const openSession = useSessionStore((s) => s.openSession);
  const renameSession = useSessionStore((s) => s.renameSession);
  const pinnedSessionIds = useAppStore((s) => s.pinnedSessionIds);
  const archivedSessionIds = useAppStore((s) => s.archivedSessionIds);
  const workspaceAliases = useAppStore((s) => s.workspaceAliases);
  const hiddenWorkspaces = useAppStore((s) => s.hiddenWorkspaces);
  const pinSession = useAppStore((s) => s.pinSession);
  const archiveSession = useAppStore((s) => s.archiveSession);
  const renameWorkspace = useAppStore((s) => s.renameWorkspace);
  const removeWorkspace = useAppStore((s) => s.removeWorkspace);

  const cwd = useWorkspaceStore((s) => s.cwd);
  const setCwd = useWorkspaceStore((s) => s.setCwd);

  useEffect(() => {
    loadSessionList().catch(() => {});
  }, [loadSessionList]);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Record<string, boolean>>({});
  const [allExpanded, setAllExpanded] = useState(true);
  const [menuSessionPath, setMenuSessionPath] = useState<string | null>(null);
  const [menuWorkspaceKey, setMenuWorkspaceKey] = useState<string | null>(null);
  const [pendingWorkspaceDelete, setPendingWorkspaceDelete] = useState<{
    wsKey: string;
    wsPath: string;
    label: string;
  } | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (sessionSearchTrigger > 0) {
      setSearchOpen(true);
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [sessionSearchTrigger]);

  const normWs = normalizeWorkspacePathKey;

  // Aggregate workspaces from recentCwds + active cwd + all sessions (case/slash-normalized on Windows)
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
      const hasSession = sessions.some((s) => normWs(s.cwd || "") === recentKey);
      if (recentKey === normWs(cwd) || hasSession) {
        ensureWs(rc);
      }
    }
    const q = searchQuery.trim().toLowerCase();
    const archived = new Set(archivedSessionIds);
    for (const s of sessions) {
      if (archived.has(s.sessionId)) continue;
      const wsKey = normWs(s.cwd || "");
      if (hiddenKeys.has(wsKey)) continue;
      // Empty sessions stay hidden once the user leaves them, but the active
      // blank session remains visible while its draft is being composed.
      if (!s.hasUserMessage && s.sessionId !== current?.sessionId) continue;
      const ws = s.cwd || t("sidebar.defaultWorkspace");
      const group = ensureWs(ws);
      if (
        !q ||
        (s.name || "").toLowerCase().includes(q) ||
        s.previewText.toLowerCase().includes(q) ||
        ws.toLowerCase().includes(q)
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

    const activeKey = normWs(cwd);
    let entries = Array.from(map.entries()).map(([key, { displayPath, items }]) => {
      const label =
        workspaceAliases[key] ||
        displayPath.split(/[\\/]/).filter(Boolean).pop() ||
        displayPath;
      const latest = items.reduce((max, item) => (item.updatedAt > max ? item.updatedAt : max), "");
      return { wsPath: displayPath, wsKey: key, label, sessions: items, latest };
    });

    if (q) {
      entries = entries.filter(
        (g) => g.sessions.length > 0 || g.wsPath.toLowerCase().includes(q)
      );
    }

    // Active workspace first, then sorted by latest session activity
    entries.sort((a, b) => {
      if (activeKey && a.wsKey === activeKey) return -1;
      if (activeKey && b.wsKey === activeKey) return 1;
      return b.latest.localeCompare(a.latest);
    });

    return entries;
  }, [
    sessions,
    cwd,
    recentCwds,
    searchQuery,
    t,
    pinnedSessionIds,
    archivedSessionIds,
    workspaceAliases,
    hiddenWorkspaces,
    current?.sessionId,
  ]);

  // Collapse in desktop mode is handled smoothly by TitleBar & zero-width or compact mode:
  // In DSH Windows screenshot, sidebar collapses cleanly via TitleBar toggle
  if (collapsed) {
    return null;
  }

  const handleNewSession = async (targetCwd?: string) => {
    try {
      const dir = targetCwd || cwd;
      if (!dir) {
        await handleAddWorkspace();
        return;
      }
      if (normWs(dir) !== normWs(cwd)) {
        pushRecentCwd(dir);
        await setCwd(dir);
      }
      await createNewSession(dir);
      onCloseDrawer?.();
    } catch (err) {
      console.error("Failed to create session:", err);
    }
  };

  const handleAddWorkspace = async () => {
    try {
      const picked = await api.workspacePickDirectory();
      if (!picked) return;
      pushRecentCwd(picked);
      await setCwd(picked);
      await createNewSession(picked);
      onCloseDrawer?.();
    } catch (err) {
      console.error("Failed to add workspace:", err);
    }
  };

  const handleOpenSession = async (sessionPath: string) => {
    try {
      const loaded = await openSession(sessionPath);
      if (loaded && loaded.cwd && normWs(loaded.cwd) !== normWs(cwd)) {
        pushRecentCwd(loaded.cwd);
        await setCwd(loaded.cwd);
      }
      onCloseDrawer?.();
    } catch (err) {
      console.error("Failed to open session:", err);
    }
  };

  const handleRenameWorkspace = (group: { wsKey: string; label: string }) => {
    setMenuWorkspaceKey(null);
    const next = window.prompt(
      t("sidebar.renameWorkspacePrompt"),
      workspaceAliases[group.wsKey] || group.label
    );
    if (next === null) return;
    renameWorkspace(group.wsKey, next.trim());
  };

  const handleRevealWorkspace = async (wsPath: string) => {
    setMenuWorkspaceKey(null);
    try {
      await openPath(wsPath);
    } catch (err) {
      console.error("Failed to reveal workspace:", err);
    }
  };

  const handleRemoveWorkspace = (group: { wsKey: string; wsPath: string; label: string }) => {
    setMenuWorkspaceKey(null);
    setPendingWorkspaceDelete(group);
  };

  const confirmRemoveWorkspace = async () => {
    const target = pendingWorkspaceDelete;
    if (!target) return;
    setPendingWorkspaceDelete(null);
    removeWorkspace(target.wsKey);
    if (cwd && normWs(cwd) === target.wsKey) {
      useSessionStore.setState({ current: null, composerDraft: "", composerImages: [] });
      await setCwd("");
    }
  };

  const toggleWorkspace = (wsKey: string) => {
    setCollapsedWorkspaces((prev) => ({
      ...prev,
      [wsKey]: !(prev[wsKey] ?? false),
    }));
  };

  const handleRenameFromMenu = async (s: SessionSummary) => {
    setMenuSessionPath(null);
    const next = window.prompt(t("header.renamePrompt"), s.name || "");
    if (!next || !next.trim()) return;
    try {
      if (current?.sessionId === s.sessionId) {
        await renameSession(next.trim());
      } else {
        await api.sessionRenameByPath(s.sessionPath, next.trim());
      }
      await loadSessionList();
    } catch (err) {
      console.error("Failed to rename session:", err);
    }
  };

  const handleArchiveFromMenu = (s: SessionSummary) => {
    setMenuSessionPath(null);
    if (useSessionStore.getState().runStates[s.sessionId]?.isRunning) {
      window.alert(t("sidebar.archiveRunning"));
      return;
    }
    archiveSession(s.sessionId);
    if (current?.sessionId === s.sessionId) {
      useSessionStore.setState({ current: null, composerDraft: "", composerImages: [] });
    }
  };

  const handleOpenInApp = async (s: SessionSummary) => {
    setMenuSessionPath(null);
    if (!s.cwd) return;
    try {
      await openPath(s.cwd);
    } catch (err) {
      console.error("Failed to open session directory:", err);
    }
  };

  const toggleAllWorkspaces = () => {
    const next = !allExpanded;
    setAllExpanded(next);
    const updated: Record<string, boolean> = {};
    for (const g of workspaceGroups) {
      updated[g.wsKey] = !next;
    }
    setCollapsedWorkspaces(updated);
  };

  const cycleTheme = () => {
    const next = theme === "system" ? "light" : theme === "light" ? "dark" : "system";
    setTheme(next);
  };

  const ThemeIcon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;

  return (
    <aside className="flex h-full w-[256px] flex-col bg-sidebar px-2.5 pb-2 select-none">
      {/* DSH Brand Row: Whale + PRAgent + [PI-CORE] badge */}
      <div className="flex h-[46px] shrink-0 items-center px-2 pt-1">
        <button
          type="button"
          onClick={() => handleNewSession()}
          className="flex items-center gap-2 text-tx-primary hover:opacity-85 transition-opacity"
        >
          <svg
            width="24"
            height="18"
            viewBox="-1 -1 24 19"
            fill="none"
            className="shrink-0 text-accent"
          >
            <path d={WHALE_PATH} fill="currentColor" />
          </svg>
          <span className="text-[18px] font-semibold tracking-tight leading-none">
            PRAgent
          </span>
          <span className="ml-0.5 rounded-[4px] border-[0.5px] border-bd-divider bg-surface px-1.5 py-[2px] font-mono text-[9px] font-semibold tracking-wider text-tx-primary leading-none">
            PI-CORE
          </span>
        </button>
      </div>

      {/* Primary "+ 新会话" Pill Button */}
      <div className="mt-1 mb-2.5 px-0.5 shrink-0">
        <button
          type="button"
          onClick={() => handleNewSession()}
          className="flex w-full h-[38px] items-center justify-center gap-2 rounded-full bg-surface hover:bg-hover-solid border-[0.5px] border-bd-strong text-[13px] font-medium text-tx-primary transition-colors cursor-pointer"
        >
          <Plus className="w-4 h-4 text-tx-secondary" />
          <span>{t("sidebar.newSession")}</span>
        </button>
      </div>

      {/* Quick Navigation Rows (mirroring DSH 插件 / 更多) */}
      <div className="space-y-0.5 mb-3 shrink-0">
        <button
          type="button"
          onClick={() => openSettings("models")}
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-[13px] text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors"
        >
          <Cpu className="w-4 h-4 text-tx-tertiary" />
          <span>{t("sidebar.models")}</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveWorkbenchTab("context")}
          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-[13px] text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors"
        >
          <Blocks className="w-4 h-4 text-tx-tertiary" />
          <span>{t("sidebar.skills")}</span>
        </button>
      </div>

      {/* Workspace Section Header: "工作区" + Search / CollapseAll / AddWorkspace */}
      <div className="flex h-8 shrink-0 items-center justify-between px-2 text-tx-tertiary">
        {!searchOpen ? (
          <>
            <span className="text-[12px] font-medium">{t("sidebar.workspaces")}</span>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => setSearchOpen(true)}
                className="flex h-7 w-7 items-center justify-center rounded-lg hover:bg-hover hover:text-tx-primary transition-colors"
                title={t("sidebar.searchTooltip")}
              >
                <Search className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={toggleAllWorkspaces}
                className="flex h-7 w-7 items-center justify-center rounded-lg hover:bg-hover hover:text-tx-primary transition-colors"
                title={allExpanded ? t("sidebar.collapseAll") : t("sidebar.expandAll")}
              >
                <ChevronsUpDown className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={handleAddWorkspace}
                className="flex h-7 w-7 items-center justify-center rounded-lg hover:bg-hover hover:text-tx-primary transition-colors"
                title={t("sidebar.addWorkspace")}
              >
                <FolderPlus className="w-3.5 h-3.5" />
              </button>
            </div>
          </>
        ) : (
          <div className="flex w-full items-center gap-1.5 rounded-lg border-[0.5px] border-bd-divider bg-canvas px-2 h-7">
            <Search className="w-3.5 h-3.5 text-tx-muted shrink-0" />
            <input
              ref={searchInputRef}
              type="text"
              autoFocus
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setSearchQuery("");
                  setSearchOpen(false);
                }
              }}
              placeholder={t("sidebar.searchPlaceholder")}
              className="w-full bg-transparent text-xs text-tx-primary placeholder:text-tx-muted focus:outline-none"
            />
            <button
              type="button"
              onClick={() => {
                setSearchQuery("");
                setSearchOpen(false);
              }}
              className="text-tx-muted hover:text-tx-primary"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* Workspace Accordion Tree + Nested Sessions */}
      <div className="flex-1 overflow-y-auto py-1 space-y-0.5">
        {workspaceGroups.length === 0 ? (
          <div className="px-3 py-6 text-center text-xs text-tx-muted">
            {t("sidebar.noWorkspaces")}
          </div>
        ) : (
          workspaceGroups.map((group) => {
            const isActiveWs = Boolean(cwd) && group.wsKey === normWs(cwd);
            const hasSearch = searchQuery.trim().length > 0;
            const isCollapsed = hasSearch
              ? false
              : collapsedWorkspaces[group.wsKey] ??
                (workspaceGroups.length > 1 && !isActiveWs);
            return (
              <div key={group.wsKey} className="space-y-0.5">
                {/* Workspace Folder Row */}
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => toggleWorkspace(group.wsKey)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      toggleWorkspace(group.wsKey);
                    }
                  }}
                  className="group relative flex items-center justify-between rounded-xl px-2 py-1.5 text-[13px] cursor-pointer hover:bg-hover transition-colors"
                  title={group.wsPath}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {!isCollapsed ? (
                      <FolderOpen
                        className={`w-4 h-4 shrink-0 ${
                          isActiveWs ? "text-accent" : "text-tx-tertiary"
                        }`}
                      />
                    ) : (
                      <Folder className="w-4 h-4 shrink-0 text-tx-tertiary" />
                    )}
                    <span
                      className={`truncate font-medium ${
                        isActiveWs ? "text-tx-primary" : "text-tx-secondary"
                      }`}
                    >
                      {group.label}
                    </span>
                  </div>

                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setMenuWorkspaceKey((open) =>
                          open === group.wsKey ? null : group.wsKey
                        );
                      }}
                      className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-hover-solid text-tx-tertiary hover:text-tx-primary transition-opacity"
                      title={t("sidebar.workspaceMore")}
                    >
                      <MoreHorizontal className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleNewSession(group.wsPath);
                      }}
                      className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-hover-solid text-tx-tertiary hover:text-tx-primary transition-opacity"
                      title={t("sidebar.newInWorkspace")}
                    >
                      <Plus className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  {menuWorkspaceKey === group.wsKey && (
                    <>
                      <div
                        className="fixed inset-0 z-20"
                        onClick={(e) => {
                          e.stopPropagation();
                          setMenuWorkspaceKey(null);
                        }}
                      />
                      <div
                        className="absolute right-0 top-full z-30 mt-1 w-44 rounded-2xl border-[0.5px] border-bd-strong bg-elevated dsw-shadow-popover p-1.5 text-[12px]"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => handleRenameWorkspace(group)}
                          className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                          <span>{t("sidebar.renameWorkspace")}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRevealWorkspace(group.wsPath)}
                          className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          <span>{t("sidebar.revealWorkspace")}</span>
                        </button>
                        <div className="my-1 h-[0.5px] bg-bd-subtle" />
                        <button
                          type="button"
                          onClick={() => handleRemoveWorkspace(group)}
                          className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-danger transition-colors hover:bg-danger-bg"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>{t("sidebar.deleteWorkspace")}</span>
                        </button>
                      </div>
                    </>
                  )}
                </div>

                {/* Nested Sessions under Workspace */}
                {!isCollapsed && group.sessions.length > 0 && (
                  <div className="space-y-0.5 pl-3">
                    {group.sessions.map((s) => {
                      const isActiveSess = current?.sessionPath === s.sessionPath;
                      const isPinned = pinnedSessionIds.includes(s.sessionId);
                      return (
                        <div
                          key={s.sessionPath}
                          role="button"
                          tabIndex={0}
                          onClick={() => handleOpenSession(s.sessionPath)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              handleOpenSession(s.sessionPath);
                            }
                          }}
                          className={`group relative flex items-center gap-2 rounded-xl px-2.5 py-[6px] text-[13px] cursor-pointer transition-colors ${
                            isActiveSess
                              ? "bg-active text-tx-primary font-medium"
                              : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
                          }`}
                          title={s.name || s.previewText}
                        >
                          {isPinned && <Pin className="w-3 h-3 shrink-0 text-accent" />}
                          <SidebarSessionStatus sessionId={s.sessionId} />
                          <span className="truncate flex-1">
                            {s.name || s.previewText}
                          </span>
                          <span className="text-[11px] text-tx-muted shrink-0 group-hover:hidden">
                            {formatRelativeTime(s.updatedAt, t)}
                          </span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setMenuSessionPath((open) =>
                                open === s.sessionPath ? null : s.sessionPath
                              );
                            }}
                            className="hidden group-hover:inline-flex p-0.5 rounded hover:bg-hover-solid text-tx-tertiary hover:text-tx-primary shrink-0"
                            title={t("sidebar.moreActions")}
                          >
                            <MoreHorizontal className="w-3.5 h-3.5" />
                          </button>

                          {menuSessionPath === s.sessionPath && (
                            <>
                              <div
                                className="fixed inset-0 z-20"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setMenuSessionPath(null);
                                }}
                              />
                              <div
                                className="absolute right-0 top-full z-30 mt-1 w-44 rounded-2xl border-[0.5px] border-bd-strong bg-elevated dsw-shadow-popover p-1.5 text-[12px]"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <button
                                  type="button"
                                  onClick={() => {
                                    pinSession(s.sessionId, !isPinned);
                                    setMenuSessionPath(null);
                                  }}
                                  className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors"
                                >
                                  {isPinned ? (
                                    <PinOff className="w-3.5 h-3.5" />
                                  ) : (
                                    <Pin className="w-3.5 h-3.5" />
                                  )}
                                  <span>{isPinned ? t("sidebar.unpinSession") : t("sidebar.pinSession")}</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleRenameFromMenu(s)}
                                  className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                  <span>{t("sidebar.renameSession")}</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleOpenInApp(s)}
                                  className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors"
                                >
                                  <ExternalLink className="w-3.5 h-3.5" />
                                  <span>{t("sidebar.openInApp")}</span>
                                </button>
                                <div className="my-1 h-[0.5px] bg-bd-subtle" />
                                <button
                                  type="button"
                                  onClick={() => handleArchiveFromMenu(s)}
                                  className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors"
                                >
                                  <Archive className="w-3.5 h-3.5" />
                                  <span>{t("sidebar.archiveSession")}</span>
                                </button>
                              </div>
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Bottom Profile & Settings Footer */}
      <div className="pt-2 px-1 flex items-center justify-between gap-1 shrink-0">
        <button
          type="button"
          onClick={() => openSettings("general")}
          className="flex flex-1 items-center gap-2 rounded-xl px-2 py-1.5 text-[12px] text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors min-w-0"
          title={t("sidebar.settings")}
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent text-white text-[11px] font-semibold">
            π
          </span>
          <span className="truncate">{t("sidebar.localEngine")}</span>
        </button>

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={cycleTheme}
            className="p-1.5 rounded-lg text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors"
            title={`${t("settings.theme")}: ${
              theme === "light"
                ? t("settings.theme.light")
                : theme === "dark"
                ? t("settings.theme.dark")
                : t("settings.theme.system")
            }`}
          >
            <ThemeIcon className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => openSettings("general")}
            className="p-1.5 rounded-lg text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors"
            title={t("sidebar.settings")}
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>
      </div>

      {pendingWorkspaceDelete && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/20 p-4"
          onClick={() => setPendingWorkspaceDelete(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-workspace-title"
            className="w-full max-w-[440px] overflow-hidden rounded-2xl border-[0.5px] border-bd-strong bg-elevated dsw-shadow-popover"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b-[0.5px] border-bd-subtle px-4 py-3">
              <h3 id="delete-workspace-title" className="text-[13px] font-semibold text-tx-primary">
                {t("sidebar.deleteWorkspace")}
              </h3>
              <button
                type="button"
                onClick={() => setPendingWorkspaceDelete(null)}
                className="rounded-lg p-1 text-tx-tertiary hover:bg-hover hover:text-tx-primary"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="px-4 py-5 text-[13px] leading-relaxed text-tx-secondary">
              {t("sidebar.deleteWorkspaceConfirm", { name: pendingWorkspaceDelete.label })}
            </div>
            <div className="flex justify-end gap-2 border-t-[0.5px] border-bd-subtle px-4 py-3">
              <button
                type="button"
                onClick={() => setPendingWorkspaceDelete(null)}
                className="rounded-lg border-[0.5px] border-bd-strong px-3 py-1.5 text-[12px] text-tx-secondary hover:bg-hover"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                onClick={confirmRemoveWorkspace}
                className="rounded-lg bg-danger px-3 py-1.5 text-[12px] font-medium text-white hover:opacity-90"
              >
                {t("common.confirm")}
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
};
