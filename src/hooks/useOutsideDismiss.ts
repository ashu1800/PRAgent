import { useEffect, useRef, type RefObject } from "react";

/**
 * Dismisses an open popover/menu when a pointer press or focus move lands outside `ref`.
 * The callback is stored in a ref so re-renders while open do not re-subscribe listeners.
 */
export function useOutsideDismiss<T extends HTMLElement>(
  ref: RefObject<T | null>,
  active: boolean,
  onDismiss: () => void
): void {
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  useEffect(() => {
    if (!active) return;
    const onOutside = (event: Event) => {
      const target = event.target as Node | null;
      if (ref.current && !ref.current.contains(target)) {
        dismissRef.current();
      }
    };
    document.addEventListener("pointerdown", onOutside);
    document.addEventListener("focusin", onOutside);
    return () => {
      document.removeEventListener("pointerdown", onOutside);
      document.removeEventListener("focusin", onOutside);
    };
  }, [ref, active]);
}
