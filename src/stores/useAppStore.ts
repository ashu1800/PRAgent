import { create } from "zustand";
import { api } from "@/lib/tauri";
import { normalizeWorkspaceOrderList } from "@/lib/agentHelpers";
import {
  applyDomExperiencePrefs,
  loadExperiencePrefs,
  saveExperiencePrefs,
  type ExperiencePrefs,
} from "@/lib/experiencePrefs";
import type { AppLocale, ThinkingLevel, UiPreferences } from "@/types/ipc";

export type WorkbenchTab = "files" | "changes" | "terminal" | "plan" | "tasks" | "context" | "rules";
export type SettingsSection =
  | "general"
  | "agent"
  | "timeline"
  | "models"
  | "usage"
  | "instructions"
  | "skills"
  | "hotkeys"
  | "mcp"
  | "archived";

export const SIDEBAR_WIDTH_DEFAULT = 288;
export const SIDEBAR_WIDTH_MIN = 216;
export const SIDEBAR_WIDTH_MAX = 420;

export const DEFAULT_HOTKEYS = {
  togglePlanMode: "Shift+Tab",
  cycleModelForward: "Mod+P",
  cycleModelBackward: "Mod+Shift+P",
  toggleWorkbench: "Mod+\\",
  toggleDiffPane: "Mod+Shift+D",
  toggleTerminalPane: "Mod+`",
  toggleTranscriptView: "Mod+O",
  toggleSidebar: "Mod+B",
  newSession: "Mod+N",
  openTree: "Mod+Shift+T",
  openSettings: "Mod+,",
  compactSession: "Mod+Shift+C",
  abortRun: "Escape",
} as const;

export type HotkeyAction = keyof typeof DEFAULT_HOTKEYS;

interface AppStoreState {
  locale: AppLocale;
  theme: "system" | "light" | "dark";
  resolvedTheme: "light" | "dark";
  fontSize: number;
  preferLocalAnthropicFonts: boolean;
  fontFamilySans: string;
  fontFamilyMono: string;
  motionMode: "system" | "reduced";
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  mobileDrawerOpen: boolean;
  workbenchOpen: boolean;
  workbenchWidth: number;
  activeWorkbenchTab: WorkbenchTab;
  sessionStatusOpen: boolean;
  /** Runtime layout fit flag: false when the center canvas cannot fit SessionPanel alongside chat. */
  sessionPanelFits: boolean;
  transcriptExpanded: boolean;
  groupToolCalls: boolean;
  settingsOpen: boolean;
  settingsSection: SettingsSection;
  shortcutsOpen: boolean;
  commandPaletteOpen: boolean;
  treeModalOpen: boolean;
  sessionSearchTrigger: number;
  sessionSearchTarget: { sessionId: string; entryId: string } | null;
  sessionHistory: string[];
  sessionHistoryIndex: number;
  pendingHistoryPath: string | null;
  lastCwd?: string;
  recentCwds: string[];
  hotkeys: Record<string, string>;
  pinnedSessionIds: string[];
  archivedSessionIds: string[];
  workspaceAliases: Record<string, string>;
  workspaceOrder: string[];
  hiddenWorkspaces: string[];
  lastProvider?: string;
  lastModelId?: string;
  lastThinkingLevel?: ThinkingLevel;
  autoCheckUpdates: boolean;
  enableContextMenu: boolean;
  systemNotifications: boolean;
  experience: ExperiencePrefs;

  hydrateFromPrefs: (prefs: UiPreferences) => void;
  setExperiencePrefs: (patch: Partial<ExperiencePrefs>) => void;
  setLocale: (locale: AppLocale) => void;
  setTheme: (theme: "system" | "light" | "dark") => void;
  setFontSize: (size: number) => void;
  setPreferLocalAnthropicFonts: (enabled: boolean) => void;
  setFontFamilySans: (family: string) => void;
  setFontFamilyMono: (family: string) => void;
  setMotionMode: (mode: "system" | "reduced") => void;
  toggleSidebar: () => void;
  setSidebarWidth: (width: number) => void;
  setMobileDrawerOpen: (open: boolean) => void;
  setWorkbenchOpen: (open: boolean) => void;
  setWorkbenchWidth: (width: number) => void;
  setActiveWorkbenchTab: (tab: WorkbenchTab) => void;
  setSessionStatusOpen: (open: boolean) => void;
  setSessionPanelFits: (fits: boolean) => void;
  toggleTranscriptExpanded: () => void;
  setGroupToolCalls: (enabled: boolean) => void;
  openSettings: (section?: SettingsSection) => void;
  closeSettings: () => void;
  /** Raised by a settings panel while it holds unsaved edits; blocks close/tab-switch until confirmed. */
  settingsDirty: boolean;
  setSettingsDirty: (dirty: boolean) => void;
  /**
   * Injected by SettingsModal (keeps the store free of UI imports): resolves true when the user
   * agrees to discard dirty edits. `null` means "no guard" → close immediately.
   */
  settingsCloseGuard: (() => Promise<boolean>) | null;
  setSettingsCloseGuard: (guard: (() => Promise<boolean>) | null) => void;
  setShortcutsOpen: (open: boolean) => void;
  toggleShortcuts: () => void;
  setCommandPaletteOpen: (open: boolean) => void;
  toggleCommandPalette: () => void;
  setTreeModalOpen: (open: boolean) => void;
  triggerSessionSearch: () => void;
  recordSessionVisit: (sessionPath: string) => void;
  navigateSessionHistory: (delta: -1 | 1) => string | null;
  pushRecentCwd: (cwd: string) => void;
  setHotkey: (action: HotkeyAction, combo: string) => void;
  resetHotkeys: () => void;
  pinSession: (sessionId: string, pinned: boolean) => void;
  archiveSession: (sessionId: string) => void;
  unarchiveSession: (sessionId: string) => void;
  removeArchivedSession: (sessionId: string) => void;
  renameWorkspace: (wsKey: string, label: string) => void;
  setWorkspaceOrder: (order: string[]) => void;
  removeWorkspace: (wsKey: string) => void;
  setLastModelChoice: (provider?: string, modelId?: string, thinkingLevel?: ThinkingLevel) => void;
  setAutoCheckUpdates: (enabled: boolean) => void;
  setEnableContextMenu: (enabled: boolean) => void;
  setSystemNotifications: (enabled: boolean) => void;
  persistPrefs: () => void;
}

// Last-resort copy of tokens.css --ui-font-fallback-* (read at runtime below); keep the mono stack monospace-only.
const FALLBACK_FONT_SANS =
  '"Claude Style Inter", "Claude Style Symbols", "Noto Sans SC", "Source Han Sans SC", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif';
const FALLBACK_FONT_SERIF =
  '"Claude Style Noto Serif", "Noto Serif SC", "Claude Style Symbols", "Noto Sans SC", "Source Han Sans SC", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", Georgia, serif';
const FALLBACK_FONT_MONO =
  '"JetBrains Mono", ui-monospace, "SF Mono", "Fira Code", "Cascadia Mono", Consolas, Menlo, "Source Han Sans SC", "Noto Sans SC", "Microsoft YaHei", monospace';

function readCssFontFallback(name: string, hardCoded: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || hardCoded;
}

export function buildFontStack(
  custom: string,
  localFont: string | null,
  fallback: string
): string {
  const parts: string[] = [];
  const trimmed = custom.trim().replace(/[;{}]/g, "");
  if (trimmed) parts.push(trimmed);
  if (localFont) parts.push(`"${localFont}"`);
  parts.push(fallback);
  return parts.join(", ");
}

function applyDomFonts(
  preferLocal: boolean,
  customSans: string,
  customMono: string
): void {
  if (typeof document !== "undefined") {
    const root = document.documentElement.style;
    root.setProperty(
      "--ui-font-sans",
      buildFontStack(
        customSans,
        preferLocal ? "Anthropic Sans Web Text" : null,
        readCssFontFallback("--ui-font-fallback-sans", FALLBACK_FONT_SANS)
      )
    );
    const serifStack = buildFontStack(
      "",
      preferLocal ? "Anthropic Serif Web Text" : null,
      readCssFontFallback("--ui-font-fallback-serif", FALLBACK_FONT_SERIF)
    );
    root.setProperty("--ui-font-serif", serifStack);
    root.setProperty("--ui-font-prose", serifStack);
    root.setProperty(
      "--ui-font-mono",
      buildFontStack(
        customMono,
        preferLocal ? "Anthropic Mono Variable" : null,
        readCssFontFallback("--ui-font-fallback-mono", FALLBACK_FONT_MONO)
      )
    );
  }
  if (typeof localStorage !== "undefined") {
    localStorage.setItem("pragent-prefer-local-fonts", preferLocal ? "1" : "0");
    localStorage.setItem("pragent-font-sans", customSans);
    localStorage.setItem("pragent-font-mono", customMono);
  }
}

function initialPreferLocalFonts(): boolean {
  if (typeof localStorage === "undefined") return true;
  return localStorage.getItem("pragent-prefer-local-fonts") !== "0";
}

function initialFontSans(): string {
  return typeof localStorage !== "undefined" ? localStorage.getItem("pragent-font-sans") || "" : "";
}

function initialFontMono(): string {
  return typeof localStorage !== "undefined" ? localStorage.getItem("pragent-font-mono") || "" : "";
}

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function systemPrefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(REDUCED_MOTION_QUERY).matches
    : false;
}

/**
 * `mode` is the user's preference ("system" follows the OS, "reduced" forces it off). The
 * `data-motion` attribute carries the resolved value so the existing CSS rules keep working:
 * "system" + OS reduce → "reduced", otherwise "full".
 */
function applyDomMotion(mode: "system" | "reduced"): "system" | "reduced" {
  const normalized: "system" | "reduced" = mode === "reduced" ? "reduced" : "system";
  if (typeof document !== "undefined") {
    const resolved = normalized === "reduced" || systemPrefersReducedMotion() ? "reduced" : "full";
    document.documentElement.setAttribute("data-motion", resolved);
  }
  if (typeof localStorage !== "undefined") {
    localStorage.setItem("pragent-motion", normalized);
  }
  return normalized;
}

function initialMotionMode(): "system" | "reduced" {
  const saved = typeof localStorage !== "undefined" ? localStorage.getItem("pragent-motion") : null;
  return applyDomMotion(saved === "reduced" ? "reduced" : "system");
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

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let systemThemeListenerBound = false;

function normalizeCwdCompareKey(raw: string): string {
  const trimmed = raw.trim().replace(/[\\/]+$/, "");
  return trimmed.includes("\\") || /^[A-Za-z]:/.test(trimmed)
    ? trimmed.replace(/\//g, "\\").toLowerCase()
    : trimmed.replace(/\\/g, "/");
}

function clampSidebarWidth(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return SIDEBAR_WIDTH_DEFAULT;
  return Math.max(SIDEBAR_WIDTH_MIN, Math.min(SIDEBAR_WIDTH_MAX, Math.round(n)));
}

function applyDomSidebarWidth(width: unknown): number {
  const clamped = clampSidebarWidth(width);
  if (typeof document !== "undefined") {
    document.documentElement.style.setProperty("--ui-sidebar-w", `${clamped}px`);
  }
  if (typeof localStorage !== "undefined") {
    localStorage.setItem("pragent-sidebar-width", String(clamped));
  }
  return clamped;
}

function initialSidebarWidth(): number {
  const saved = typeof localStorage !== "undefined" ? localStorage.getItem("pragent-sidebar-width") : null;
  return applyDomSidebarWidth(saved);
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

  // Mirror the theme listener above: re-resolve `data-motion` when the OS flips reduced-motion.
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    const motionMq = window.matchMedia(REDUCED_MOTION_QUERY);
    motionMq.addEventListener?.("change", () => applyDomMotion(get().motionMode));
  }

  const schedulePersistPrefs = () => {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      persistTimer = null;
      get().persistPrefs();
    }, 250);
  };

  // Debounced prefs (font size / sidebar width drags) would otherwise be lost if the window
  // closes within 250ms. The invoke is fire-and-forget; Tauri serialises it before teardown.
  if (typeof window !== "undefined") {
    window.addEventListener("beforeunload", () => {
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = null;
        void get().persistPrefs();
      }
    });
  }

  return {
  locale: initialLocale(),
  theme: initialTheme(),
  resolvedTheme: resolveThemeValue(initialTheme()),
  fontSize: initialFontSize(),
  preferLocalAnthropicFonts: (() => {
    const pref = initialPreferLocalFonts();
    applyDomFonts(pref, initialFontSans(), initialFontMono());
    return pref;
  })(),
  fontFamilySans: initialFontSans(),
  fontFamilyMono: initialFontMono(),
  motionMode: initialMotionMode(),
  sidebarCollapsed: false,
  sidebarWidth: initialSidebarWidth(),
  mobileDrawerOpen: false,
  workbenchOpen: false,
  workbenchWidth: 420,
  activeWorkbenchTab: "files",
  sessionStatusOpen: true,
  sessionPanelFits: true,
  transcriptExpanded: false,
  groupToolCalls: true,
  settingsOpen: false,
  settingsSection: "general",
  settingsDirty: false,
  settingsCloseGuard: null,
  shortcutsOpen: false,
  commandPaletteOpen: false,
  treeModalOpen: false,
  sessionSearchTrigger: 0,
  sessionSearchTarget: null,
  sessionHistory: [],
  sessionHistoryIndex: -1,
  pendingHistoryPath: null,
  recentCwds: [],
  hotkeys: {},
  pinnedSessionIds: [],
  archivedSessionIds: [],
  workspaceAliases: {},
  workspaceOrder: [],
  hiddenWorkspaces: [],
  lastProvider: undefined,
  lastModelId: undefined,
  lastThinkingLevel: undefined,
  autoCheckUpdates: true,
  enableContextMenu: false,
  systemNotifications: true,
  experience: (() => {
    const prefs = loadExperiencePrefs();
    applyDomExperiencePrefs(prefs);
    return prefs;
  })(),

  setExperiencePrefs(patch) {
    const next = { ...get().experience, ...patch };
    applyDomExperiencePrefs(next);
    saveExperiencePrefs(next);
    set({ experience: next });
  },

  hydrateFromPrefs(prefs) {
    const resolved = applyDomTheme(prefs.theme, prefs.fontSize);
    const sidebarWidth = applyDomSidebarWidth(prefs.sidebarWidth);
    const preferLocalAnthropicFonts = prefs.preferLocalAnthropicFonts ?? true;
    const fontFamilySans = prefs.fontFamilySans ?? "";
    const fontFamilyMono = prefs.fontFamilyMono ?? "";
    applyDomFonts(preferLocalAnthropicFonts, fontFamilySans, fontFamilyMono);
    const motionMode = applyDomMotion(prefs.motionMode === "reduced" ? "reduced" : "system");
    const locale: AppLocale = prefs.locale === "en" ? "en" : "zh-CN";
    localStorage.setItem("pragent-locale", locale);
    document.documentElement.lang = locale;
    const validThinking = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    const lastThinkingLevel =
      prefs.lastThinkingLevel && validThinking.has(prefs.lastThinkingLevel)
        ? prefs.lastThinkingLevel
        : undefined;
    set({
      locale,
      theme: prefs.theme,
      resolvedTheme: resolved,
      fontSize: prefs.fontSize,
      preferLocalAnthropicFonts,
      fontFamilySans,
      fontFamilyMono,
      motionMode,
      sidebarCollapsed: prefs.sidebarCollapsed,
      sidebarWidth,
      workbenchOpen: prefs.workbenchOpen,
      workbenchWidth: Math.max(320, Math.min(900, prefs.workbenchWidth || 420)),
      activeWorkbenchTab: prefs.activeWorkbenchTab || "files",
      sessionStatusOpen: prefs.sessionStatusOpen ?? true,
      groupToolCalls: prefs.groupToolCalls ?? true,
      lastCwd: prefs.lastCwd,
      recentCwds: prefs.recentCwds || [],
      hotkeys: prefs.hotkeys || {},
      pinnedSessionIds: prefs.pinnedSessionIds || [],
      archivedSessionIds: prefs.archivedSessionIds || [],
      workspaceAliases: prefs.workspaceAliases || {},
      workspaceOrder: normalizeWorkspaceOrderList(prefs.workspaceOrder || []),
      hiddenWorkspaces: prefs.hiddenWorkspaces || [],
      lastProvider: prefs.lastProvider || undefined,
      lastModelId: prefs.lastModelId || undefined,
      lastThinkingLevel,
      autoCheckUpdates: prefs.autoCheckUpdates ?? true,
      enableContextMenu: prefs.enableContextMenu ?? false,
      systemNotifications: prefs.systemNotifications ?? true,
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

  setFontSize(fontSize) {
    const clamped = Math.max(12, Math.min(17, fontSize));
    applyDomTheme(get().theme, clamped);
    set({ fontSize: clamped });
    schedulePersistPrefs();
  },

  setPreferLocalAnthropicFonts(enabled) {
    const s = get();
    applyDomFonts(enabled, s.fontFamilySans, s.fontFamilyMono);
    set({ preferLocalAnthropicFonts: enabled });
    get().persistPrefs();
  },

  setFontFamilySans(family) {
    const s = get();
    applyDomFonts(s.preferLocalAnthropicFonts, family, s.fontFamilyMono);
    set({ fontFamilySans: family });
    schedulePersistPrefs();
  },

  setFontFamilyMono(family) {
    const s = get();
    applyDomFonts(s.preferLocalAnthropicFonts, s.fontFamilySans, family);
    set({ fontFamilyMono: family });
    schedulePersistPrefs();
  },

  setMotionMode(mode) {
    const motionMode = applyDomMotion(mode);
    set({ motionMode });
    get().persistPrefs();
  },

  toggleSidebar() {
    set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed }));
    get().persistPrefs();
  },

  setSidebarWidth(width) {
    const sidebarWidth = applyDomSidebarWidth(width);
    set({ sidebarWidth });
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
    get().persistPrefs();
  },

  setSessionPanelFits(fits) {
    if (get().sessionPanelFits !== fits) {
      set({ sessionPanelFits: fits });
    }
  },

  toggleTranscriptExpanded() {
    set((s) => ({ transcriptExpanded: !s.transcriptExpanded }));
  },

  setGroupToolCalls(enabled) {
    set({ groupToolCalls: enabled });
    get().persistPrefs();
  },

  async openSettings(section = "general") {
    // Switching tabs while open unmounts the current panel; honour the dirty guard first.
    if (get().settingsOpen && get().settingsDirty) {
      const guard = get().settingsCloseGuard;
      if (guard && !(await guard())) return;
      set({ settingsDirty: false });
    }
    set({ settingsOpen: true, settingsSection: section });
  },

  async closeSettings() {
    if (get().settingsDirty) {
      const guard = get().settingsCloseGuard;
      if (guard && !(await guard())) return;
    }
    set({ settingsOpen: false, settingsDirty: false });
  },

  setSettingsDirty(dirty) {
    if (get().settingsDirty !== dirty) set({ settingsDirty: dirty });
  },

  setSettingsCloseGuard(guard) {
    set({ settingsCloseGuard: guard });
  },

  setShortcutsOpen(open) {
    set({ shortcutsOpen: open });
  },

  toggleShortcuts() {
    set((s) => ({ shortcutsOpen: !s.shortcutsOpen }));
  },

  setCommandPaletteOpen(open) {
    set({ commandPaletteOpen: open });
  },

  toggleCommandPalette() {
    set((s) => ({ commandPaletteOpen: !s.commandPaletteOpen }));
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

  recordSessionVisit(sessionPath) {
    if (!sessionPath) return;
    const s = get();
    if (s.pendingHistoryPath === sessionPath) {
      set({ pendingHistoryPath: null });
      return;
    }
    if (s.sessionHistory[s.sessionHistoryIndex] === sessionPath) {
      return;
    }
    const next = [...s.sessionHistory.slice(0, s.sessionHistoryIndex + 1), sessionPath].slice(-50);
    set({
      sessionHistory: next,
      sessionHistoryIndex: next.length - 1,
      pendingHistoryPath: null,
    });
  },

  navigateSessionHistory(delta) {
    const s = get();
    const nextIdx = s.sessionHistoryIndex + delta;
    if (nextIdx < 0 || nextIdx >= s.sessionHistory.length) return null;
    const target = s.sessionHistory[nextIdx];
    set({
      sessionHistoryIndex: nextIdx,
      pendingHistoryPath: target,
    });
    return target;
  },

  pushRecentCwd(cwd) {
    const key = normalizeCwdCompareKey(cwd);
    set((s) => {
      const next = [cwd, ...s.recentCwds.filter((c) => normalizeCwdCompareKey(c) !== key)].slice(0, 8);
      const normalizedOrder = normalizeWorkspaceOrderList(s.workspaceOrder);
      const nextOrder =
        key && !normalizedOrder.includes(key)
          ? [...normalizedOrder, key]
          : normalizedOrder;
      return {
        lastCwd: cwd,
        recentCwds: next,
        workspaceOrder: nextOrder,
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

  setWorkspaceOrder(order) {
    const normalized = normalizeWorkspaceOrderList(order);
    const prev = get().workspaceOrder;
    if (
      normalized.length === prev.length &&
      normalized.every((k, idx) => prev[idx] === k)
    ) {
      return;
    }
    set({ workspaceOrder: normalized });
    get().persistPrefs();
  },

  removeWorkspace(wsKey) {
    const normKey = normalizeCwdCompareKey(wsKey);
    set((s) => ({
      workspaceOrder: s.workspaceOrder.filter((k) => k !== normKey),
      hiddenWorkspaces: s.hiddenWorkspaces.includes(wsKey)
        ? s.hiddenWorkspaces
        : [...s.hiddenWorkspaces, wsKey],
    }));
    get().persistPrefs();
  },

  setLastModelChoice(provider, modelId, thinkingLevel) {
    const s = get();
    const nextProvider = provider?.trim() || s.lastProvider;
    const nextModelId = modelId?.trim() || s.lastModelId;
    const nextThinking = thinkingLevel ?? s.lastThinkingLevel;
    if (
      nextProvider === s.lastProvider &&
      nextModelId === s.lastModelId &&
      nextThinking === s.lastThinkingLevel
    ) {
      return;
    }
    set({
      lastProvider: nextProvider,
      lastModelId: nextModelId,
      lastThinkingLevel: nextThinking,
    });
    get().persistPrefs();
  },

  setAutoCheckUpdates(enabled) {
    set({ autoCheckUpdates: enabled });
    get().persistPrefs();
  },

  setEnableContextMenu(enabled) {
    set({ enableContextMenu: enabled });
    get().persistPrefs();
  },

  setSystemNotifications(enabled) {
    set({ systemNotifications: enabled });
    get().persistPrefs();
  },

  persistPrefs() {
    const s = get();
    api
      .configSaveUiPrefs({
        locale: s.locale,
        theme: s.theme,
        fontSize: s.fontSize,
        preferLocalAnthropicFonts: s.preferLocalAnthropicFonts,
        fontFamilySans: s.fontFamilySans,
        fontFamilyMono: s.fontFamilyMono,
        motionMode: s.motionMode,
        sidebarCollapsed: s.sidebarCollapsed,
        sidebarWidth: s.sidebarWidth,
        workbenchOpen: s.workbenchOpen,
        workbenchWidth: s.workbenchWidth,
        activeWorkbenchTab: s.activeWorkbenchTab,
        sessionStatusOpen: s.sessionStatusOpen,
        groupToolCalls: s.groupToolCalls,
        lastCwd: s.lastCwd,
        recentCwds: s.recentCwds,
        hotkeys: s.hotkeys,
        pinnedSessionIds: s.pinnedSessionIds,
        archivedSessionIds: s.archivedSessionIds,
        workspaceAliases: s.workspaceAliases,
        workspaceOrder: s.workspaceOrder,
        hiddenWorkspaces: s.hiddenWorkspaces,
        lastProvider: s.lastProvider,
        lastModelId: s.lastModelId,
        lastThinkingLevel: s.lastThinkingLevel,
        autoCheckUpdates: s.autoCheckUpdates,
        enableContextMenu: s.enableContextMenu,
        systemNotifications: s.systemNotifications,
      })
      .catch(() => {});
  },
};
});
