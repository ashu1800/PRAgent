import { useCallback, useEffect, useRef, useState } from "react";
import { isMotionReduced } from "./motion";

export interface SmoothCaretState {
  visible: boolean;
  typing: boolean;
  x: number;
  y: number;
  height: number;
  /** Remounts the blink layer so navigation always starts from the visible phase. */
  blinkKey: number;
}

interface BreakAnchor {
  lineBreak: HTMLBRElement;
  before: boolean;
}

function findNearestBreak(range: Range): BreakAnchor | null {
  const container = range.startContainer;
  const offset = range.startOffset;
  if (container instanceof HTMLBRElement) {
    return { lineBreak: container, before: offset === 0 };
  }
  if (container instanceof Text) {
    const parent = container.parentNode;
    if (!parent) return null;
    const index = Array.prototype.indexOf.call(parent.childNodes, container);
    if (index < 0) return null;
    if (offset === container.data.length) {
      const next = parent.childNodes[index + 1];
      if (next instanceof HTMLBRElement) return { lineBreak: next, before: true };
    }
    if (offset === 0) {
      const prev = parent.childNodes[index - 1];
      if (prev instanceof HTMLBRElement) return { lineBreak: prev, before: false };
    }
    return null;
  }
  const next = container.childNodes[offset];
  if (next instanceof HTMLBRElement) return { lineBreak: next, before: true };
  const prev = container.childNodes[offset - 1];
  if (prev instanceof HTMLBRElement) return { lineBreak: prev, before: false };
  return null;
}

/**
 * Computes custom smooth-gliding caret coordinates inside a `contentEditable`
 * composer container using DOM `Selection` + `Range` geometry.
 * Falls back cleanly to native caret (`visible: false`) whenever exact line
 * geometry cannot be resolved, instead of misplacing the caret on line 1.
 */
export function useSmoothCaret(
  editorRef: React.RefObject<HTMLDivElement | null>,
  wrapperRef: React.RefObject<HTMLDivElement | null>,
  enabled: boolean
) {
  const [caret, setCaret] = useState<SmoothCaretState>({
    visible: false,
    typing: false,
    x: 0,
    y: 0,
    height: 18,
    blinkKey: 0,
  });
  const idleTimerRef = useRef<number | null>(null);
  const styleCacheRef = useRef<{ padLeft: number; padTop: number; lineHeight: number } | null>(null);
  const typingUntilRef = useRef<number>(0);
  const remeasureRafRef = useRef<number | null>(null);

  const hideCaret = useCallback(() => {
    typingUntilRef.current = 0;
    setCaret((prev) => (prev.visible ? { ...prev, visible: false } : prev));
  }, []);

  const measureCaret = useCallback(
    (isTyping: boolean) => {
      const hide = hideCaret;

      if (!enabled || isMotionReduced()) {
        hide();
        return;
      }
      const editor = editorRef.current;
      const wrapper = wrapperRef.current;
      if (!editor || !wrapper || document.activeElement !== editor) {
        hide();
        return;
      }

      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) {
        hide();
        return;
      }

      const range = sel.getRangeAt(0);
      if (!editor.contains(range.startContainer)) {
        hide();
        return;
      }

      try {
        const wRect = wrapper.getBoundingClientRect();
        const eRect = editor.getBoundingClientRect();
        let cached = styleCacheRef.current;
        if (!cached) {
          const cs = window.getComputedStyle(editor);
          const parsedLh = Number.parseFloat(cs.lineHeight);
          cached = {
            padLeft: Number.parseFloat(cs.paddingLeft) || 0,
            padTop: Number.parseFloat(cs.paddingTop) || 0,
            lineHeight: Number.isFinite(parsedLh) && parsedLh > 0 ? parsedLh : 24,
          };
          styleCacheRef.current = cached;
        }
        const { padLeft, padTop, lineHeight } = cached;

        let viewportBox: { left: number; top: number; height: number } | null = null;

        const rects = range.getClientRects();
        if (rects.length > 0) {
          const r = rects[rects.length - 1];
          if (r.height > 0) {
            viewportBox = { left: r.left, top: r.top, height: Math.max(14, Math.round(r.height)) };
          }
        }

        if (!viewportBox) {
          const bRect = range.getBoundingClientRect();
          if (bRect.height > 0) {
            viewportBox = {
              left: bRect.left,
              top: bRect.top,
              height: Math.max(14, Math.round(bRect.height)),
            };
          }
        }

        if (!viewportBox) {
          const anchor = findNearestBreak(range);
          if (anchor) {
            const breakRect = anchor.lineBreak.getBoundingClientRect();
            const hasValidBreakRect =
              breakRect.height > 0 || breakRect.top !== 0 || breakRect.left !== 0;
            if (hasValidBreakRect) {
              const stepHeight = breakRect.height > 0 ? breakRect.height : lineHeight;
              if (anchor.before) {
                viewportBox = {
                  left: breakRect.left,
                  top: breakRect.top,
                  height: Math.max(14, Math.round(stepHeight)),
                };
              } else {
                const block = anchor.lineBreak.parentElement ?? editor;
                const blockRect = block.getBoundingClientRect();
                const blockStyle = block === editor ? null : window.getComputedStyle(block);
                const blockPadLeft = blockStyle ? Number.parseFloat(blockStyle.paddingLeft) || 0 : padLeft;
                const blockLh = blockStyle ? Number.parseFloat(blockStyle.lineHeight) : lineHeight;
                const dy = Number.isFinite(blockLh) && blockLh > 0 ? blockLh : stepHeight;
                viewportBox = {
                  left: blockRect.left + blockPadLeft,
                  top: breakRect.top + dy,
                  height: Math.max(14, Math.round(dy)),
                };
              }
            }
          } else if (
            range.startContainer instanceof Text &&
            range.startOffset > 0 &&
            range.startContainer.data[range.startOffset - 1] === "\n"
          ) {
            // Trailing newline inside pre-wrap Text node: place at next line start.
            const nlRange = editor.ownerDocument.createRange();
            nlRange.setStart(range.startContainer, range.startOffset - 1);
            nlRange.setEnd(range.startContainer, range.startOffset);
            const nlRects = nlRange.getClientRects();
            const nlRect = nlRects.length > 0 ? nlRects[nlRects.length - 1] : nlRange.getBoundingClientRect();
            if (nlRect.height > 0 || nlRect.top !== 0) {
              viewportBox = {
                left: eRect.left + padLeft,
                top: nlRect.top + lineHeight,
                height: Math.max(14, Math.round(lineHeight)),
              };
            }
          } else if (editor.childNodes.length === 0) {
            viewportBox = {
              left: eRect.left + padLeft,
              top: eRect.top + padTop,
              height: Math.round(lineHeight),
            };
          }
        }

        if (!viewportBox) {
          hide();
          return;
        }

        // Hide overlay caret if scrolled outside visible box.
        if (
          viewportBox.top + viewportBox.height < eRect.top - 2 ||
          viewportBox.top > eRect.bottom + 2
        ) {
          hide();
          return;
        }

        const now = performance.now();
        if (isTyping) {
          typingUntilRef.current = now + 480;
        }
        const effectiveTyping = isTyping || now < typingUntilRef.current;
        const nextX = Math.max(0, viewportBox.left - wRect.left);
        const nextY = viewportBox.top - wRect.top;
        const nextHeight = viewportBox.height;

        setCaret((prev) => {
          const moved =
            Math.abs(prev.x - nextX) > 0.1 ||
            Math.abs(prev.y - nextY) > 0.1 ||
            Math.abs(prev.height - nextHeight) > 0.5;
          if (!moved && prev.visible && prev.typing === effectiveTyping) return prev;
          return {
            visible: true,
            typing: effectiveTyping,
            x: nextX,
            y: nextY,
            height: nextHeight,
            blinkKey: moved ? prev.blinkKey + 1 : prev.blinkKey,
          };
        });

        if (isTyping) {
          if (idleTimerRef.current !== null) {
            window.clearTimeout(idleTimerRef.current);
          }
          idleTimerRef.current = window.setTimeout(() => {
            typingUntilRef.current = 0;
            setCaret((prev) => prev.typing ? { ...prev, typing: false } : prev);
          }, 480);
        }
      } catch {
        hide();
      }
    },
    [editorRef, wrapperRef, enabled, hideCaret]
  );

  // Layout changes (window resize, sidebar/workbench drag, font size) do not emit
  // selectionchange, so the overlay must be re-measured or it strands the native caret
  // (which is transparent while the overlay is visible) at an old coordinate.
  const scheduleRemeasure = useCallback(
    (isTyping: boolean) => {
      if (remeasureRafRef.current !== null) return;
      remeasureRafRef.current = requestAnimationFrame(() => {
        remeasureRafRef.current = null;
        measureCaret(isTyping);
      });
    },
    [measureCaret]
  );

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !enabled) return;

    // 输入时立即对齐新文字。WebView 随后的 selectionchange 通常只是报告同一个落点。
    let inputNode: Node | null = null;
    let inputOffset = 0;
    const onInput = () => {
      measureCaret(true);
      const selection = document.getSelection();
      inputNode = selection?.isCollapsed ? selection.anchorNode : null;
      inputOffset = selection?.anchorOffset ?? 0;
    };
    const onNav = () => measureCaret(false);
    const onSelectionChange = () => {
      const selection = document.getSelection();
      const fromInput = inputNode && selection?.isCollapsed &&
        selection.anchorNode === inputNode && selection.anchorOffset === inputOffset;
      inputNode = null;
      if (fromInput) return;
      typingUntilRef.current = 0;
      onNav();
    };
    const onPointerDown = () => {
      typingUntilRef.current = 0;
      measureCaret(false);
    };
    const onBlur = () => hideCaret();

    const onScroll = () => measureCaret(true);
    editor.addEventListener("input", onInput);
    editor.addEventListener("mouseup", onPointerDown);
    editor.addEventListener("focus", onNav);
    editor.addEventListener("scroll", onScroll);
    editor.addEventListener("blur", onBlur);
    document.addEventListener("selectionchange", onSelectionChange);

    const remeasure = () => {
      styleCacheRef.current = null;
      scheduleRemeasure(performance.now() < typingUntilRef.current);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") hideCaret();
      else remeasure();
    };
    const onWindowBlur = () => hideCaret();
    const onWindowFocus = () => remeasure();
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(remeasure) : null;
    observer?.observe(editor);
    if (wrapperRef.current) observer?.observe(wrapperRef.current);
    const motionObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(remeasure)
        : null;
    motionObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-motion"],
    });
    const motionMedia =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    motionMedia?.addEventListener("change", remeasure);
    window.addEventListener("resize", remeasure);
    window.visualViewport?.addEventListener("resize", remeasure);
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      editor.removeEventListener("input", onInput);
      editor.removeEventListener("mouseup", onPointerDown);
      editor.removeEventListener("focus", onNav);
      editor.removeEventListener("scroll", onScroll);
      editor.removeEventListener("blur", onBlur);
      document.removeEventListener("selectionchange", onSelectionChange);
      observer?.disconnect();
      motionObserver?.disconnect();
      motionMedia?.removeEventListener("change", remeasure);
      window.removeEventListener("resize", remeasure);
      window.visualViewport?.removeEventListener("resize", remeasure);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("focus", onWindowFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (remeasureRafRef.current !== null) {
        cancelAnimationFrame(remeasureRafRef.current);
        remeasureRafRef.current = null;
      }
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
      }
    };
  }, [editorRef, enabled, measureCaret, hideCaret, scheduleRemeasure, wrapperRef]);

  return { caret, measureCaret };
}
