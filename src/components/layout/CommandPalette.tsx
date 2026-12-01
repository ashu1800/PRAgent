import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Cpu,
  FolderOpen,
  Keyboard,
  MessageSquare,
  Moon,
  Plus,
  Search,
  Settings,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import { filterAndRankPaletteItems, type PaletteCategory, type PaletteMatchItem } from "@/lib/commandPalette";
import { appToast } from "@/lib/toast";

interface CommandPaletteEntry extends PaletteMatchItem {
  badge?: string;
  badgeTone?: "warning" | "success" | "accent" | "danger";
  icon: React.ReactNode;
  run: () => void | Promise<void>;
}

const CATEGORY_ORDER: readonly PaletteCategory[] = [
  "session",
  "action",
  "model",
  "workspace",
];

export const CommandPalette: React.FC = () => {
  const open = useAppStore((s) => s.commandPaletteOpen);
  const setOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const openSettings = useAppStore((s) => s.openSettings);
  const setShortcutsOpen = useAppStore((s) => s.setShortcutsOpen);
  const setActiveWorkbenchTab = useAppStore((s) => s.setActiveWorkbenchTab);
  const setWorkbenchOpen = useAppStore((s) => s.setWorkbenchOpen);
  const workbenchOpen = useAppStore((s) => s.workbenchOpen);
  const activeWorkbenchTab = useAppStore((s) => s.activeWorkbenchTab);
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const recentCwds = useAppStore((s) => s.recentCwds);
  const archivedSessionIds = useAppStore((s) => s.archivedSessionIds);
  const workspaceAliases = useAppStore((s) => s.workspaceAliases);

  const sessions = useSessionStore((s) => s.sessions);
  const unreadCounts = useSessionStore((s) => s.unreadCounts);
  const runStates = useSessionStore((s) => s.runStates);
  const activeRunSessionIds = useSessionStore((s) => s.activeRunSessionIds);
  const currentSession = useSessionStore((s) => s.current);
  const openSession = useSessionStore((s) => s.openSession);
  const createNewSession = useSessionStore((s) => s.createNewSession);
  const togglePlanMode = useSessionStore((s) => s.togglePlanMode);
  const setModel = useSessionStore((s) => s.setModel);

  const cwd = useWorkspaceStore((s) => s.projectCwd);
  const bundle = useConfigStore((s) => s.bundle);

  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useFocusTrap<HTMLDivElement>(open);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelectedIndex(0);
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [open]);

  const allEntries = useMemo<CommandPaletteEntry[]>(() => {
    const entries: CommandPaletteEntry[] = [];
    const archived = new Set(archivedSessionIds);

    for (const s of sessions) {
      if (archived.has(s.sessionId)) continue;
      const rs = runStates[s.sessionId];
      const unread = unreadCounts[s.sessionId] ?? 0;
      const isRunning = Boolean(activeRunSessionIds[s.sessionId] || rs?.isRunning);
      const hasQuestion = Boolean(rs?.pendingUserQuestion);
      const hasError = Boolean(rs?.lastError || rs?.lastRunStatus === "error");

      let badge: string | undefined;
      let badgeTone: CommandPaletteEntry["badgeTone"];
      let priorityBoost = 0;

      if (hasQuestion) {
        badge = t("sidebar.sessionQuestionHint");
        badgeTone = "warning";
        priorityBoost = 500;
      } else if (unread > 0 && rs?.lastRunStatus !== "aborted") {
        badge = t("sidebar.sessionCompletedHint");
        badgeTone = hasError ? "danger" : "success";
        priorityBoost = 350;
      } else if (isRunning) {
        badge = t("tool.status.running");
        badgeTone = "accent";
        priorityBoost = 250;
      } else if (currentSession?.sessionId === s.sessionId) {
        priorityBoost = 100;
      }

      const wsName = (s.projectCwd ?? s.cwd).split(/[\\/]/).filter(Boolean).pop() || s.cwd;
      entries.push({
        id: `sess:${s.sessionPath}`,
        category: "session",
        title: s.name || s.previewText || t("header.untitledSession"),
        subtitle: wsName,
        keywords: `${s.cwd} ${s.previewText}`,
        priorityBoost,
        badge,
        badgeTone,
        icon: <MessageSquare className="h-3.5 w-3.5 text-tx-tertiary shrink-0" />,
        run: async () => {
          await openSession(s.sessionPath);
        },
      });
    }

    if (cwd) {
      entries.push({
        id: "act:new-session",
        category: "action",
        title: t("palette.actionNewSession"),
        subtitle: "Ctrl+N",
        keywords: "new session",
        priorityBoost: 20,
        icon: <Plus className="h-3.5 w-3.5 text-accent shrink-0" />,
        run: async () => {
          await createNewSession(cwd);
        },
      });
    }

    if (currentSession) {
      entries.push({
        id: "act:plan-mode",
        category: "action",
        title: t("palette.actionTogglePlan"),
        subtitle: "/plan",
        keywords: "plan mode",
        priorityBoost: 18,
        icon: <Sparkles className="h-3.5 w-3.5 text-warning shrink-0" />,
        run: async () => {
          const next = await togglePlanMode();
          appToast.info(t(next ? "plan.enabledNotice" : "plan.disabledNotice"));
        },
      });
    }

    entries.push(
      {
        id: "act:terminal",
        category: "action",
        title: t("palette.actionToggleTerminal"),
        subtitle: "Ctrl+`",
        keywords: "terminal workbench",
        priorityBoost: 15,
        icon: <Terminal className="h-3.5 w-3.5 text-tx-tertiary shrink-0" />,
        run: () => {
          if (workbenchOpen && activeWorkbenchTab === "terminal") {
            setWorkbenchOpen(false);
          } else {
            setActiveWorkbenchTab("terminal");
          }
        },
      },
      {
        id: "act:settings",
        category: "action",
        title: t("palette.actionOpenSettings"),
        subtitle: "Ctrl+,",
        keywords: "settings preferences",
        priorityBoost: 14,
        icon: <Settings className="h-3.5 w-3.5 text-tx-tertiary shrink-0" />,
        run: () => openSettings("general"),
      },
      {
        id: "act:theme",
        category: "action",
        title: t("palette.actionToggleTheme"),
        keywords: "theme light dark system",
        priorityBoost: 12,
        icon: <Moon className="h-3.5 w-3.5 text-tx-tertiary shrink-0" />,
        run: () => {
          const next = theme === "system" ? "light" : theme === "light" ? "dark" : "system";
          setTheme(next);
        },
      },
      {
        id: "act:shortcuts",
        category: "action",
        title: t("palette.actionShortcuts"),
        subtitle: "Ctrl+/",
        keywords: "shortcuts hotkeys",
        priorityBoost: 10,
        icon: <Keyboard className="h-3.5 w-3.5 text-tx-tertiary shrink-0" />,
        run: () => setShortcutsOpen(true),
      }
    );

    const providers = bundle?.resolvedProviders ?? [];
    for (const p of providers) {
      for (const m of p.models) {
        entries.push({
          id: `model:${p.id}/${m.id}`,
          category: "model",
          title: m.name || m.id,
          subtitle: `${p.id}/${m.id}`,
          keywords: `${p.name} ${p.id} ${m.id}`,
          icon: <Cpu className="h-3.5 w-3.5 text-tx-tertiary shrink-0" />,
          run: async () => {
            if (!currentSession && cwd) {
              await createNewSession(cwd, p.id, m.id);
            } else if (currentSession) {
              await setModel(p.id, m.id);
            }
            appToast.success(m.name || m.id);
          },
        });
      }
    }

    const seenWs = new Set<string>();
    for (const path of recentCwds) {
      const key = normalizeWorkspacePathKey(path);
      if (!key || seenWs.has(key)) continue;
      seenWs.add(key);
      const alias = workspaceAliases[key];
      const baseName = path.split(/[\\/]/).filter(Boolean).pop() || path;
      entries.push({
        id: `ws:${key}`,
        category: "workspace",
        title: alias || baseName,
        subtitle: path,
        keywords: path,
        icon: <FolderOpen className="h-3.5 w-3.5 text-accent shrink-0" />,
        run: async () => {
          await createNewSession(path);
        },
      });
    }

    return entries;
  }, [
    archivedSessionIds,
    sessions,
    runStates,
    unreadCounts,
    activeRunSessionIds,
    currentSession,
    cwd,
    bundle?.resolvedProviders,
    recentCwds,
    workspaceAliases,
    workbenchOpen,
    activeWorkbenchTab,
    theme,
    t,
    openSession,
    createNewSession,
    togglePlanMode,
    setWorkbenchOpen,
    setActiveWorkbenchTab,
    openSettings,
    setTheme,
    setShortcutsOpen,
    setModel,
  ]);

  const filtered = useMemo(() => {
    const ranked = filterAndRankPaletteItems(allEntries, query, 36);
    if (query.trim()) return ranked;
    // When idle without query, group cleanly by category priority while keeping top attention sessions first
    const byCat = new Map<PaletteCategory, CommandPaletteEntry[]>();
    for (const cat of CATEGORY_ORDER) byCat.set(cat, []);
    for (const item of ranked) {
      byCat.get(item.category)?.push(item);
    }
    return CATEGORY_ORDER.flatMap((cat) => (byCat.get(cat) ?? []).slice(0, cat === "session" ? 8 : 5));
  }, [allEntries, query]);

  useEffect(() => {
    setSelectedIndex((prev) => (filtered.length === 0 ? 0 : Math.min(prev, filtered.length - 1)));
  }, [filtered.length]);

  if (!open) return null;

  const execute = (item?: CommandPaletteEntry) => {
    if (!item) return;
    setOpen(false);
    void Promise.resolve(item.run()).catch((err) => {
      appToast.error(String(err));
    });
  };

  const categoryLabel = (cat: PaletteCategory) => {
    switch (cat) {
      case "session":
        return t("palette.groupSessions");
      case "workspace":
        return t("palette.groupWorkspaces");
      case "model":
        return t("palette.groupModels");
      case "action":
        return t("palette.groupActions");
    }
  };

  return (
    <div
      className="pragent-animate-backdrop fixed inset-0 z-[105] flex items-start justify-center bg-black/35 pt-[14vh] px-4 backdrop-blur-[1px]"
      onClick={() => setOpen(false)}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("palette.trigger")}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            if (filtered.length > 0) setSelectedIndex((i) => (i + 1) % filtered.length);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            if (filtered.length > 0) setSelectedIndex((i) => (i - 1 + filtered.length) % filtered.length);
          } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            execute(filtered[selectedIndex]);
          }
        }}
        className="pragent-animate-modal w-full max-w-[560px] overflow-hidden rounded-[var(--ui-radius-dialog)] border border-bd-strong bg-elevated dsw-shadow-popover"
      >
        <div className="flex items-center gap-2.5 border-b-[0.5px] border-bd-subtle px-3.5 py-2.5">
          <Search className="h-4 w-4 shrink-0 text-tx-muted" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            placeholder={t("palette.placeholder")}
            className="w-full bg-transparent text-[13.5px] text-tx-primary placeholder:text-tx-muted focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label={t("settings.clearSearch")}
              className="rounded p-0.5 text-tx-muted hover:bg-hover hover:text-tx-primary cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          <kbd className="hidden sm:inline-block rounded border border-bd-subtle bg-surface px-1.5 py-0.5 font-mono text-[10px] text-tx-muted">
            Esc
          </kbd>
        </div>

        <div className="max-h-[min(56vh,420px)] overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-tx-muted">
              {t("palette.empty")}
            </div>
          ) : (
            filtered.map((item, idx) => {
              const showGroupHeader =
                !query.trim() && (idx === 0 || filtered[idx - 1].category !== item.category);
              const selected = idx === selectedIndex;
              return (
                <React.Fragment key={item.id}>
                  {showGroupHeader && (
                    <div className="px-2.5 pt-2 pb-1 text-[10.5px] font-medium text-tx-muted">
                      {categoryLabel(item.category)}
                    </div>
                  )}
                  <button
                    type="button"
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => execute(item)}
                    className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors cursor-pointer ${
                      selected
                        ? "bg-active text-tx-primary"
                        : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
                    }`}
                  >
                    {item.icon}
                    <span className="min-w-0 flex-1 truncate font-medium">{item.title}</span>
                    {item.badge && (
                      <span
                        className={`shrink-0 rounded-[4px] px-1.5 py-[1px] text-[10px] font-medium ${
                          item.badgeTone === "warning"
                            ? "bg-warning/15 text-warning"
                            : item.badgeTone === "success"
                              ? "bg-success/15 text-success"
                              : item.badgeTone === "danger"
                                ? "bg-danger-bg text-danger"
                                : "bg-accent-subtle text-accent"
                        }`}
                      >
                        {item.badge}
                      </span>
                    )}
                    {item.subtitle && (
                      <span className="max-w-[160px] shrink-0 truncate font-mono text-[11px] text-tx-muted">
                        {item.subtitle}
                      </span>
                    )}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
