/**
 * DSH + dsh-claude-style conversation UI & interaction preferences.
 * Stored independently in localStorage so theme palettes, layout choices,
 * and motion toggles apply synchronously before first paint without breaking
 * existing Tauri UiPreferences serialization.
 */

export const PALETTE_PRESETS = ["aurora", "claude", "harness", "forest", "dusk", "rose"] as const;
export type PalettePreset = typeof PALETTE_PRESETS[number];
export type HomeLayoutMode = "classic" | "studio";
export type ProcessLayoutMode = "column" | "flat";
export type CollapseTimingMode = "immediate" | "next-input";
export type TurnNavPosition = "left-top" | "left-center" | "right-center";
export type ProseFontMode = "auto" | "serif" | "sans";

export const MIN_CHAT_CONTENT_WIDTH = 520;
export const MAX_CHAT_CONTENT_WIDTH = 1600;
export const MIN_COMPOSER_WIDTH = 520;
export const MAX_COMPOSER_WIDTH = 1600;

export function clampChatContentWidth(width: number): number {
  return Math.max(MIN_CHAT_CONTENT_WIDTH, Math.min(MAX_CHAT_CONTENT_WIDTH, Math.round(width)));
}

export function clampComposerWidth(width: number): number {
  return Math.max(MIN_COMPOSER_WIDTH, Math.min(MAX_COMPOSER_WIDTH, Math.round(width)));
}

export interface ExperiencePrefs {
  palettePreset: PalettePreset;
  homeLayout: HomeLayoutMode;
  homeRipple: boolean;
  processLayout: ProcessLayoutMode;
  collapseTiming: CollapseTimingMode;
  sendFlightEnabled: boolean;
  chatRevealEnabled: boolean;
  reasoningStepped: boolean;
  messageFoldEnabled: boolean;
  smoothCaretEnabled: boolean;
  composerMarkdownEnabled: boolean;
  turnNavPosition: TurnNavPosition;
  proseFont?: ProseFontMode;
  codeLigatures?: boolean;
  /** Custom centered chat column width in px, or `null` for responsive window-scaled default. */
  chatContentWidth?: number | null;
  /** Custom centered composer width in px, or `null` for responsive default. */
  composerWidth?: number | null;
}

export const DEFAULT_EXPERIENCE_PREFS: ExperiencePrefs = {
  palettePreset: "aurora",
  homeLayout: "classic",
  homeRipple: true,
  processLayout: "column",
  collapseTiming: "immediate",
  sendFlightEnabled: true,
  chatRevealEnabled: true,
  reasoningStepped: true,
  messageFoldEnabled: true,
  smoothCaretEnabled: true,
  composerMarkdownEnabled: false,
  turnNavPosition: "left-center",
  proseFont: "auto",
  codeLigatures: true,
  chatContentWidth: null,
  composerWidth: null,
};

const STORAGE_KEY = "pragent-experience-prefs-v1";

const VALID_PALETTES = new Set<PalettePreset>(PALETTE_PRESETS);
const VALID_HOME_LAYOUTS = new Set<HomeLayoutMode>(["classic", "studio"]);
const VALID_PROCESS_LAYOUTS = new Set<ProcessLayoutMode>(["column", "flat"]);
const VALID_COLLAPSE_TIMINGS = new Set<CollapseTimingMode>(["immediate", "next-input"]);
const VALID_TURN_NAV_POSITIONS = new Set<TurnNavPosition>(["left-top", "left-center", "right-center"]);
const VALID_PROSE_FONTS = new Set<ProseFontMode>(["auto", "serif", "sans"]);

export function sanitizeExperiencePrefs(raw: unknown): ExperiencePrefs {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_EXPERIENCE_PREFS };
  const obj = raw as Record<string, unknown>;
  const migratedPalette =
    obj.palettePreset === "parchment"
      ? "aurora"
      : obj.palettePreset === "deepseek"
        ? "harness"
        : obj.palettePreset;
  return {
    palettePreset: VALID_PALETTES.has(migratedPalette as PalettePreset)
      ? (migratedPalette as PalettePreset)
      : DEFAULT_EXPERIENCE_PREFS.palettePreset,
    homeLayout: VALID_HOME_LAYOUTS.has(obj.homeLayout as HomeLayoutMode)
      ? (obj.homeLayout as HomeLayoutMode)
      : DEFAULT_EXPERIENCE_PREFS.homeLayout,
    homeRipple: typeof obj.homeRipple === "boolean" ? obj.homeRipple : DEFAULT_EXPERIENCE_PREFS.homeRipple,
    processLayout: VALID_PROCESS_LAYOUTS.has(obj.processLayout as ProcessLayoutMode)
      ? (obj.processLayout as ProcessLayoutMode)
      : DEFAULT_EXPERIENCE_PREFS.processLayout,
    collapseTiming: VALID_COLLAPSE_TIMINGS.has(obj.collapseTiming as CollapseTimingMode)
      ? (obj.collapseTiming as CollapseTimingMode)
      : DEFAULT_EXPERIENCE_PREFS.collapseTiming,
    sendFlightEnabled:
      typeof obj.sendFlightEnabled === "boolean" ? obj.sendFlightEnabled : DEFAULT_EXPERIENCE_PREFS.sendFlightEnabled,
    chatRevealEnabled:
      typeof obj.chatRevealEnabled === "boolean" ? obj.chatRevealEnabled : DEFAULT_EXPERIENCE_PREFS.chatRevealEnabled,
    reasoningStepped:
      typeof obj.reasoningStepped === "boolean" ? obj.reasoningStepped : DEFAULT_EXPERIENCE_PREFS.reasoningStepped,
    messageFoldEnabled:
      typeof obj.messageFoldEnabled === "boolean"
        ? obj.messageFoldEnabled
        : DEFAULT_EXPERIENCE_PREFS.messageFoldEnabled,
    smoothCaretEnabled:
      typeof obj.smoothCaretEnabled === "boolean"
        ? obj.smoothCaretEnabled
        : DEFAULT_EXPERIENCE_PREFS.smoothCaretEnabled,
    composerMarkdownEnabled:
      typeof obj.composerMarkdownEnabled === "boolean"
        ? obj.composerMarkdownEnabled
        : DEFAULT_EXPERIENCE_PREFS.composerMarkdownEnabled,
    turnNavPosition: VALID_TURN_NAV_POSITIONS.has(obj.turnNavPosition as TurnNavPosition)
      ? (obj.turnNavPosition as TurnNavPosition)
      : DEFAULT_EXPERIENCE_PREFS.turnNavPosition,
    proseFont: VALID_PROSE_FONTS.has(obj.proseFont as ProseFontMode)
      ? (obj.proseFont as ProseFontMode)
      : DEFAULT_EXPERIENCE_PREFS.proseFont,
    codeLigatures:
      typeof obj.codeLigatures === "boolean"
        ? obj.codeLigatures
        : DEFAULT_EXPERIENCE_PREFS.codeLigatures,
    chatContentWidth:
      typeof obj.chatContentWidth === "number" && Number.isFinite(obj.chatContentWidth)
        ? clampChatContentWidth(obj.chatContentWidth)
        : null,
    composerWidth:
      typeof obj.composerWidth === "number" && Number.isFinite(obj.composerWidth)
        ? clampComposerWidth(obj.composerWidth)
        : null,
  };
}

export function loadExperiencePrefs(): ExperiencePrefs {
  if (typeof localStorage === "undefined") return { ...DEFAULT_EXPERIENCE_PREFS };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_EXPERIENCE_PREFS };
    return sanitizeExperiencePrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_EXPERIENCE_PREFS };
  }
}

export function saveExperiencePrefs(prefs: ExperiencePrefs): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

export function applyDomChatContentWidth(width: number | null | undefined): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (typeof width === "number" && Number.isFinite(width)) {
    const clamped = clampChatContentWidth(width);
    root.style.setProperty("--dsh-chat-content-width", `${clamped}px`);
    root.setAttribute("data-chat-width-mode", "custom");
  } else {
    root.style.removeProperty("--dsh-chat-content-width");
    root.setAttribute("data-chat-width-mode", "auto");
  }
}

export function applyDomComposerWidth(width: number | null | undefined): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (typeof width === "number" && Number.isFinite(width)) {
    const clamped = clampComposerWidth(width);
    root.style.setProperty("--dsh-composer-card-max-width", `${clamped}px`);
    root.setAttribute("data-composer-width-mode", "custom");
  } else {
    root.style.removeProperty("--dsh-composer-card-max-width");
    root.setAttribute("data-composer-width-mode", "auto");
  }
}

export function applyDomExperiencePrefs(prefs: ExperiencePrefs): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.setAttribute("data-palette", prefs.palettePreset);
  root.setAttribute("data-process-layout", prefs.processLayout);
  root.setAttribute("data-home-layout", prefs.homeLayout);
  root.setAttribute("data-turn-nav-position", prefs.turnNavPosition);
  root.setAttribute("data-prose-font", prefs.proseFont ?? "auto");
  root.setAttribute("data-code-ligatures", prefs.codeLigatures === false ? "false" : "true");
  applyDomChatContentWidth(prefs.chatContentWidth);
  applyDomComposerWidth(prefs.composerWidth);
}
