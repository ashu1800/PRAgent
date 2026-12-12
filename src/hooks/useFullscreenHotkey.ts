import { useEffect, useRef } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

/** True inside the desktop shell; false in a plain browser tab. */
function hasTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * Toggles the window between fullscreen and windowed mode on F11.
 *
 * The listener sits on `document` in the capture phase: it runs before every element handler
 * (composer, terminal, dialogs), so nothing inside the app can swallow the key, yet after the
 * `window` capture listeners, so a modal that consumes every key — recording a custom hotkey in
 * Settings — still wins.
 *
 * The current state is read on each press instead of being tracked, because the OS can leave
 * fullscreen on its own, and presses are queued so two fast hits cannot race on a stale read.
 */
export function useFullscreenHotkey(): void {
  const queueRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "F11" || event.repeat) return;
      if (event.isComposing || event.keyCode === 229) return;
      // Only the bare key: Shift+F11 and friends belong to whatever else asks for them.
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      if (!hasTauriRuntime()) return;
      queueRef.current = queueRef.current.then(async () => {
        try {
          const win = getCurrentWindow();
          await win.setFullscreen(!(await win.isFullscreen()));
        } catch {
          // No desktop shell (or no window permission): there is nothing to toggle.
        }
      });
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, []);
}
