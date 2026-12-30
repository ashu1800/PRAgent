import React, { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  applyDomComposerWidth,
  clampComposerWidth,
  MAX_COMPOSER_WIDTH,
  MIN_COMPOSER_WIDTH,
} from "@/lib/experiencePrefs";
import { useI18n } from "@/lib/i18n";
import { useAppStore } from "@/stores/useAppStore";

export type ComposerResizeSide = "left" | "right";

interface ComposerWidthResizeHandlesProps {
  rootRef: React.RefObject<HTMLDivElement | null>;
  shellRef: React.RefObject<HTMLDivElement | null>;
}

interface ComposerHandleGeometry {
  width: number;
  maxWidth: number;
}

const KEYBOARD_STEP_PX = 24;
const KEYBOARD_FAST_STEP_PX = 64;

function measureComposerGeometry(
  rootEl: HTMLDivElement | null,
  shellEl: HTMLDivElement | null
): ComposerHandleGeometry | null {
  if (!shellEl) return null;
  const rect = shellEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;

  let available = window.innerWidth;
  const container =
    rootEl?.closest<HTMLElement>(".dsw-composer-seat") ??
    rootEl?.parentElement?.parentElement;
  if (container) {
    const style = getComputedStyle(container);
    const padLeft = parseFloat(style.paddingLeft) || 0;
    const padRight = parseFloat(style.paddingRight) || 0;
    const inner = container.clientWidth - padLeft - padRight;
    if (inner > 0) available = inner;
  }
  if (available < MIN_COMPOSER_WIDTH) return null;

  const maxWidth = Math.max(
    MIN_COMPOSER_WIDTH,
    Math.min(MAX_COMPOSER_WIDTH, Math.floor(available))
  );
  return { width: Math.round(rect.width), maxWidth };
}

function sameGeometry(a: ComposerHandleGeometry | null, b: ComposerHandleGeometry | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.width === b.width && a.maxWidth === b.maxWidth;
}

/**
 * Left/right border drag handles for the composer card. They adjust only
 * `--dsh-composer-card-max-width` and persist `composerWidth` in experience prefs.
 */
export const ComposerWidthResizeHandles: React.FC<ComposerWidthResizeHandlesProps> = memo(
  ({ rootRef, shellRef }) => {
    const { t } = useI18n();
    const customWidth = useAppStore((s) => s.experience.composerWidth ?? null);
    const setExperiencePrefs = useAppStore((s) => s.setExperiencePrefs);

    const [geometry, setGeometry] = useState<ComposerHandleGeometry | null>(null);
    const [activeSide, setActiveSide] = useState<ComposerResizeSide | null>(null);
    const [hudState, setHudState] = useState<{ side: ComposerResizeSide; label: string } | null>(null);
    const dragCleanupRef = useRef<(() => void) | null>(null);
    const hudLabelRef = useRef<HTMLSpanElement | null>(null);
    const hudTimerRef = useRef<number | null>(null);
    const geometryRef = useRef<ComposerHandleGeometry | null>(null);

    const clearHudTimer = useCallback(() => {
      if (hudTimerRef.current !== null) {
        window.clearTimeout(hudTimerRef.current);
        hudTimerRef.current = null;
      }
    }, []);

    const showTransientHud = useCallback(
      (side: ComposerResizeSide, label: string) => {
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
      const next = measureComposerGeometry(rootRef.current, shellRef.current);
      if (!sameGeometry(geometryRef.current, next)) {
        geometryRef.current = next;
        setGeometry(next);
      }
    }, [rootRef, shellRef]);

    useEffect(() => {
      remeasure();
      if (typeof ResizeObserver === "undefined") {
        window.addEventListener("resize", remeasure);
        return () => window.removeEventListener("resize", remeasure);
      }
      const ro = new ResizeObserver(remeasure);
      if (rootRef.current) ro.observe(rootRef.current);
      if (shellRef.current) ro.observe(shellRef.current);
      const container =
        rootRef.current?.closest<HTMLElement>(".dsw-composer-seat") ??
        rootRef.current?.parentElement?.parentElement;
      if (container) ro.observe(container);
      const onResize = () => remeasure();
      window.addEventListener("resize", onResize);
      return () => {
        ro.disconnect();
        window.removeEventListener("resize", onResize);
      };
    }, [remeasure, rootRef, shellRef, customWidth]);

    useEffect(() => {
      return () => {
        dragCleanupRef.current?.();
        clearHudTimer();
      };
    }, [clearHudTimer]);

    const handleReset = useCallback(
      (side: ComposerResizeSide) => {
        applyDomComposerWidth(null);
        setExperiencePrefs({ composerWidth: null });
        showTransientHud(side, t("chat.widthAuto"));
        requestAnimationFrame(remeasure);
      },
      [setExperiencePrefs, showTransientHud, t, remeasure]
    );

    const onPointerDown = useCallback(
      (side: ComposerResizeSide, e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        const shellEl = shellRef.current;
        const currentGeo = geometryRef.current;
        if (!shellEl || !currentGeo) return;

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
        const maxAllowed = Math.max(MIN_COMPOSER_WIDTH, currentGeo.maxWidth);
        const startWidth = Math.max(
          MIN_COMPOSER_WIDTH,
          Math.min(maxAllowed, Math.round(shellEl.getBoundingClientRect().width))
        );
        let latestWidth = startWidth;
        let rafId: number | null = null;
        let finished = false;

        const prevCursor = document.body.style.cursor;
        const prevSelect = document.body.style.userSelect;
        document.body.style.cursor = "ew-resize";
        document.body.style.userSelect = "none";
        document.documentElement.setAttribute("data-composer-resizing", "true");
        setActiveSide(side);
        setHudState({ side, label: `${startWidth}px` });

        const applyWidthFrame = (w: number) => {
          applyDomComposerWidth(w);
          if (hudLabelRef.current) hudLabelRef.current.textContent = `${w}px`;
        };

        const onMove = (pe: PointerEvent) => {
          if (finished) return;
          const dx = pe.clientX - startX;
          const rawTarget = side === "left" ? startWidth - dx * 2 : startWidth + dx * 2;
          latestWidth = Math.max(MIN_COMPOSER_WIDTH, Math.min(maxAllowed, Math.round(rawTarget)));
          if (rafId === null) {
            rafId = requestAnimationFrame(() => {
              rafId = null;
              applyWidthFrame(latestWidth);
            });
          }
        };

        const cleanup = (outcome: "cancel" | "commit" = "cancel") => {
          finished = true;
          if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
          }
          // 拖拽预览只写入根节点，卸载或取消时恢复当前偏好。
          if (outcome === "cancel") {
            applyDomComposerWidth(useAppStore.getState().experience.composerWidth);
          }
          document.body.style.cursor = prevCursor;
          document.body.style.userSelect = prevSelect;
          document.documentElement.removeAttribute("data-composer-resizing");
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
          cleanup("commit");
          const committed = clampComposerWidth(latestWidth);
          applyDomComposerWidth(committed);
          setExperiencePrefs({ composerWidth: committed });
          showTransientHud(side, `${committed}px`);
          requestAnimationFrame(remeasure);
        };

        const onCancel = () => {
          if (finished) return;
          cleanup();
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
      [shellRef, clearHudTimer, remeasure, setExperiencePrefs, showTransientHud]
    );

    const onHandleKeyDown = useCallback(
      (side: ComposerResizeSide, e: React.KeyboardEvent<HTMLDivElement>) => {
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
        const base = customWidth ?? currentGeo.width;
        const maxAllowed = Math.max(MIN_COMPOSER_WIDTH, currentGeo.maxWidth);
        const next = Math.max(
          MIN_COMPOSER_WIDTH,
          Math.min(maxAllowed, clampComposerWidth(base + delta))
        );
        applyDomComposerWidth(next);
        setExperiencePrefs({ composerWidth: next });
        showTransientHud(side, `${next}px`);
        requestAnimationFrame(remeasure);
      },
      [customWidth, handleReset, setExperiencePrefs, showTransientHud, remeasure]
    );

    if (!geometry) return null;

    const renderHandle = (side: ComposerResizeSide) => {
      const isDragging = activeSide === side;
      const showHud = hudState?.side === side;
      const ariaVal = Math.max(
        MIN_COMPOSER_WIDTH,
        Math.min(geometry.maxWidth, customWidth ?? geometry.width)
      );
      return (
        <div
          key={side}
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={t("composer.resizeWidthHandle")}
          aria-valuemin={MIN_COMPOSER_WIDTH}
          aria-valuemax={geometry.maxWidth}
          aria-valuenow={ariaVal}
          data-composer-width-handle={side}
          data-resizing={isDragging ? "true" : undefined}
          title={t("composer.resizeWidthHint")}
          onPointerDown={(e) => onPointerDown(side, e)}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            handleReset(side);
          }}
          onKeyDown={(e) => onHandleKeyDown(side, e)}
          style={{
            left: side === "left" ? 0 : "100%",
            top: 0,
            bottom: 0,
          }}
          className="dsh-chat-width-handle group focus:outline-none"
        >
          <span aria-hidden="true" className="dsh-chat-width-line" />
          <span aria-hidden="true" className="dsh-chat-width-grip" />
          {showHud && hudState && (
            <div
              role="status"
              aria-live="polite"
              data-composer-width-hud="true"
              className={`dsh-chat-width-hud ${side === "left" ? "left-4" : "right-4"}`}
            >
              <span ref={hudLabelRef} className="font-mono font-medium tabular-nums">{hudState.label}</span>
              <span className="text-tx-muted">· {t("chat.widthDoubleClickReset")}</span>
            </div>
          )}
        </div>
      );
    };

    return (
      <>
        {renderHandle("left")}
        {renderHandle("right")}
      </>
    );
  }
);

ComposerWidthResizeHandles.displayName = "ComposerWidthResizeHandles";
