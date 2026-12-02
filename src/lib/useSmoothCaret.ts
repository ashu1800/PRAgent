import { useCallback, useEffect, useRef, useState } from "react";
import { isMotionReduced } from "./motion";

export interface SmoothCaretState {
  visible: boolean;
  typing: boolean;
  x: number;
  y: number;
  height: number;
}

/**
 * Computes custom smooth-gliding caret coordinates inside a `contentEditable`
 * composer container using DOM `Selection` + `Range.getClientRects()`.
 */
export function useSmoothCaret(
  editorRef: React.RefObject<HTMLDivElement | null>,
  wrapperRef: React.RefObject<HTMLDivElement | null>,
  enabled: boolean
): SmoothCaretState {
  const [caret, setCaret] = useState<SmoothCaretState>({
    visible: false,
    typing: false,
    x: 0,
    y: 0,
    height: 18,
  });
  const idleTimerRef = useRef<number | null>(null);

  const measureCaret = useCallback(
    (isTyping: boolean) => {
      if (!enabled || isMotionReduced()) {
        setCaret((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
      const editor = editorRef.current;
      const wrapper = wrapperRef.current;
      if (!editor || !wrapper || document.activeElement !== editor) {
        setCaret((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }

      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) {
        setCaret((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }

      const range = sel.getRangeAt(0);
      if (!editor.contains(range.startContainer)) {
        setCaret((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }

      try {
        const wRect = wrapper.getBoundingClientRect();
        let rects = range.getClientRects();
        if (rects.length === 0) {
          // Probe when caret rests on an empty element line.
          const eRect = editor.getBoundingClientRect();
          const cs = window.getComputedStyle(editor);
          const lh = parseFloat(cs.lineHeight || "20") || 20;
          setCaret({
            visible: true,
            typing: isTyping,
            x: Math.round(eRect.left - wRect.left),
            y: Math.round(eRect.top - wRect.top + 1),
            height: Math.round(lh),
          });
        } else {
          const r = rects[rects.length - 1];
          const height = Math.max(14, Math.round(r.height || 18));
          setCaret({
            visible: true,
            typing: isTyping,
            x: Math.round(r.left - wRect.left),
            y: Math.round(r.top - wRect.top),
            height,
          });
        }

        if (idleTimerRef.current !== null) {
          window.clearTimeout(idleTimerRef.current);
        }
        if (isTyping) {
          idleTimerRef.current = window.setTimeout(() => {
            setCaret((prev) => ({ ...prev, typing: false }));
          }, 480);
        }
      } catch {
        setCaret((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      }
    },
    [editorRef, wrapperRef, enabled]
  );

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !enabled) return;

    const onInput = () => measureCaret(true);
    const onNav = () => measureCaret(false);
    const onBlur = () => setCaret((prev) => (prev.visible ? { ...prev, visible: false } : prev));

    editor.addEventListener("input", onInput);
    editor.addEventListener("keyup", onNav);
    editor.addEventListener("mouseup", onNav);
    editor.addEventListener("focus", onNav);
    editor.addEventListener("blur", onBlur);
    document.addEventListener("selectionchange", onNav);

    return () => {
      editor.removeEventListener("input", onInput);
      editor.removeEventListener("keyup", onNav);
      editor.removeEventListener("mouseup", onNav);
      editor.removeEventListener("focus", onNav);
      editor.removeEventListener("blur", onBlur);
      document.removeEventListener("selectionchange", onNav);
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
      }
    };
  }, [editorRef, enabled, measureCaret]);

  return caret;
}
