export const DEFAULT_SESSION_PANEL_WIDTH = 307;
export const MIN_CHAT_WIDTH_FOR_SESSION_PANEL = 500;

/**
 * Whether the center canvas has enough width to display both a usable chat
 * column and the full right-hand SessionPanel without clipping or cramping.
 */
export function canFitSessionPanel(
  centerWidth: number,
  panelWidth: number = DEFAULT_SESSION_PANEL_WIDTH
): boolean {
  if (!Number.isFinite(centerWidth) || !Number.isFinite(panelWidth) || panelWidth <= 0) {
    return false;
  }
  return centerWidth >= panelWidth + MIN_CHAT_WIDTH_FOR_SESSION_PANEL;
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
