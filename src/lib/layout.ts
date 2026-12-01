export const DEFAULT_SESSION_PANEL_WIDTH = 307;
export const MIN_CHAT_WIDTH_FOR_SESSION_PANEL = 500;
export const SESSION_PANEL_FIT_HYSTERESIS = 20;

/**
 * Whether the center canvas has enough width to display both a usable chat
 * column and the full right-hand SessionPanel without clipping or cramping.
 * When `currentlyFits` is supplied, applies a narrow hysteresis band to prevent
 * mount/unmount flicker while dragging a nearby pane splitter.
 */
export function canFitSessionPanel(
  centerWidth: number,
  panelWidth: number = DEFAULT_SESSION_PANEL_WIDTH,
  currentlyFits?: boolean
): boolean {
  if (!Number.isFinite(centerWidth) || !Number.isFinite(panelWidth) || panelWidth <= 0) {
    return false;
  }
  const threshold = panelWidth + MIN_CHAT_WIDTH_FOR_SESSION_PANEL;
  if (currentlyFits === true) {
    return centerWidth >= threshold - SESSION_PANEL_FIT_HYSTERESIS;
  }
  if (currentlyFits === false) {
    return centerWidth >= threshold + SESSION_PANEL_FIT_HYSTERESIS;
  }
  return centerWidth >= threshold;
}

export function readCssPixelVar(
  el: HTMLElement | null,
  varName: string,
  fallback: number
): number {
  if (!el || typeof getComputedStyle === "undefined") return fallback;
  const raw = getComputedStyle(el).getPropertyValue(varName).trim();
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
