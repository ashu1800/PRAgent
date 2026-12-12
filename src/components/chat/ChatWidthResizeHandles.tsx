import React, { memo, useCallback, useEffect, useRef, useState } from "react";
import { useAppStore } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";
import {
  applyDomChatContentWidth,
  clampChatContentWidth,
  MAX_CHAT_CONTENT_WIDTH,
  MIN_CHAT_CONTENT_WIDTH,
} from "@/lib/experiencePrefs";

export type ResizeHandleSide = "left" | "right";

interface ChatWidthResizeHandlesProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
  footerRef: React.RefObject<HTMLDivElement | null>;
}

interface HandleGeometry {
  leftX: number;
  rightX: number;
  topOffset: number;
  bottomOffset: number;
  contentWidth: number;
  maxWidth: number;
  visible: boolean;
}

const HANDLE_OUTER_GAP_PX = 12;
const KEYBOARD_STEP_PX = 24;
const KEYBOARD_FAST_STEP_PX = 64;
const MIN_VIEWPORT_WIDTH_PX = 600;
const MIN_EXTRA_GUTTER_PX = 48;

function measureHandleGeometry(
  containerEl: HTMLDivElement | null,
  scrollEl: HTMLDivElement | null,
  contentEl: HTMLDivElement | null,
  footerEl: HTMLDivElement | null
): HandleGeometry | null {
  if (!containerEl || !scrollEl || !contentEl) return null;
  const rootRect = containerEl.getBoundingClientRect();
  if (rootRect.width < MIN_VIEWPORT_WIDTH_PX || rootRect.height < 200) {
    return null;
  }

  const scrollStyle = getComputedStyle(scrollEl);
  const scrollPadLeft = parseFloat(scrollStyle.paddingLeft) || 0;
  const scrollPadRight = parseFloat(scrollStyle.paddingRight) || 0;
  const scrollInnerWidth = Math.max(0, scrollEl.clientWidth - scrollPadLeft - scrollPadRight);
  const maxWidth = Math.min(MAX_CHAT_CONTENT_WIDTH, Math.floor(scrollInnerWidth));

  if (scrollInnerWidth < MIN_CHAT_CONTENT_WIDTH + MIN_EXTRA_GUTTER_PX) {
    return null;
  }

  const contentRect = contentEl.getBoundingClientRect();
  if (contentRect.width <= 0) return null;

  const contentStyle = getComputedStyle(contentEl);
  const contentPadLeft = parseFloat(contentStyle.paddingLeft) || 0;
  const contentPadRight = parseFloat(contentStyle.paddingRight) || 0;
  const visualLeft = contentRect.left + contentPadLeft - rootRect.left;
  const visualRight = contentRect.right - contentPadRight - rootRect.left;

  // Keep left/right resize strips clear of TurnNavigator when it is visible on either side.
  let minLeft = 10;
  let maxRight = Math.round(rootRect.width - 10);
  const railEl = containerEl.querySelector<HTMLElement>("[data-turn-nav-rail]");
  if (railEl) {
    const railRect = railEl.getBoundingClientRect();
    if (railRect.width > 0) {
      const railIsLeft = railRect.left - rootRect.left < rootRect.width / 2;
      if (railIsLeft) {
        minLeft = Math.max(minLeft, Math.round(railRect.right - rootRect.left + 8));
      } else {
        maxRight = Math.min(maxRight, Math.round(railRect.left - rootRect.left - 8));
      }
    }
  }

  const leftX = Math.max(minLeft, Math.round(visualLeft - HANDLE_OUTER_GAP_PX));
  const rightX = Math.min(maxRight, Math.round(visualRight + HANDLE_OUTER_GAP_PX));
  if (rightX - leftX < 320) return null;

  const footerHeight = footerEl ? Math.round(footerEl.getBoundingClientRect().height) : 0;
  const bottomOffset = Math.max(16, Math.min(Math.round(rootRect.height * 0.45), footerHeight + 8));

  return {
    leftX,
    rightX,
    topOffset: 16,
    bottomOffset,
    contentWidth: Math.round(contentRect.width),
    maxWidth: Math.max(MIN_CHAT_CONTENT_WIDTH, maxWidth),
    visible: true,
  };
}

function sameGeometry(a: HandleGeometry | null, b: HandleGeometry | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.leftX === b.leftX &&
    a.rightX === b.rightX &&
    a.topOffset === b.topOffset &&
    a.bottomOffset === b.bottomOffset &&
    a.contentWidth === b.contentWidth &&
    a.maxWidth === b.maxWidth &&
    a.visible === b.visible
  );
}

/**
 * Symmetric center-anchored drag-resize handles flanking the chat reading column
 * (DeepSeek Harness pattern). Dragging either edge updates `--dsh-chat-content-width`
 * and `--dsh-composer-card-max-width` in rAF and commits once on pointer release.
 */
export const ChatWidthResizeHandles: React.FC<ChatWidthResizeHandlesProps> = memo(
  ({ containerRef, scrollRef, contentRef, footerRef }) => {
    const { t } = useI18n();
    const customWidth = useAppStore((s) => s.experience.chatContentWidth ?? null);
    const turnNavPosition = useAppStore((s) => s.experience.turnNavPosition);
    const setExperiencePrefs = useAppStore((s) => s.setExperiencePrefs);

    const [geometry, setGeometry] = useState<HandleGeometry | null>(null);
    const [activeSide, setActiveSide] = useState<ResizeHandleSide | null>(null);
    const [hudState, setHudState] = useState<{
      side: ResizeHandleSide;
      label: string;
    } | null>(null);

    const dragCleanupRef = useRef<(() => void) | null>(null);
    const hudTimerRef = useRef<number | null>(null);
    const geometryRef = useRef<HandleGeometry | null>(null);

    const clearHudTimer = useCallback(() => {
      if (hudTimerRef.current !== null) {
        window.clearTimeout(hudTimerRef.current);
        hudTimerRef.current = null;
      }
    }, []);

    const showTransientHud = useCallback(
      (side: ResizeHandleSide, label: string) => {
        clearHudTimer();
        setHudState({ side, label });
        hudTimerRef.current = window.setTimeout(() => {
          hudTimerRef.current = null;
          setHudState(null);
        }, 1100);
      },
      [clearHudTimer]
    );

    const remeasure = useCallback(() => {
      const next = measureHandleGeometry(
        containerRef.current,
        scrollRef.current,
        contentRef.current,
        footerRef.current
      );
      if (!sameGeometry(geometryRef.current, next)) {
        geometryRef.current = next;
        setGeometry(next);
      }
    }, [containerRef, scrollRef, contentRef, footerRef]);

    useEffect(() => {
      remeasure();
      if (typeof ResizeObserver === "undefined") {
        window.addEventListener("resize", remeasure);
        return () => window.removeEventListener("resize", remeasure);
      }
      const ro = new ResizeObserver(remeasure);
      if (containerRef.current) ro.observe(containerRef.current);
      if (scrollRef.current) ro.observe(scrollRef.current);
      if (contentRef.current) ro.observe(contentRef.current);
      if (footerRef.current) ro.observe(footerRef.current);
      return () => ro.disconnect();
    }, [remeasure, containerRef, scrollRef, contentRef, footerRef, customWidth, turnNavPosition]);

    useEffect(() => {
      return () => {
        dragCleanupRef.current?.();
        clearHudTimer();
      };
    }, [clearHudTimer]);

    const handleReset = useCallback(
      (side: ResizeHandleSide) => {
        applyDomChatContentWidth(null);
        setExperiencePrefs({ chatContentWidth: null });
        showTransientHud(side, t("chat.widthAuto"));
        requestAnimationFrame(remeasure);
      },
      [setExperiencePrefs, showTransientHud, t, remeasure]
    );

    const onPointerDown = useCallback(
      (side: ResizeHandleSide, e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        const contentEl = contentRef.current;
        const currentGeo = geometryRef.current;
        if (!contentEl || !currentGeo) return;

        e.preventDefault();
        e.stopPropagation();
        dragCleanupRef.current?.();
        clearHudTimer();

        const handle = e.currentTarget;
        try {
          handle.setPointerCapture?.(e.pointerId);
        } catch {
          // Synthetic mouse events in headless browsers may reject pointer capture.
        }

        const startX = e.clientX;
        const maxAllowed = Math.max(MIN_CHAT_CONTENT_WIDTH, currentGeo.maxWidth);
        const startWidth = Math.max(
          MIN_CHAT_CONTENT_WIDTH,
          Math.min(maxAllowed, Math.round(contentEl.getBoundingClientRect().width))
        );
        const initialSavedWidth = useAppStore.getState().experience.chatContentWidth ?? null;
        let latestWidth = startWidth;
        let rafId: number | null = null;
        let finished = false;

        const prevCursor = document.body.style.cursor;
        const prevSelect = document.body.style.userSelect;
        document.body.style.cursor = "ew-resize";
        document.body.style.userSelect = "none";
        document.documentElement.setAttribute("data-chat-resizing", "true");
        setActiveSide(side);
        setHudState({ side, label: `${startWidth}px` });

        const applyWidthFrame = (w: number) => {
          applyDomChatContentWidth(w);
          setHudState({ side, label: `${w}px` });
          remeasure();
        };

        const onMove = (pe: PointerEvent) => {
          if (finished) return;
          const dx = pe.clientX - startX;
          const rawTarget = side === "left" ? startWidth - dx * 2 : startWidth + dx * 2;
          latestWidth = Math.max(MIN_CHAT_CONTENT_WIDTH, Math.min(maxAllowed, Math.round(rawTarget)));
          if (rafId === null) {
            rafId = requestAnimationFrame(() => {
              rafId = null;
              applyWidthFrame(latestWidth);
            });
          }
        };

        const cleanup = () => {
          finished = true;
          if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
          }
          document.body.style.cursor = prevCursor;
          document.body.style.userSelect = prevSelect;
          document.documentElement.removeAttribute("data-chat-resizing");
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onCancel);
          window.removeEventListener("blur", onCancel);
          window.removeEventListener("keydown", onKeyDown);
          setActiveSide(null);
          if (dragCleanupRef.current === cleanup) {
            dragCleanupRef.current = null;
          }
        };

        const onUp = () => {
          if (finished) return;
          cleanup();
          const committed = clampChatContentWidth(latestWidth);
          applyDomChatContentWidth(committed);
          setExperiencePrefs({ chatContentWidth: committed });
          showTransientHud(side, `${committed}px`);
          requestAnimationFrame(remeasure);
        };

        const onCancel = () => {
          if (finished) return;
          cleanup();
          applyDomChatContentWidth(initialSavedWidth);
          setHudState(null);
          requestAnimationFrame(remeasure);
        };

        const onKeyDown = (ke: KeyboardEvent) => {
          if (ke.key === "Escape") {
            ke.preventDefault();
            onCancel();
          }
        };

        dragCleanupRef.current = cleanup;
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onCancel);
        window.addEventListener("blur", onCancel);
        window.addEventListener("keydown", onKeyDown);
      },
      [contentRef, clearHudTimer, remeasure, setExperiencePrefs, showTransientHud]
    );

    const onHandleKeyDown = useCallback(
      (side: ResizeHandleSide, e: React.KeyboardEvent<HTMLDivElement>) => {
        const currentGeo = geometryRef.current;
        if (!currentGeo) return;
        if (e.key === "Home" || e.key === "0") {
          e.preventDefault();
          handleReset(side);
          return;
        }
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const step = e.shiftKey ? KEYBOARD_FAST_STEP_PX : KEYBOARD_STEP_PX;
        const widenDir = side === "left" ? -1 : 1;
        const keyDir = e.key === "ArrowLeft" ? -1 : 1;
        const delta = widenDir * keyDir * step;
        const base = customWidth ?? currentGeo.contentWidth;
        const maxAllowed = Math.max(MIN_CHAT_CONTENT_WIDTH, currentGeo.maxWidth);
        const next = Math.max(
          MIN_CHAT_CONTENT_WIDTH,
          Math.min(maxAllowed, clampChatContentWidth(base + delta))
        );
        applyDomChatContentWidth(next);
        setExperiencePrefs({ chatContentWidth: next });
        showTransientHud(side, `${next}px`);
        requestAnimationFrame(remeasure);
      },
      [customWidth, handleReset, setExperiencePrefs, showTransientHud, remeasure]
    );

    if (!geometry || !geometry.visible) {
      return null;
    }

    const renderHandle = (side: ResizeHandleSide, x: number) => {
      const isDragging = activeSide === side;
      const showHud = hudState?.side === side;
      const ariaVal = Math.max(
        MIN_CHAT_CONTENT_WIDTH,
        Math.min(geometry.maxWidth, customWidth ?? geometry.contentWidth)
      );

      return (
        <div
          key={side}
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={t("chat.resizeWidthHandle")}
          aria-valuemin={MIN_CHAT_CONTENT_WIDTH}
          aria-valuemax={geometry.maxWidth}
          aria-valuenow={ariaVal}
          data-chat-width-handle={side}
          data-resizing={isDragging ? "true" : undefined}
          title={t("chat.resizeWidthHint")}
          onPointerDown={(e) => onPointerDown(side, e)}
          onDoubleClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            handleReset(side);
          }}
          onKeyDown={(e) => onHandleKeyDown(side, e)}
          style={{
            left: `${x}px`,
            top: `${geometry.topOffset}px`,
            bottom: `${geometry.bottomOffset}px`,
          }}
          className="dsh-chat-width-handle group focus:outline-none"
        >
          <span aria-hidden="true" className="dsh-chat-width-line" />
          <span aria-hidden="true" className="dsh-chat-width-grip" />
          {showHud && hudState && (
            <div
              role="status"
              aria-live="polite"
              data-chat-width-hud="true"
              className={`dsh-chat-width-hud ${side === "left" ? "left-4" : "right-4"}`}
            >
              <span className="font-mono font-medium tabular-nums">{hudState.label}</span>
              <span className="text-tx-muted">· {t("chat.widthDoubleClickReset")}</span>
            </div>
          )}
        </div>
      );
    };

    return (
      <>
        {renderHandle("left", geometry.leftX)}
        {renderHandle("right", geometry.rightX)}
      </>
    );
  }
);

ChatWidthResizeHandles.displayName = "ChatWidthResizeHandles";
