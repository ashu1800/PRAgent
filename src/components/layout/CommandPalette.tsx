import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Cpu,
  FolderOpen,
  Keyboard,
  MessageSquare,
  Moon,
  Plus,
  Puzzle,
  Search,
  Settings,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { DEFAULT_HOTKEYS, useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { usePluginStore } from "@/stores/usePluginStore";
import { pluginCommandSyntax } from "@/lib/plugins";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { filterScopedModels, normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import { filterAndRankPaletteItems, type PaletteCategory, type PaletteMatchItem } from "@/lib/commandPalette";
import { appToast } from "@/lib/toast";
import { getProviderDisplayName } from "@/components/settings/providerConfig";
import { Kbd } from "@/components/ui/Kbd";

interface CommandPaletteEntry extends PaletteMatchItem {
  shortcut?: string;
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
  const setActiveMainView = useAppStore((s) => s.setActiveMainView);
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const recentCwds = useAppStore((s) => s.recentCwds);
  const archivedSessionIds = useAppStore((s) => s.archivedSessionIds);
  const workspaceAliases = useAppStore((s) => s.workspaceAliases);
  const hotkeys = useAppStore((s) => s.hotkeys);
  const overlayPressRef = useRef(false);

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
  const plugins = usePluginStore((s) => s.plugins);

  useEffect(() => {
    if (open) void usePluginStore.getState().ensureLoaded();
  }, [open]);

  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [scrollEdges, setScrollEdges] = useState<{ up: boolean; down: boolean }>({ up: false, down: false });
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const dialogRef = useFocusTrap<HTMLDivElement>(open);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const executingRef = useRef(false);

  const syncScrollEdges = () => {
    const el = listRef.current;
    if (!el) return;
    const up = el.scrollTop > 4;
    const down = el.scrollTop + el.clientHeight < el.scrollHeight - 4;
    setScrollEdges((prev) => (prev.up === up && prev.down === down ? prev : { up, down }));
  };

  useEffect(() => {
    if (!open) return;
    executingRef.current = false;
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

    const isMac =
      typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform ?? "");
    const fmtHotkey = (combo: string) => combo.replace(/\bMod\b/gi, isMac ? "⌘" : "Ctrl");

    if (cwd) {
      entries.push({
        id: "act:new-session",
        category: "action",
        title: t("palette.actionNewSession"),
        shortcut: fmtHotkey(hotkeys.newSession || DEFAULT_HOTKEYS.newSession),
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
        shortcut: "/plan",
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
        shortcut: fmtHotkey(hotkeys.toggleTerminalPane || DEFAULT_HOTKEYS.toggleTerminalPane),
        keywords: "terminal",
        priorityBoost: 15,
        icon: <Terminal className="h-3.5 w-3.5 text-tx-tertiary shrink-0" />,
        run: () => setActiveMainView("terminal"),
      },
      {
        id: "act:settings",
        category: "action",
        title: t("palette.actionOpenSettings"),
        shortcut: fmtHotkey(hotkeys.openSettings || DEFAULT_HOTKEYS.openSettings),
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
        shortcut: fmtHotkey("Mod+/"),
        keywords: "shortcuts hotkeys",
        priorityBoost: 10,
        icon: <Keyboard className="h-3.5 w-3.5 text-tx-tertiary shrink-0" />,
        run: () => setShortcutsOpen(true),
      }
    );

    for (const plugin of plugins) {
      if (!plugin.enabled) continue;
      for (const command of plugin.commands ?? []) {
        const syntax = pluginCommandSyntax(plugin.id, command.id);
        entries.push({
          id: syntax,
          category: "action",
          title: command.title,
          subtitle: plugin.name,
          keywords: syntax,
          icon: <Puzzle className="h-3.5 w-3.5 text-accent shrink-0" aria-hidden="true" />,
          run: async () => {
            const sessionId = useSessionStore.getState().current?.sessionId;
            setActiveMainView("plugins");
            const invocation = await usePluginStore.getState().invoke(plugin.id, command.id, "", {}, sessionId);
            if (!invocation || useSessionStore.getState().current?.sessionId !== sessionId) return;
            if (invocation.result.debugError !== undefined) {
              appToast.error(t("plugins.wb.invokeFailed"));
              return;
            }
            appToast.success(t("plugins.cmdDone", { name: plugin.name, command: command.title }));
          },
        });
      }
    }

    const providers = bundle?.resolvedProviders ?? [];
    const scopedModels = filterScopedModels(
      providers.flatMap((p) => p.models),
      bundle?.effectiveSettings.enabledModels
    );
    const providerNameMap = new Map(providers.map((provider) => [
      provider.id,
      getProviderDisplayName(provider, bundle?.modelsConfig.providers[provider.id]?.name),
    ]));
    for (const m of scopedModels) {
      const providerName = providerNameMap.get(m.provider) ?? m.provider;
      entries.push({
        id: `model:${m.provider}/${m.id}`,
        category: "model",
        title: m.name || m.id,
        subtitle: `${providerName}/${m.id}`,
        keywords: `${providerName} ${m.provider} ${m.id}`,
        icon: <Cpu className="h-3.5 w-3.5 text-tx-tertiary shrink-0" />,
        run: async () => {
          if (!currentSession && cwd) {
            await createNewSession(cwd, m.provider, m.id);
          } else if (currentSession) {
            await setModel(m.provider, m.id);
          } else {
            appToast.error(t("composer.placeholderPickWs"));
            return;
          }
          appToast.success(m.name || m.id);
        },
      });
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
    bundle?.effectiveSettings.enabledModels,
    recentCwds,
    workspaceAliases,
    plugins,
    theme,
    t,
    openSession,
    createNewSession,
    togglePlanMode,
    setActiveMainView,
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

  useEffect(() => {
    if (open && itemRefs.current[selectedIndex]) {
      itemRefs.current[selectedIndex]?.scrollIntoView({ block: "nearest" });
    }
    if (!open) return;
    const id = requestAnimationFrame(syncScrollEdges);
    return () => cancelAnimationFrame(id);
  }, [open, selectedIndex, filtered.length]);

  if (!open) return null;

  const execute = (item?: CommandPaletteEntry) => {
    if (!item || executingRef.current) return;
    executingRef.current = true;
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
      className="pragent-animate-backdrop fixed inset-0 z-[105] flex items-start justify-center bg-black/35 pt-[14vh] px-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        overlayPressRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const startedOnBackdrop = overlayPressRef.current;
        overlayPressRef.current = false;
        if (e.target === e.currentTarget && startedOnBackdrop) {
          setOpen(false);
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("palette.trigger")}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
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
          } else if (e.key === "Enter") {
            e.preventDefault();
            execute(filtered[selectedIndex]);
          }
        }}
        className="pragent-palette-dialog pragent-animate-modal w-full max-w-[560px] overflow-hidden rounded-[var(--ui-radius-dialog)] border border-bd-strong bg-elevated dsw-shadow-popover"
      >
        <div className="pragent-palette-header flex items-center gap-2.5 border-b-[0.5px] border-bd-subtle px-3.5 py-2.5">
          <Search className="h-4 w-4 shrink-0 text-tx-muted" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={true}
            aria-controls="command-palette-list"
            aria-activedescendant={filtered[selectedIndex] ? `palette-item-${filtered[selectedIndex].id}` : undefined}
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
              onClick={() => {
                setQuery("");
                setSelectedIndex(0);
                inputRef.current?.focus();
              }}
              aria-label={t("settings.clearSearch")}
              className="rounded p-0.5 text-tx-muted hover:bg-hover hover:text-tx-primary cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          <Kbd className="hidden sm:inline-flex">Esc</Kbd>
        </div>

        <div
          ref={listRef}
          id="command-palette-list"
          role="listbox"
          onScroll={syncScrollEdges}
          data-scroll-up={scrollEdges.up ? "true" : undefined}
          data-scroll-down={scrollEdges.down ? "true" : undefined}
          className="pragent-scroll-fade-y max-h-[min(56vh,420px)] overflow-y-auto p-1.5"
        >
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
                    ref={(el) => {
                      itemRefs.current[idx] = el;
                    }}
                    id={`palette-item-${item.id}`}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-selected={selected ? "true" : undefined}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => execute(item)}
                    className={`pragent-palette-option relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors cursor-pointer ${
                      selected
                        ? "bg-[color-mix(in_srgb,var(--ui-text-primary)_7.5%,transparent)] text-tx-primary before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[2px] before:rounded-full before:bg-accent"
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
                    {item.shortcut ? (
                      <Kbd className="shrink-0">{item.shortcut}</Kbd>
                    ) : item.subtitle ? (
                      <span
                        className={`max-w-[160px] shrink-0 truncate font-mono text-[11px] ${
                          selected ? "text-tx-secondary" : "text-tx-muted"
                        }`}
                      >
                        {item.subtitle}
                      </span>
                    ) : null}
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
