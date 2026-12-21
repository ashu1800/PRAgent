import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { formatContextTokens } from "@/lib/contextStats";
import { useI18n } from "@/lib/i18n";
import { ProviderIcon } from "@/components/ui/ProviderIcon";
import { Tooltip } from "@/components/ui/Tooltip";
import { ModelFingerprintBadge, ModelFingerprintButton, TestingFingerprint } from "./ModelFingerprint";
import { useConfigStore } from "@/stores/useConfigStore";
import { durations, exitTransition, springs } from "@/lib/motionTokens";
import { useMotionEnabled } from "@/lib/useMotionEnabled";
import * as m from "motion/react-m";
import type { ResolvedModel, ThinkingLevel } from "@/types/ipc";

export interface ThinkingOption {
  value: ThinkingLevel;
  label: string;
}

interface ModelEffortSelectorProps {
  models: ResolvedModel[];
  selected: ResolvedModel | null;
  unlistedModelId?: string;
  hasMultipleProviders: boolean;
  providerNames: ReadonlyMap<string, string>;
  isScoped: boolean;
  thinkingLevel: ThinkingLevel;
  thinkingOptions: ThinkingOption[];
  suppressed?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSelectModel: (model: ResolvedModel) => Promise<void>;
  onSelectThinking: (level: ThinkingLevel) => Promise<void>;
  onError: (message: string) => void;
}

const THUMB_RADIUS = 7;
const THUMB_CLASS =
  "pragent-effort-thumb absolute top-1/2 size-[14px] -translate-1/2 rounded-full border";
const POPOVER_VARIANTS = {
  hidden: { scale: 0.97, y: 8 },
  enter: { opacity: 1, scale: 1, y: 0 },
  exit: { opacity: 0, scale: 0.96, y: 6 },
};

export const ModelEffortSelector: React.FC<ModelEffortSelectorProps> = ({
  models,
  selected,
  unlistedModelId,
  hasMultipleProviders,
  providerNames,
  isScoped,
  thinkingLevel,
  thinkingOptions,
  suppressed = false,
  onOpenChange,
  onSelectModel,
  onSelectThinking,
  onError,
}) => {
  const { t } = useI18n();
  const motionEnabled = useMotionEnabled();
  const fingerprints = useConfigStore((s) => s.bundle?.modelFingerprints);
  const testingSelected = useConfigStore(({ fingerprintTest }) =>
    fingerprintTest !== null && fingerprintTest.provider === selected?.provider && fingerprintTest.modelId === selected.id
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    track: HTMLDivElement;
    progressAt: (clientX: number) => number;
  } | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const openedByHoverRef = useRef(false);
  const hoverPendingRef = useRef(false);

  const [open, setOpen] = useState(false);
  const [popoverMounted, setPopoverMounted] = useState(false);
  const [effortMode, setEffortMode] = useState(false);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [releaseSnap, setReleaseSnap] = useState<{ from: string; to: string } | null>(null);
  const selectionPending = useRef(false);
  const [pendingSelection, setPendingSelection] = useState<ThinkingLevel | "model" | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const clearDrag = useCallback(() => {
    const drag = dragStateRef.current;
    if (!drag) return;
    dragStateRef.current = null;
    drag.track.style.removeProperty("--effort-drag-center");
    setDragIdx(null);
  }, []);

  const close = useCallback(() => {
    clearCloseTimer();
    clearDrag();
    openedByHoverRef.current = false;
    if (rootRef.current?.contains(document.activeElement)) {
      triggerRef.current?.focus({ preventScroll: true });
    }
    setOpen(false);
    setEffortMode(false);
    setReleaseSnap(null);
  }, [clearCloseTimer, clearDrag]);

  const scheduleClose = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      if (dragStateRef.current) return;
      close();
    }, durations.fast);
  }, [clearCloseTimer, close]);

  useEffect(() => clearCloseTimer, [clearCloseTimer]);

  // 关闭后保留一帧退场画面；重新打开时直接复用，不打断新状态。
  if (open && !popoverMounted) setPopoverMounted(true);
  const showPopover = open || (motionEnabled && popoverMounted);
  useEffect(() => {
    if (!open && !motionEnabled && popoverMounted) setPopoverMounted(false);
  }, [open, motionEnabled, popoverMounted]);

  // 悬停预览不抢输入焦点，键盘从入口打开时则落在当前模型上。
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!open || !list) return;
    const current = list.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? list.querySelector("button");
    current?.scrollIntoView({ block: "nearest" });
    if (!openedByHoverRef.current && triggerRef.current?.matches(":focus-visible")) {
      current?.focus({ preventScroll: true });
    }
  }, [open]);

  useEffect(() => {
    onOpenChangeRef.current?.(open);
  }, [open]);

  useEffect(() => {
    if (suppressed && open) close();
  }, [suppressed, open, close]);

  // Fall back to the nearest supported tier, never to option 0 ("off"): an unsupported
  // level (stale session after a catalog change) must not read as reasoning disabled.
  const displayedLevel = pendingSelection === "model" ? thinkingLevel : pendingSelection ?? thinkingLevel;
  const exactThinkingIdx = thinkingOptions.findIndex(({ value }) => value === displayedLevel);
  const currentThinkingIdx =
    exactThinkingIdx >= 0
      ? exactThinkingIdx
      : thinkingOptions.length > 1
        ? thinkingOptions.length - 1
        : 0;
  const displayIdx = dragIdx ?? currentThinkingIdx;
  const activeThinking = thinkingOptions[displayIdx] ?? thinkingOptions[0];
  const hasEffortSlider = Boolean(selected?.reasoning && thinkingOptions.length > 1);
  const busy = pendingSelection !== null;

  const select = useCallback(async (
    action: () => Promise<void>,
    shouldClose: boolean,
    selection: ThinkingLevel | "model" = "model",
  ) => {
    if (selectionPending.current || dragStateRef.current) return;
    // 禁用当前按钮会让焦点落到页面主体；提交前归还，避免保存完成后抢走新焦点。
    if (rootRef.current?.querySelector(":focus-visible")) {
      const nextFocus = shouldClose ? triggerRef.current : railRef.current?.querySelector<HTMLElement>('[role="slider"]');
      nextFocus?.focus({ preventScroll: true });
    }
    selectionPending.current = true;
    setPendingSelection(selection);
    try {
      await action();
      if (shouldClose) close();
    } catch (err) {
      onError(String(err));
    } finally {
      selectionPending.current = false;
      setPendingSelection(null);
    }
  }, [close, onError]);

  const commitThinkingIndex = useCallback(
    (idx: number, shouldClose = false) => {
      const opt = thinkingOptions[idx];
      if (!opt) return;
      void select(() => onSelectThinking(opt.value), shouldClose, opt.value);
    },
    [thinkingOptions, onSelectThinking, select]
  );

  // Outside click / Escape dismissal without a blocking full-screen backdrop
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        close();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229 && !document.body.hasAttribute("data-modal-open")) {
        event.preventDefault();
        event.stopPropagation();
        if (rootRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
        close();
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, close]);

  const openRef = useRef(open);
  openRef.current = open;
  const effortModeRef = useRef(effortMode);
  effortModeRef.current = effortMode;

  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const targetEl = event.target as HTMLElement | null;
      if (targetEl?.closest(".xterm") || document.body.hasAttribute("data-modal-open")) return;

      const mod = event.ctrlKey || event.metaKey;
      const keyLower = event.key.toLowerCase();

      if (mod && event.shiftKey && !event.altKey && keyLower === "i") {
        event.preventDefault();
        if (event.repeat) return;
        if (openRef.current) {
          close();
        } else {
          openedByHoverRef.current = false;
          setEffortMode(false);
          setOpen(true);
        }
        return;
      }

      if (mod && event.shiftKey && !event.altKey && keyLower === "e") {
        if (!selected?.reasoning || thinkingOptions.length <= 1) return;
        event.preventDefault();
        if (event.repeat) return;
        if (openRef.current && effortModeRef.current) {
          close();
        } else {
          openedByHoverRef.current = false;
          setEffortMode(true);
          setOpen(true);
        }
        return;
      }

      if (!open || event.ctrlKey || event.metaKey || event.altKey) return;
      // Opened via Ctrl+Shift+I the focus can still sit in the composer; digits and arrows typed
      // there must reach the textarea instead of switching model / reasoning level.
      if (
        targetEl?.closest(
          "input, textarea, select, [contenteditable]:not([contenteditable='false'])"
        )
      ) {
        return;
      }

      const { key } = event;
      const vertical = key === "ArrowDown" || key === "ArrowUp";
      const jump = key === "Home" || key === "End";
      const effort = targetEl?.closest(".pragent-effort-box");
      if (hasEffortSlider && (key === "ArrowLeft" || key === "ArrowRight" || (effort && (vertical || jump)))) {
        event.preventDefault();
        const delta = key === "ArrowRight" || key === "ArrowUp" ? 1 : -1;
        const next = key === "Home" ? 0 : key === "End" ? thinkingOptions.length - 1 : currentThinkingIdx + delta;
        railRef.current?.querySelector<HTMLElement>('[role="slider"]')?.focus({ preventScroll: true });
        if (next !== currentThinkingIdx) commitThinkingIndex(next);
        return;
      }

      if ((vertical || jump) && listRef.current && rootRef.current?.contains(targetEl)) {
        event.preventDefault();
        const rows = Array.from(listRef.current.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'));
        const index = rows.findIndex((row) => row.parentElement?.contains(targetEl));
        const next = key === "Home" ? 0 : key === "End" ? rows.length - 1
          : index < 0 ? rows.findIndex((row) => row.ariaChecked === "true")
          : index + (key === "ArrowDown" ? 1 : -1);
        const row = rows[Math.min(rows.length - 1, Math.max(0, next))];
        row.focus({ preventScroll: true });
        row.scrollIntoView({ block: "nearest" });
        return;
      }

      if (/^[1-9]$/.test(event.key)) {
        const idx = Number(event.key) - 1;
        if (effortMode && hasEffortSlider) {
          if (!thinkingOptions[idx]) return;
          event.preventDefault();
          commitThinkingIndex(idx, true);
        } else {
          const model = models[idx];
          if (!model) return;
          event.preventDefault();
          void select(() => onSelectModel(model), true);
        }
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => window.removeEventListener("keydown", onGlobalKeyDown);
  }, [
    open,
    effortMode,
    models,
    thinkingOptions,
    currentThinkingIdx,
    hasEffortSlider,
    selected?.reasoning,
    onSelectModel,
    commitThinkingIndex,
    select,
    close,
  ]);

  const lastThinkingIdx = thinkingOptions.length - 1;
  const progress = lastThinkingIdx > 0 ? currentThinkingIdx / lastThinkingIdx : 1;
  const targetCenter = `${progress * 100}%`;
  const isOff = activeThinking?.value === "off";
  // 拖动时指针直接控制预览变量。松手后 Motion 从实际落点驱动吸附，
  // 滑块和填充读取同一个中心值，只有跨档才需要 React 更新文本。
  const snapped = motionEnabled ? `var(--effort-snap-center, ${targetCenter})` : targetCenter;
  const thumbCenter = `var(--effort-drag-center, ${snapped})`;
  const center = releaseSnap?.to === targetCenter ? [releaseSnap.from, releaseSnap.to] : targetCenter;
  const previewProgress = (track: HTMLDivElement, position: number) => {
    track.style.setProperty("--effort-drag-center", `${position * 100}%`);
    setDragIdx(Math.round(position * lastThinkingIdx));
  };

  const startDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (selectionPending.current || !event.isPrimary || event.button !== 0) return;
    const track = event.currentTarget;
    // 轨道两端就是首尾档的中心，按同一组坐标计算点击、拖动和松手吸附。
    const { left, width } = railRef.current!.getBoundingClientRect();
    const offset = event.clientX - (left + progress * width);
    const grabOffset = Math.abs(offset) <= THUMB_RADIUS ? offset : 0;
    const progressAt = (clientX: number) => Math.min(1, Math.max(0, (clientX - left - grabOffset) / width));
    setReleaseSnap(null);
    dragStateRef.current = { pointerId: event.pointerId, track, progressAt };
    track.setPointerCapture(event.pointerId);
    previewProgress(track, progressAt(event.clientX));
  };

  const cancelPointerDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget && dragStateRef.current?.pointerId === event.pointerId) clearDrag();
  };

  return (
    <div
      ref={rootRef}
      className="relative flex min-w-0 max-w-[clamp(204px,43cqw,280px)] @max-[540px]:static"
      onMouseEnter={() => {
        clearCloseTimer();
        hoverPendingRef.current = !suppressed && !open;
      }}
      onMouseMove={() => {
        // 提问卡收起时，输入框会移动到静止的鼠标下。等鼠标真正移入后再预览一次。
        if (!hoverPendingRef.current) return;
        hoverPendingRef.current = false;
        if (suppressed || open) return;
        openedByHoverRef.current = true;
        setEffortMode(false);
        setOpen(true);
      }}
      onMouseLeave={() => {
        if (open && openedByHoverRef.current) scheduleClose();
      }}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close();
      }}
    >
      <Tooltip content={hasEffortSlider ? "Ctrl+Shift+I / Ctrl+Shift+E" : "Ctrl+Shift+I"} disabled={open}>
        <button
          ref={triggerRef}
          type="button"
          onKeyDown={(event) => {
            if (!open && !suppressed && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
              event.preventDefault();
              setOpen(true);
            }
          }}
          onClick={(e) => {
            e.stopPropagation();
            if (suppressed) return;
            if (open) {
              if (openedByHoverRef.current) {
                openedByHoverRef.current = false;
                return;
              }
              close();
              return;
            }
            openedByHoverRef.current = false;
            setEffortMode(false);
            setOpen(true);
          }}
          className="pragent-composer-pill pragent-model-trigger inline-flex h-7 max-w-full items-center gap-1.5 pl-2 pr-2.5 text-[12px] leading-4 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
          aria-haspopup="menu"
          aria-keyshortcuts="Control+Shift+I"
          aria-expanded={open}
          aria-description={testingSelected ? t("fingerprint.title") : undefined}
        >
          {selected && (testingSelected && !open
            ? <TestingFingerprint size={14} />
            : <ProviderIcon model={selected} size={14} />)}
          <span
            className={`min-w-0 max-w-[172px] truncate font-medium ${
              selected || unlistedModelId ? "text-tx-primary" : "text-tx-secondary"
            }`}
          >
            {selected?.name ?? unlistedModelId ?? t("composer.noModel")}
          </span>
          {selected?.reasoning && activeThinking && (
            <span
              className={`pragent-model-effort shrink-0 text-[11.5px] ${
                activeThinking.value === "off"
                  ? "font-medium text-tx-secondary"
                  : "font-semibold text-accent-ink"
              }`}
            >
              {activeThinking.label}
            </span>
          )}
          <ChevronDown className="h-3 w-3 shrink-0 text-tx-tertiary" strokeWidth={1.7} />
        </button>
      </Tooltip>

      {showPopover && (
        <m.div
          onClick={(e) => e.stopPropagation()}
          onFocus={() => {
            clearCloseTimer();
            openedByHoverRef.current = false;
          }}
          inert={!open}
          aria-hidden={!open || undefined}
          initial={motionEnabled ? "hidden" : false}
          animate={motionEnabled ? (open ? "enter" : "exit") : "enter"}
          variants={POPOVER_VARIANTS}
          transition={open ? springs.snappy : exitTransition}
          onAnimationComplete={(definition) => {
            if (definition === "exit" && !openRef.current) setPopoverMounted(false);
          }}
          className={`pragent-model-popover @container absolute bottom-full right-0 z-40 mb-2 flex max-h-[min(72dvh,460px)] max-w-[100cqw] flex-col overflow-hidden rounded-2xl border border-bd-strong bg-elevated p-2 text-xs dsw-shadow-popover origin-bottom-right ${
            hasMultipleProviders ? "w-[424px]" : "w-[396px]"
          }${open ? "" : " pointer-events-none"}`}
        >
          <div className="flex shrink-0 items-center justify-between gap-2 px-[10px] pt-1 pb-2">
            <span className="pragent-model-heading text-[12px] font-semibold text-tx-secondary">
              {t("composer.modelHeading")}
            </span>
            {isScoped ? (
              <span className="pragent-card-badge rounded-md bg-accent-subtle px-1.5 py-0.5 text-[11px] font-medium text-accent-ink">
                {t("composer.scopedBadge")}
              </span>
            ) : (
              <kbd className="font-sans text-[11px] text-tx-secondary">Ctrl+Shift+I</kbd>
            )}
          </div>

          {models.length === 0 ? (
            <div className="px-2.5 py-8 text-center text-[12px] text-tx-secondary">
              {t("composer.noModelsHint")}
            </div>
          ) : (
            <div
              ref={listRef}
              role="menu"
              aria-label={t("composer.modelHeading")}
              data-multi={hasMultipleProviders || undefined}
              className="pragent-model-list min-h-0 overflow-y-auto overscroll-contain"
            >
              {models.map((model) => {
                const isSelectedModel =
                  selected?.provider === model.provider && selected.id === model.id;
                const contextLabel = formatContextTokens(model.contextWindow);
                const providerName = providerNames.get(model.provider) || model.provider;
                const modelTitle = `${hasMultipleProviders ? `${providerName} / ` : ""}${model.id} · ${contextLabel}`;
                const result = fingerprints?.find((r) => r.provider === model.provider && r.modelId === model.id);

                return (
                  <div
                    key={JSON.stringify([model.provider, model.id])}
                    role="none"
                    data-selected={isSelectedModel ? "true" : undefined}
                    className="pragent-model-row"
                  >
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={isSelectedModel}
                      disabled={busy}
                      onClick={() => void select(() => onSelectModel(model), true)}
                      title={model.name === model.id ? modelTitle : `${modelTitle}\n${model.name}`}
                      className="pragent-model-select min-w-0 cursor-pointer text-left"
                    >
                      <ProviderIcon model={model} size={16} className="row-span-full justify-self-center" />
                      <span className="pragent-model-name flex min-w-0 items-center gap-1.5 text-[13px] leading-[18px] text-tx-primary">
                        <span className={`truncate ${isSelectedModel ? "font-semibold" : "font-medium"}`}>
                          {model.name}
                        </span>
                        {isSelectedModel && (
                          <m.span
                            className="pragent-model-check inline-flex shrink-0"
                            initial={motionEnabled ? { scale: 0.4, opacity: 0, rotate: -24 } : false}
                            animate={{ scale: 1, opacity: 1, rotate: 0 }}
                            transition={springs.precise}
                          >
                            <Check className="shrink-0" size={15} strokeWidth={2.4} aria-hidden="true" />
                          </m.span>
                        )}
                      </span>
                      <span className="pragent-model-meta flex min-w-0 items-baseline gap-1 text-[11.5px] leading-4 text-tx-secondary">
                        {hasMultipleProviders && <span className="truncate">{providerName}</span>}
                        <span className="pragent-model-cap shrink-0 tabular-nums">
                          {hasMultipleProviders && "· "}{contextLabel}
                        </span>
                      </span>
                      {result && <ModelFingerprintBadge result={result} disabled={busy} />}
                    </button>
                    <ModelFingerprintButton
                      model={model}
                      name={hasMultipleProviders ? `${providerName} / ${model.name}` : model.name}
                      result={result}
                      disabled={busy}
                    />
                  </div>
                );
              })}
            </div>
          )}

          {hasEffortSlider && activeThinking && (
            <div
              role="group"
              aria-label={t("composer.reasoningLevel")}
              data-effort-mode={effortMode ? "true" : undefined}
              data-dragging={dragIdx !== null || undefined}
              aria-keyshortcuts="Control+Shift+E"
              className="pragent-effort-box mt-2 shrink-0 border px-[10px] py-2 transition-colors"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="pragent-effort-heading text-[12px] font-semibold text-tx-secondary">
                  {t("composer.reasoningLevel")}
                </span>
                <kbd className="font-sans text-[11px] text-tx-secondary">Ctrl+Shift+E</kbd>
              </div>

              <div
                onPointerDown={startDrag}
                onPointerMove={(event) => {
                  const drag = dragStateRef.current;
                  if (drag?.pointerId === event.pointerId) {
                    previewProgress(event.currentTarget, drag.progressAt(event.clientX));
                  }
                }}
                onPointerUp={(event) => {
                  const drag = dragStateRef.current;
                  if (drag?.pointerId !== event.pointerId) return;
                  const position = drag.progressAt(event.clientX);
                  const idx = Math.round(position * lastThinkingIdx);
                  if (motionEnabled && lastThinkingIdx > 0) {
                    setReleaseSnap({ from: `${position * 100}%`, to: `${(idx / lastThinkingIdx) * 100}%` });
                  }
                  clearDrag();
                  commitThinkingIndex(idx);
                }}
                onPointerCancel={cancelPointerDrag}
                onLostPointerCapture={cancelPointerDrag}
                className="relative mt-1 h-[44px] touch-pan-y select-none"
              >
                <m.div
                  ref={railRef}
                  initial={false}
                  animate={{ "--effort-snap-center": center }}
                  transition={motionEnabled ? springs.precise : { duration: 0 }}
                  onAnimationComplete={() => setReleaseSnap(null)}
                  className="pragent-effort-rail pointer-events-none absolute top-[14px] -translate-y-1/2"
                  style={{ insetInline: `${50 / thinkingOptions.length}%` }}
                >
                  <div className="pragent-effort-rail-fill h-full" style={{ width: isOff ? "0px" : thumbCenter }} />
                  {/* 滑杆和逐档按钮平级，刻度与下方等宽的点击区共用中心线。 */}
                  <div
                    role="slider"
                    aria-label={t("composer.reasoningLevel")}
                    aria-valuemin={0}
                    aria-valuemax={lastThinkingIdx}
                    aria-valuenow={displayIdx}
                    aria-valuetext={activeThinking.label}
                    tabIndex={0}
                    className="absolute -inset-x-[3px] top-1/2 flex h-[20px] -translate-y-1/2 items-center justify-between rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                  >
                    {thinkingOptions.map((opt, idx) => (
                      <span
                        key={opt.value}
                        data-active={(!isOff && idx <= displayIdx) || undefined}
                        className="pragent-effort-stop size-[6px] rounded-full transition-colors"
                      />
                    ))}
                  </div>
                  <div data-off={isOff || undefined} className={THUMB_CLASS} style={{ left: thumbCenter }} />
                </m.div>
                <div
                  role="menu"
                  aria-label={t("composer.reasoningLevel")}
                  aria-orientation="horizontal"
                  className="relative flex h-full"
                >
                  {thinkingOptions.map((option, idx) => (
                    <button
                      key={option.value}
                      type="button"
                      role="menuitemradio"
                      disabled={busy}
                      aria-checked={idx === currentThinkingIdx}
                      aria-label={option.label}
                      data-active={idx === displayIdx || undefined}
                      onClick={(event) => {
                        // 鼠标和触摸统一由轨道的 pointerup 提交，按钮只处理键盘激活。
                        if (event.detail === 0) commitThinkingIndex(idx);
                      }}
                      className="pragent-effort-option @container flex min-w-0 flex-1 cursor-pointer items-center justify-center rounded-md pt-[26px] text-[11px] leading-4 focus-visible:outline-2 focus-visible:outline-accent"
                    >
                      {option.value === "medium" ? <span>Med<span className="@max-[44px]:hidden">ium</span></span> : option.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </m.div>
      )}
    </div>
  );
};
