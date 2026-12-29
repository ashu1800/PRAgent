import { create } from "zustand";
import { transitionView } from "@/lib/viewTransition";
import { api } from "@/lib/tauri";
import { normalizeWorkspaceOrderList, normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import { THINKING_LEVELS } from "@/lib/modelPresets";
import {
  applyDomExperiencePrefs,
  loadExperiencePrefs,
  saveExperiencePrefs,
  type ExperiencePrefs,
} from "@/lib/experiencePrefs";
import type { AppLocale, ThinkingLevel, UiPreferences } from "@/types/ipc";
import type { PluginToolTabId } from "@/lib/plugins";

export const MAIN_VIEWS = ["chat", "files", "changes", "terminal", "plan", "plugins"] as const;
export type MainView = (typeof MAIN_VIEWS)[number] | PluginToolTabId;
export type ToolMainView = Exclude<(typeof MAIN_VIEWS)[number], "chat"> | PluginToolTabId;
export type SettingsSection =
  | "general"
  | "experience"
  | "agent"
  | "computerUse"
  | "about"
  | "models"
  | "usage"
  | "extensions"
  | "hotkeys"
  | "plugins"
  | "archived";

export const SIDEBAR_WIDTH_DEFAULT = 288;
export const SIDEBAR_WIDTH_MIN = 216;
export const SIDEBAR_WIDTH_MAX = 420;

export const DEFAULT_HOTKEYS = {
  // 常用快捷键：新建会话、输入框、停止运行、侧边栏和设置。
  togglePlanMode: "",
  cycleModelForward: "",
  cycleModelBackward: "",
  toggleWorkbench: "",
  toggleDiffPane: "",
  toggleTerminalPane: "",
  toggleTranscriptView: "",
  toggleSidebar: "Mod+B",
  newSession: "Mod+N",
  openTree: "",
  openSettings: "Mod+,",
  compactSession: "",
  focusComposer: "Mod+L",
  abortRun: "Escape",
} as const;

export type HotkeyAction = keyof typeof DEFAULT_HOTKEYS;

interface AppStoreState {
  locale: AppLocale;
  theme: "light" | "dark";
  resolvedTheme: "light" | "dark";
  fontSize: number;
  preferLocalAnthropicFonts: boolean;
  fontFamilySans: string;
  fontFamilyMono: string;
  motionMode: "system" | "reduced";
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  mobileDrawerOpen: boolean;
  activeMainView: MainView;
  currentSessionId: string | null;
  toolTabsBySession: Record<string, { order: ToolMainView[]; recent: ToolMainView }>;
  transcriptExpanded: boolean;
  groupToolCalls: boolean;
  settingsOpen: boolean;
  settingsSection: SettingsSection;
  shortcutsOpen: boolean;
  commandPaletteOpen: boolean;
  treeModalOpen: boolean;
  sessionImportOpen: boolean;
  sessionSearchTrigger: number;
  sessionSearchTarget: { sessionId: string; entryId: string; query?: string } | null;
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
  autoUpdateFingerprintReference: boolean;
  enableContextMenu: boolean;
  systemNotifications: boolean;
  experience: ExperiencePrefs;

  hydrateFromPrefs: (prefs: UiPreferences) => void;
  setExperiencePrefs: (patch: Partial<ExperiencePrefs>) => void;
  setLocale: (locale: AppLocale) => void;
  setTheme: (theme: "light" | "dark") => void;
  setFontSize: (size: number) => void;
  setPreferLocalAnthropicFonts: (enabled: boolean) => void;
  setFontFamilySans: (family: string) => void;
  setFontFamilyMono: (family: string) => void;
  setMotionMode: (mode: "system" | "reduced") => void;
  toggleSidebar: () => void;
  setSidebarWidth: (width: number) => void;
  setMobileDrawerOpen: (open: boolean) => void;
  setCurrentSessionId: (sessionId: string | null) => void;
  setActiveMainView: (view: MainView) => void;
  closeToolTab: (view: ToolMainView) => void;
  moveToolTab: (view: ToolMainView, target: ToolMainView) => void;
  clearSessionTabs: (sessionId: string) => void;
  reconcileToolTabs: (validViews: ReadonlySet<string>) => void;
  toggleRecentToolView: () => void;
  toggleTranscriptExpanded: () => void;
  setGroupToolCalls: (enabled: boolean) => void;
  openSettings: (section?: SettingsSection) => Promise<void>;
  closeSettings: () => Promise<void>;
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
  setSessionImportOpen: (open: boolean) => void;
  triggerSessionSearch: () => void;
  recordSessionVisit: (sessionPath: string) => void;
  navigateSessionHistory: (delta: -1 | 1) => string | null;
  clearPendingHistoryPath: () => void;
  pruneSessionHistory: (sessionPath: string) => void;
  pushRecentCwd: (cwd: string) => void;
  setHotkey: (action: HotkeyAction, combo: string) => void;
  resetHotkeys: () => void;
  pinSession: (sessionId: string, pinned: boolean) => void;
  archiveSession: (sessionId: string) => void;
  unarchiveSession: (sessionId: string, workspace?: string) => void;
  removeArchivedSessions: (sessionIds: ReadonlySet<string>) => void;
  renameWorkspace: (wsKey: string, label: string) => void;
  setWorkspaceOrder: (order: string[]) => void;
  removeWorkspace: (wsKey: string, sessionIds: ReadonlySet<string>) => void;
  setLastModelChoice: (provider?: string, modelId?: string, thinkingLevel?: ThinkingLevel) => void;
  setAutoCheckUpdates: (enabled: boolean) => void;
  setAutoUpdateFingerprintReference: (enabled: boolean) => void;
  setEnableContextMenu: (enabled: boolean) => void;
  setSystemNotifications: (enabled: boolean) => void;
  persistPrefs: () => void;
  /** Waits until every queued preference write has reached the backend. */
  flushPrefs: () => Promise<void>;
}

// Last-resort copy of tokens.css --ui-font-fallback-* (read at runtime below); keep the mono stack monospace-only.
const FALLBACK_FONT_SANS =
  '"Claude Style Inter", "Claude Style Symbols", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans SC", "Source Han Sans SC", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, sans-serif';
const FALLBACK_FONT_SERIF =
  '"Claude Style Noto Serif", "Claude Style Symbols", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Serif SC", "Noto Sans SC", "Source Han Sans SC", Georgia, serif';
const FALLBACK_FONT_MONO =
  '"JetBrains Mono", ui-monospace, "SF Mono", "Fira Code", "Cascadia Mono", Consolas, Menlo, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Source Han Sans SC", "Noto Sans SC", monospace';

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

function readStorageItem(key: string): string | null {
  if (typeof localStorage === "undefined") return null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorageItem(key: string, value: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore restricted/quota storage errors (e.g., headless environments)
  }
}

function applyDomFonts(
  preferLocal: boolean,
  customSans: string,
  customMono: string
): void {
  if (typeof document !== "undefined") {
    const root = document.documentElement.style;
    // Prefer bundled variable fonts (full 100–900 weights) over OS-local Anthropic TTFs,
    // which are often Regular-only static files and trigger blurry faux-bold on Windows DirectWrite.
    root.setProperty(
      "--ui-font-sans",
      buildFontStack(
        customSans,
        null,
        readCssFontFallback("--ui-font-fallback-sans", FALLBACK_FONT_SANS)
      )
    );
    const serifStack = buildFontStack(
      "",
      null,
      readCssFontFallback("--ui-font-fallback-serif", FALLBACK_FONT_SERIF)
    );
    root.setProperty("--ui-font-serif", serifStack);
    root.setProperty(
      "--ui-font-mono",
      buildFontStack(
        customMono,
        null,
        readCssFontFallback("--ui-font-fallback-mono", FALLBACK_FONT_MONO)
      )
    );
  }
  writeStorageItem("pragent-prefer-local-fonts", preferLocal ? "1" : "0");
  writeStorageItem("pragent-font-sans", customSans);
  writeStorageItem("pragent-font-mono", customMono);
}

function initialPreferLocalFonts(): boolean {
  return readStorageItem("pragent-prefer-local-fonts") === "1";
}

function initialFontSans(): string {
  return readStorageItem("pragent-font-sans") || "";
}

function initialFontMono(): string {
  return readStorageItem("pragent-font-mono") || "";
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
  writeStorageItem("pragent-motion", normalized);
  return normalized;
}

function initialMotionMode(): "system" | "reduced" {
  const saved = readStorageItem("pragent-motion");
  return applyDomMotion(saved === "reduced" ? "reduced" : "system");
}

function applyDomTheme(pref: "light" | "dark", fontSize: number): "light" | "dark" {
  if (typeof document !== "undefined") {
    document.documentElement.setAttribute("data-theme", pref);
    document.documentElement.style.setProperty("--dsw-font-size-base", `${fontSize}px`);
  }
  writeStorageItem("pragent-theme", pref);
  writeStorageItem("pragent-font-size", String(fontSize));
  return pref;
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistChain: Promise<void> = Promise.resolve();
// The store starts with defaults; writing them before the first hydrate would replace
// archives/pins/workspace order on disk with empty lists (seen after an update restart).
let prefsHydrated = false;
let persistFailureNotified = false;
let motionListenerBound = false;
let beforeUnloadBound = false;
let settingsGuardSeq = 0;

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
  writeStorageItem("pragent-sidebar-width", String(clamped));
  return clamped;
}

function initialSidebarWidth(): number {
  return applyDomSidebarWidth(readStorageItem("pragent-sidebar-width"));
}

function initialLocale(): AppLocale {
  const saved = readStorageItem("pragent-locale");
  const locale: AppLocale = saved === "en" ? "en" : "zh-CN";
  if (typeof document !== "undefined") {
    document.documentElement.lang = locale;
  }
  return locale;
}

function initialTheme(): "light" | "dark" {
  const saved = readStorageItem("pragent-theme");
  if (saved === "dark") return "dark";
  if (saved === "system" && typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

function initialFontSize(): number {
  const saved = Number(readStorageItem("pragent-font-size"));
  return Number.isFinite(saved) && saved >= 12 && saved <= 17 ? saved : 14;
}

export const useAppStore = create<AppStoreState>((set, get) => {
  // Re-resolve `data-motion` when the OS flips reduced-motion.
  if (typeof window !== "undefined" && !motionListenerBound && typeof window.matchMedia === "function") {
    motionListenerBound = true;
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
  if (typeof window !== "undefined" && !beforeUnloadBound) {
    beforeUnloadBound = true;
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
  resolvedTheme: initialTheme(),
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
  activeMainView: "chat",
  currentSessionId: null,
  toolTabsBySession: {},
  transcriptExpanded: false,
  groupToolCalls: true,
  settingsOpen: false,
  settingsSection: "general",
  settingsDirty: false,
  settingsCloseGuard: null,
  shortcutsOpen: false,
  commandPaletteOpen: false,
  treeModalOpen: false,
  sessionImportOpen: false,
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
  autoUpdateFingerprintReference: true,
  enableContextMenu: false,
  systemNotifications: true,
  experience: (() => {
    const prefs = loadExperiencePrefs();
    applyDomExperiencePrefs(prefs);
    return prefs;
  })(),

  setExperiencePrefs(patch) {
    const previous = get().experience;
    const next = { ...previous, ...patch };
    saveExperiencePrefs(next);
    set({ experience: next });
    if (previous.palettePreset !== next.palettePreset) {
      transitionView(
        "theme",
        () => applyDomExperiencePrefs({ ...get().experience, palettePreset: next.palettePreset })
      );
    } else {
      applyDomExperiencePrefs(next);
    }
  },

  hydrateFromPrefs(prefs) {
    prefsHydrated = true;
    const clampedFontSize = Number.isFinite(prefs.fontSize)
      ? Math.max(12, Math.min(17, prefs.fontSize))
      : 14;
    const hasPendingDebounce = persistTimer !== null;
    const cur = get();
    const effectiveFontSize = hasPendingDebounce ? cur.fontSize : clampedFontSize;
    const theme = prefs.theme === "dark" ? "dark" : "light";
    const resolved = applyDomTheme(theme, effectiveFontSize);
    const sidebarWidth = applyDomSidebarWidth(prefs.sidebarWidth);
    const preferLocalAnthropicFonts = prefs.preferLocalAnthropicFonts ?? false;
    const fontFamilySans = hasPendingDebounce ? cur.fontFamilySans : (prefs.fontFamilySans ?? "");
    const fontFamilyMono = hasPendingDebounce ? cur.fontFamilyMono : (prefs.fontFamilyMono ?? "");
    applyDomFonts(preferLocalAnthropicFonts, fontFamilySans, fontFamilyMono);
    const motionMode = applyDomMotion(prefs.motionMode === "reduced" ? "reduced" : "system");
    const locale: AppLocale = prefs.locale === "en" ? "en" : "zh-CN";
    writeStorageItem("pragent-locale", locale);
    document.documentElement.lang = locale;
    const validThinking = new Set<ThinkingLevel>(THINKING_LEVELS);
    const lastThinkingLevel =
      prefs.lastThinkingLevel && validThinking.has(prefs.lastThinkingLevel)
        ? prefs.lastThinkingLevel
        : undefined;
    set({
      locale,
      theme,
      resolvedTheme: resolved,
      fontSize: effectiveFontSize,
      preferLocalAnthropicFonts,
      fontFamilySans,
      fontFamilyMono,
      motionMode,
      sidebarCollapsed: prefs.sidebarCollapsed,
      sidebarWidth,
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
      autoUpdateFingerprintReference: prefs.autoUpdateFingerprintReference ?? true,
      enableContextMenu: prefs.enableContextMenu ?? false,
      systemNotifications: prefs.systemNotifications ?? true,
    });
  },

  setLocale(locale) {
    writeStorageItem("pragent-locale", locale);
    document.documentElement.lang = locale;
    set({ locale });
    get().persistPrefs();
  },

  setTheme(theme) {
    if (theme === get().theme) return;
    writeStorageItem("pragent-theme", theme);
    set({ theme, resolvedTheme: theme });
    if (typeof document !== "undefined") {
      transitionView(
        "theme",
        () => document.documentElement.setAttribute("data-theme", theme)
      );
    }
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

  setCurrentSessionId(sessionId) {
    if (get().currentSessionId === sessionId) return;
    set({ currentSessionId: sessionId, activeMainView: "chat" });
  },

  setActiveMainView(view) {
    const { activeMainView, currentSessionId, toolTabsBySession } = get();
    if (view === activeMainView) return;
    if (view === "chat") return set({ activeMainView: view });

    // 快捷键、文件链接和插件跳转也从这里打开标签，不改变已有标签的顺序。
    const key = currentSessionId ?? "";
    const order = toolTabsBySession[key]?.order ?? [];
    set({
      activeMainView: view,
      toolTabsBySession: {
        ...toolTabsBySession,
        [key]: { order: order.includes(view) ? order : [...order, view], recent: view },
      },
    });
  },

  closeToolTab(view) {
    const { activeMainView, currentSessionId, toolTabsBySession } = get();
    const key = currentSessionId ?? "";
    const { order, recent } = toolTabsBySession[key];
    const index = order.indexOf(view);
    const neighbor = order[index + 1] ?? order[index - 1];
    const next = { ...toolTabsBySession };
    if (neighbor) {
      next[key] = { order: order.filter((tab) => tab !== view), recent: recent === view ? neighbor : recent };
    } else {
      delete next[key];
    }
    set({
      activeMainView: activeMainView === view ? neighbor ?? "chat" : activeMainView,
      toolTabsBySession: next,
    });
  },

  moveToolTab(view, target) {
    const { currentSessionId, toolTabsBySession } = get();
    const key = currentSessionId ?? "";
    const tabs = toolTabsBySession[key];
    const order = [...tabs.order];
    const to = order.indexOf(target);
    order.splice(order.indexOf(view), 1);
    order.splice(to, 0, view);
    set({ toolTabsBySession: { ...toolTabsBySession, [key]: { ...tabs, order } } });
  },

  clearSessionTabs(sessionId) {
    const next = { ...get().toolTabsBySession };
    delete next[sessionId];
    set({ toolTabsBySession: next });
  },

  reconcileToolTabs(validViews) {
    const { activeMainView, toolTabsBySession } = get();
    const next: typeof toolTabsBySession = {};
    let changed = false;
    for (const [sessionId, state] of Object.entries(toolTabsBySession)) {
      const order = state.order.filter((view) => validViews.has(view));
      if (order.length === 0) {
        if (state.order.length !== 0) changed = true;
        continue;
      }
      const recent = validViews.has(state.recent) ? state.recent : order[order.length - 1];
      if (order.length !== state.order.length || recent !== state.recent) changed = true;
      next[sessionId] = { order, recent };
    }
    const nextActive = validViews.has(activeMainView) ? activeMainView : "chat";
    if (!changed && nextActive === activeMainView) return;
    set({
      ...(changed ? { toolTabsBySession: next } : {}),
      ...(nextActive !== activeMainView ? { activeMainView: nextActive } : {}),
    });
  },

  toggleRecentToolView() {
    const { activeMainView, currentSessionId, toolTabsBySession, setActiveMainView } = get();
    const recent = toolTabsBySession[currentSessionId ?? ""]?.recent;
    setActiveMainView(activeMainView === "chat" ? recent ?? "files" : "chat");
  },

  toggleTranscriptExpanded() {
    set((s) => ({ transcriptExpanded: !s.transcriptExpanded }));
  },

  setGroupToolCalls(enabled) {
    set({ groupToolCalls: enabled });
    get().persistPrefs();
  },

  async openSettings(section = "general") {
    const seq = ++settingsGuardSeq;
    // Switching tabs while open unmounts the current panel; honour the dirty guard first.
    if (get().settingsOpen && get().settingsDirty) {
      const guard = get().settingsCloseGuard;
      if (guard && !(await guard())) return;
      if (seq !== settingsGuardSeq) return;
      set({ settingsDirty: false });
    }
    if (seq !== settingsGuardSeq) return;
    set({ settingsOpen: true, settingsSection: section });
  },

  async closeSettings() {
    const seq = ++settingsGuardSeq;
    if (get().settingsDirty) {
      const guard = get().settingsCloseGuard;
      if (guard && !(await guard())) return;
      if (seq !== settingsGuardSeq) return;
    }
    if (seq !== settingsGuardSeq) return;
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

  setSessionImportOpen(open) {
    set({ sessionImportOpen: open });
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

  clearPendingHistoryPath() {
    if (get().pendingHistoryPath !== null) {
      set({ pendingHistoryPath: null });
    }
  },

  pruneSessionHistory(sessionPath) {
    if (!sessionPath) return;
    set((s) => {
      if (!s.sessionHistory.includes(sessionPath)) {
        return s.pendingHistoryPath === sessionPath ? { pendingHistoryPath: null } : s;
      }
      const next: string[] = [];
      let nextIdx = -1;
      for (let i = 0; i < s.sessionHistory.length; i += 1) {
        if (s.sessionHistory[i] === sessionPath) continue;
        if (i <= s.sessionHistoryIndex) nextIdx = next.length;
        next.push(s.sessionHistory[i]);
      }
      if (next.length > 0 && nextIdx < 0) nextIdx = 0;
      return {
        sessionHistory: next,
        sessionHistoryIndex: next.length === 0 ? -1 : nextIdx,
        pendingHistoryPath: s.pendingHistoryPath === sessionPath ? null : s.pendingHistoryPath,
      };
    });
  },

  pushRecentCwd(cwd) {
    const key = normalizeWorkspacePathKey(cwd);
    set((s) => {
      const next = [cwd, ...s.recentCwds.filter((c) => normalizeWorkspacePathKey(c) !== key)].slice(0, 8);
      const normalizedOrder = normalizeWorkspaceOrderList(s.workspaceOrder);
      const nextOrder =
        key && !normalizedOrder.includes(key)
          ? [key, ...normalizedOrder]
          : normalizedOrder;
      return {
        lastCwd: cwd,
        recentCwds: next,
        workspaceOrder: nextOrder,
        hiddenWorkspaces: s.hiddenWorkspaces.filter(
          (ws) => normalizeWorkspacePathKey(ws) !== key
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

  unarchiveSession(sessionId, workspace) {
    const key = workspace && normalizeWorkspacePathKey(workspace);
    set((s) => ({
      archivedSessionIds: s.archivedSessionIds.filter((id) => id !== sessionId),
      hiddenWorkspaces: key ? s.hiddenWorkspaces.filter((ws) => normalizeWorkspacePathKey(ws) !== key) : s.hiddenWorkspaces,
    }));
    get().persistPrefs();
  },

  removeArchivedSessions(sessionIds) {
    set((s) => ({
      archivedSessionIds: s.archivedSessionIds.filter((id) => !sessionIds.has(id)),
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

  removeWorkspace(wsKey, sessionIds) {
    const normKey = normalizeWorkspacePathKey(wsKey);
    set((s) => ({
      archivedSessionIds: [...new Set([...s.archivedSessionIds, ...sessionIds])],
      pinnedSessionIds: s.pinnedSessionIds.filter((id) => !sessionIds.has(id)),
      workspaceOrder: s.workspaceOrder.filter((k) => k !== normKey),
      hiddenWorkspaces: s.hiddenWorkspaces.some((w) => normalizeWorkspacePathKey(w) === normKey)
        ? s.hiddenWorkspaces
        : [...s.hiddenWorkspaces, normKey || wsKey],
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

  setAutoUpdateFingerprintReference(enabled) {
    set({ autoUpdateFingerprintReference: enabled });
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
    if (!prefsHydrated) return;
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    const s = get();
    const prefs: UiPreferences = {
      locale: s.locale,
      theme: s.theme,
      fontSize: s.fontSize,
      preferLocalAnthropicFonts: s.preferLocalAnthropicFonts,
      fontFamilySans: s.fontFamilySans,
      fontFamilyMono: s.fontFamilyMono,
      motionMode: s.motionMode,
      sidebarCollapsed: s.sidebarCollapsed,
      sidebarWidth: s.sidebarWidth,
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
      autoUpdateFingerprintReference: s.autoUpdateFingerprintReference,
      enableContextMenu: s.enableContextMenu,
      systemNotifications: s.systemNotifications,
    };
    // Serialize writes so a stale snapshot from an earlier action can never land after a
    // newer one (for example, closing the session panel just before switching sessions).
    persistChain = persistChain
      .catch(() => {})
      .then(() => api.configSaveUiPrefs(prefs))
      .catch((err) => {
        if (!persistFailureNotified) {
          persistFailureNotified = true;
          console.warn("Could not save UI preferences", err);
        }
      });
  },

  async flushPrefs() {
    if (!prefsHydrated) return;
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
      get().persistPrefs();
    }
    await persistChain.catch(() => {});
  },
};
});
