import { create } from "zustand";
import { api } from "@/lib/tauri";
import type { AppLocale, UiPreferences } from "@/types/ipc";

export type WorkbenchTab = "files" | "changes" | "terminal" | "context";
export type SettingsSection = "general" | "agent" | "models" | "hotkeys" | "mcp" | "archived";

export const DEFAULT_HOTKEYS = {
  togglePlanMode: "Shift+Tab",
  cycleModelForward: "Mod+P",
  cycleModelBackward: "Mod+Shift+P",
  toggleWorkbench: "Mod+B",
  toggleSidebar: "Mod+\\",
  newSession: "Mod+N",
  openTree: "Mod+Shift+T",
  openSettings: "Mod+,",
  compactSession: "Mod+Shift+C",
  abortRun: "Escape",
} as const;

export type HotkeyAction = keyof typeof DEFAULT_HOTKEYS;
export type Palette = "claude" | "dsh";

interface AppStoreState {
  locale: AppLocale;
  theme: "system" | "light" | "dark";
  palette: Palette;
  resolvedTheme: "light" | "dark";
  fontSize: number;
  sidebarCollapsed: boolean;
  mobileDrawerOpen: boolean;
  workbenchOpen: boolean;
  workbenchWidth: number;
  activeWorkbenchTab: WorkbenchTab;
  sessionStatusOpen: boolean;
  groupToolCalls: boolean;
  settingsOpen: boolean;
  settingsSection: SettingsSection;
  treeModalOpen: boolean;
  sessionSearchTrigger: number;
  lastCwd?: string;
  recentCwds: string[];
  hotkeys: Record<string, string>;
  pinnedSessionIds: string[];
  archivedSessionIds: string[];
  workspaceAliases: Record<string, string>;
  hiddenWorkspaces: string[];

  hydrateFromPrefs: (prefs: UiPreferences) => void;
  setLocale: (locale: AppLocale) => void;
  setTheme: (theme: "system" | "light" | "dark") => void;
  setPalette: (palette: Palette) => void;
  setFontSize: (size: number) => void;
  toggleSidebar: () => void;
  setMobileDrawerOpen: (open: boolean) => void;
  setWorkbenchOpen: (open: boolean) => void;
  setWorkbenchWidth: (width: number) => void;
  setActiveWorkbenchTab: (tab: WorkbenchTab) => void;
  setSessionStatusOpen: (open: boolean) => void;
  setGroupToolCalls: (enabled: boolean) => void;
  openSettings: (section?: SettingsSection) => void;
  closeSettings: () => void;
  setTreeModalOpen: (open: boolean) => void;
  triggerSessionSearch: () => void;
  pushRecentCwd: (cwd: string) => void;
  setHotkey: (action: HotkeyAction, combo: string) => void;
  resetHotkeys: () => void;
  pinSession: (sessionId: string, pinned: boolean) => void;
  archiveSession: (sessionId: string) => void;
  unarchiveSession: (sessionId: string) => void;
  removeArchivedSession: (sessionId: string) => void;
  renameWorkspace: (wsKey: string, label: string) => void;
  removeWorkspace: (wsKey: string) => void;
  persistPrefs: () => void;
}

function resolveThemeValue(pref: "system" | "light" | "dark"): "light" | "dark" {
  if (pref === "system") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return pref;
}

function applyDomTheme(pref: "system" | "light" | "dark", fontSize: number): "light" | "dark" {
  const resolved = resolveThemeValue(pref);
  document.documentElement.setAttribute("data-theme", resolved);
  document.documentElement.style.setProperty("--dsw-font-size-base", `${fontSize}px`);
  localStorage.setItem("pragent-theme", pref);
  localStorage.setItem("pragent-font-size", String(fontSize));
  return resolved;
}

function applyDomPalette(palette: Palette): void {
  document.documentElement.setAttribute("data-palette", palette);
  localStorage.setItem("pragent-palette", palette);
}

function normalizePalette(raw: unknown): Palette {
  return raw === "dsh" ? "dsh" : "claude";
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let systemThemeListenerBound = false;

function normalizeCwdCompareKey(raw: string): string {
  const trimmed = raw.trim().replace(/[\\/]+$/, "");
  return trimmed.includes("\\") || /^[A-Za-z]:/.test(trimmed)
    ? trimmed.replace(/\//g, "\\").toLowerCase()
    : trimmed.replace(/\\/g, "/");
}

function initialLocale(): AppLocale {
  const saved = localStorage.getItem("pragent-locale");
  return saved === "en" ? "en" : "zh-CN";
}

function initialTheme(): "system" | "light" | "dark" {
  const saved = localStorage.getItem("pragent-theme");
  return saved === "light" || saved === "dark" ? saved : "system";
}

function initialFontSize(): number {
  const saved = Number(localStorage.getItem("pragent-font-size"));
  return Number.isFinite(saved) && saved >= 12 && saved <= 17 ? saved : 14;
}

export const useAppStore = create<AppStoreState>((set, get) => {
  if (typeof window !== "undefined" && !systemThemeListenerBound) {
    systemThemeListenerBound = true;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onSystemThemeChange = () => {
      if (get().theme === "system") {
        const resolved = applyDomTheme("system", get().fontSize);
        set({ resolvedTheme: resolved });
      }
    };
    mq.addEventListener?.("change", onSystemThemeChange);
  }

  const schedulePersistPrefs = () => {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      get().persistPrefs();
    }, 250);
  };

  return {
  locale: initialLocale(),
  theme: initialTheme(),
  palette: normalizePalette(localStorage.getItem("pragent-palette")),
  resolvedTheme: resolveThemeValue(initialTheme()),
  fontSize: initialFontSize(),
  sidebarCollapsed: false,
  mobileDrawerOpen: false,
  workbenchOpen: false,
  workbenchWidth: 420,
  activeWorkbenchTab: "files",
  sessionStatusOpen: false,
  groupToolCalls: true,
  settingsOpen: false,
  settingsSection: "general",
  treeModalOpen: false,
  sessionSearchTrigger: 0,
  recentCwds: [],
  hotkeys: {},
  pinnedSessionIds: [],
  archivedSessionIds: [],
  workspaceAliases: {},
  hiddenWorkspaces: [],

  hydrateFromPrefs(prefs) {
    const resolved = applyDomTheme(prefs.theme, prefs.fontSize);
    const palette = normalizePalette(prefs.palette);
    applyDomPalette(palette);
    const locale: AppLocale = prefs.locale === "en" ? "en" : "zh-CN";
    localStorage.setItem("pragent-locale", locale);
    document.documentElement.lang = locale;
    set({
      locale,
      theme: prefs.theme,
      palette,
      resolvedTheme: resolved,
      fontSize: prefs.fontSize,
      sidebarCollapsed: prefs.sidebarCollapsed,
      workbenchOpen: prefs.workbenchOpen,
      workbenchWidth: Math.max(320, Math.min(900, prefs.workbenchWidth || 420)),
      activeWorkbenchTab: prefs.activeWorkbenchTab || "files",
      groupToolCalls: prefs.groupToolCalls ?? true,
      lastCwd: prefs.lastCwd,
      recentCwds: prefs.recentCwds || [],
      hotkeys: prefs.hotkeys || {},
      pinnedSessionIds: prefs.pinnedSessionIds || [],
      archivedSessionIds: prefs.archivedSessionIds || [],
      workspaceAliases: prefs.workspaceAliases || {},
      hiddenWorkspaces: prefs.hiddenWorkspaces || [],
    });
  },

  setLocale(locale) {
    localStorage.setItem("pragent-locale", locale);
    document.documentElement.lang = locale;
    set({ locale });
    get().persistPrefs();
  },

  setTheme(theme) {
    const resolved = applyDomTheme(theme, get().fontSize);
    set({ theme, resolvedTheme: resolved });
    get().persistPrefs();
  },

  setPalette(palette) {
    applyDomPalette(palette);
    set({ palette });
    get().persistPrefs();
  },

  setFontSize(fontSize) {
    const clamped = Math.max(12, Math.min(17, fontSize));
    applyDomTheme(get().theme, clamped);
    set({ fontSize: clamped });
    schedulePersistPrefs();
  },

  toggleSidebar() {
    set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed }));
    get().persistPrefs();
  },

  setMobileDrawerOpen(open) {
    set({ mobileDrawerOpen: open });
  },

  setWorkbenchOpen(open) {
    set({ workbenchOpen: open });
    get().persistPrefs();
  },

  setWorkbenchWidth(width) {
    set({ workbenchWidth: Math.max(320, Math.min(900, width)) });
  },

  setActiveWorkbenchTab(tab) {
    set({ activeWorkbenchTab: tab, workbenchOpen: true });
    get().persistPrefs();
  },

  setSessionStatusOpen(open) {
    set({ sessionStatusOpen: open });
  },

  setGroupToolCalls(enabled) {
    set({ groupToolCalls: enabled });
    get().persistPrefs();
  },

  openSettings(section = "general") {
    set({ settingsOpen: true, settingsSection: section });
  },

  closeSettings() {
    set({ settingsOpen: false });
  },

  setTreeModalOpen(open) {
    set({ treeModalOpen: open });
  },

  triggerSessionSearch() {
    set((s) => ({
      sidebarCollapsed: false,
      sessionSearchTrigger: s.sessionSearchTrigger + 1,
    }));
  },

  pushRecentCwd(cwd) {
    const key = normalizeCwdCompareKey(cwd);
    set((s) => {
      const next = [cwd, ...s.recentCwds.filter((c) => normalizeCwdCompareKey(c) !== key)].slice(0, 8);
      return {
        lastCwd: cwd,
        recentCwds: next,
        hiddenWorkspaces: s.hiddenWorkspaces.filter(
          (ws) => normalizeCwdCompareKey(ws) !== key
        ),
      };
    });
    get().persistPrefs();
  },

  setHotkey(action, combo) {
    set((s) => ({
      hotkeys: { ...s.hotkeys, [action]: combo },
    }));
    get().persistPrefs();
  },

  resetHotkeys() {
    set({ hotkeys: {} });
    get().persistPrefs();
  },

  pinSession(sessionId, pinned) {
    set((s) => ({
      pinnedSessionIds: pinned
        ? [sessionId, ...s.pinnedSessionIds.filter((id) => id !== sessionId)]
        : s.pinnedSessionIds.filter((id) => id !== sessionId),
    }));
    get().persistPrefs();
  },

  archiveSession(sessionId) {
    set((s) => ({
      archivedSessionIds: s.archivedSessionIds.includes(sessionId)
        ? s.archivedSessionIds
        : [...s.archivedSessionIds, sessionId],
      pinnedSessionIds: s.pinnedSessionIds.filter((id) => id !== sessionId),
    }));
    get().persistPrefs();
  },

  unarchiveSession(sessionId) {
    set((s) => ({
      archivedSessionIds: s.archivedSessionIds.filter((id) => id !== sessionId),
    }));
    get().persistPrefs();
  },

  removeArchivedSession(sessionId) {
    set((s) => ({
      archivedSessionIds: s.archivedSessionIds.filter((id) => id !== sessionId),
    }));
    get().persistPrefs();
  },

  renameWorkspace(wsKey, label) {
    set((s) => {
      const next = { ...s.workspaceAliases };
      if (label.trim()) {
        next[wsKey] = label.trim();
      } else {
        delete next[wsKey];
      }
      return { workspaceAliases: next };
    });
    get().persistPrefs();
  },

  removeWorkspace(wsKey) {
    set((s) => ({
      hiddenWorkspaces: s.hiddenWorkspaces.includes(wsKey)
        ? s.hiddenWorkspaces
        : [...s.hiddenWorkspaces, wsKey],
    }));
    get().persistPrefs();
  },

  persistPrefs() {
    const s = get();
    api
      .configSaveUiPrefs({
        locale: s.locale,
        theme: s.theme,
        palette: s.palette,
        fontSize: s.fontSize,
        sidebarCollapsed: s.sidebarCollapsed,
        workbenchOpen: s.workbenchOpen,
        workbenchWidth: s.workbenchWidth,
        activeWorkbenchTab: s.activeWorkbenchTab,
        groupToolCalls: s.groupToolCalls,
        lastCwd: s.lastCwd,
        recentCwds: s.recentCwds,
        hotkeys: s.hotkeys,
        pinnedSessionIds: s.pinnedSessionIds,
        archivedSessionIds: s.archivedSessionIds,
        workspaceAliases: s.workspaceAliases,
        hiddenWorkspaces: s.hiddenWorkspaces,
      })
      .catch(() => {});
  },
};
});
