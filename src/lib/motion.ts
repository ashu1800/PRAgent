/**
 * Resolved reduced-motion check aligned with `useAppStore` (`data-motion="reduced"`).
 * Falls back to the system media query when running before the store initializes.
 */
export function isMotionReduced(): boolean {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.getAttribute("data-motion");
    if (attr === "reduced") return true;
    if (attr === "full") return false;
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  return false;
}
