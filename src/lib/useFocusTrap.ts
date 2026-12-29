import { useEffect, useLayoutEffect, useRef } from "react";

let modalDepth = 0;

/** Keeps keyboard focus inside a modal while it is open. */
export function useFocusTrap<T extends HTMLElement>(active: boolean) {
  const ref = useRef<T>(null);

  // 只在首层打开和末层关闭时切换标题栏拖动，避免用 body:has() 追踪整段聊天。
  useLayoutEffect(() => {
    if (!active || !ref.current) return;
    modalDepth += 1;
    if (modalDepth === 1) document.body.setAttribute("data-modal-open", "");
    return () => {
      modalDepth -= 1;
      if (modalDepth === 0) document.body.removeAttribute("data-modal-open");
    };
  }, [active]);

  useEffect(() => {
    if (!active) return;
    const container = ref.current;
    if (!container) return;

    const previous = document.activeElement as HTMLElement | null;
    const focusables = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.getClientRects().length > 0 && !el.closest("[inert]")); // offsetParent is null for position:fixed

    const list = focusables();
    const first =
      list.find((el) => el.dataset.dialogAutofocus === "true") ?? list[0];
    first?.focus({ preventScroll: true });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) return;
      const firstItem = items[0];
      const lastItem = items[items.length - 1];
      const activeEl = document.activeElement as HTMLElement | null;
      const inItems = activeEl ? items.includes(activeEl) : false;
      if (!inItems) {
        event.preventDefault();
        (event.shiftKey ? lastItem : firstItem).focus();
      } else if (event.shiftKey && activeEl === firstItem) {
        event.preventDefault();
        lastItem.focus();
      } else if (!event.shiftKey && activeEl === lastItem) {
        event.preventDefault();
        firstItem.focus();
      }
    };

    container.addEventListener("keydown", onKeyDown);
    return () => {
      container.removeEventListener("keydown", onKeyDown);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [active]);

  return ref;
}
