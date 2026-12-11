export interface AnchoredMenuStyle {
  top?: number;
  bottom?: number;
  left: number;
  maxHeight: number;
}

/**
 * Computes viewport-safe `fixed` coordinates for a floating menu/popover anchored to a trigger
 * element, flipping vertically when space below is tight so menus inside scroll containers never
 * clip off-screen.
 */
export function computeAnchoredMenuStyle(
  anchorRect: DOMRect,
  options: {
    menuWidth: number;
    estimatedHeight: number;
    align?: "left" | "right";
    preferAbove?: boolean;
    gap?: number;
    topInset?: number;
    minHeight?: number;
  }
): AnchoredMenuStyle {
  const gap = options.gap ?? 4;
  const margin = 8;
  const minHeight = options.minHeight ?? 120;
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;

  const rawLeft =
    options.align === "left"
      ? anchorRect.left
      : anchorRect.right - options.menuWidth;
  const left = Math.max(margin, Math.min(vw - options.menuWidth - margin, rawLeft));

  const spaceBelow = Math.max(0, vh - anchorRect.bottom - gap - margin);
  const spaceAbove = Math.max(0, anchorRect.top - gap - margin - (options.topInset ?? 0));
  const openAbove = options.preferAbove
    ? spaceAbove >= Math.min(options.estimatedHeight, 120) || spaceAbove > spaceBelow
    : spaceBelow < Math.min(options.estimatedHeight, 160) && spaceAbove > spaceBelow;

  if (openAbove) {
    return {
      bottom: vh - anchorRect.top + gap,
      left,
      maxHeight: Math.max(minHeight, spaceAbove),
    };
  }
  return {
    top: anchorRect.bottom + gap,
    left,
    maxHeight: Math.max(minHeight, spaceBelow),
  };
}
