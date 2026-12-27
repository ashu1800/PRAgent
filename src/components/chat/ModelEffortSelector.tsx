import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { formatContextTokens } from "@/lib/contextStats";
import { useI18n } from "@/lib/i18n";
import { ProviderIcon } from "@/components/ui/ProviderIcon";
import { ModelFingerprintBadge, ModelFingerprintButton, TestingFingerprint } from "./ModelFingerprint";
import { useConfigStore } from "@/stores/useConfigStore";
import { exitTransition, springs } from "@/lib/motionTokens";
import { useMotionEnabled } from "@/lib/useMotionEnabled";
import { EffortSliderMotif, EffortThumbSparks } from "./EffortSliderMotif";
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

const THUMB_RADIUS = 16;
const THUMB_CLASS =
  "pragent-effort-thumb absolute left-0 top-1/2 size-8 rounded-full border";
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
  const fillRef = useRef<HTMLDivElement>(null);
  const motifWindowRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const railWidthRef = useRef(0);
  const visualPosRef = useRef(0);
  const velocityRef = useRef(0);
  const springTargetRef = useRef<number | null>(null);
  const springRafRef = useRef<number | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    track: HTMLDivElement;
    progressAt: (clientX: number) => number;
    moved: boolean;
    lastPos: number;
    lastTime: number;
  } | null>(null);
  const [open, setOpen] = useState(false);
  const [popoverMounted, setPopoverMounted] = useState(false);
  const [effortMode, setEffortMode] = useState(false);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const selectionPending = useRef(false);
  const [pendingSelection, setPendingSelection] = useState<ThinkingLevel | "model" | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const stopSpring = useCallback(() => {
    springTargetRef.current = null;
    if (springRafRef.current !== null) {
      window.cancelAnimationFrame(springRafRef.current);
      springRafRef.current = null;
    }
  }, []);

  // 直接更新三个叶子节点：滑块走 GPU translate3d，避开 CSS 变量继承重算与布局抖动。
  const applyVisualPos = useCallback((pos: number) => {
    const clamped = Math.min(1, Math.max(0, pos));
    visualPosRef.current = clamped;
    const width = railWidthRef.current || railRef.current?.offsetWidth || 0;
    if (width > 0) railWidthRef.current = width;
    if (thumbRef.current) {
      thumbRef.current.style.transform = `translate3d(${(clamped * width - THUMB_RADIUS).toFixed(2)}px, -50%, 0)`;
    }
    if (fillRef.current) {
      fillRef.current.style.width = `${(clamped * 100).toFixed(3)}%`;
    }
    if (motifWindowRef.current) {
      motifWindowRef.current.style.clipPath = `inset(0 ${((1 - clamped) * 100).toFixed(3)}% 0 0 round 999px)`;
    }
  }, []);

  const animateToPos = useCallback(
    (target: number, initialVelocity = 0) => {
      const clampedTarget = Math.min(1, Math.max(0, target));
      // 保留松手后正在运行的惯性吸附弹簧，避免 React 提交同目标值时清零初速度。
      if (
        springRafRef.current !== null &&
        springTargetRef.current !== null &&
        Math.abs(springTargetRef.current - clampedTarget) < 0.0005 &&
        initialVelocity === 0
      ) {
        return;
      }
      stopSpring();
      if (!motionEnabled || Math.abs(clampedTarget - visualPosRef.current) < 0.0005) {
        velocityRef.current = 0;
        applyVisualPos(clampedTarget);
        return;
      }
      springTargetRef.current = clampedTarget;
      velocityRef.current = Math.max(-4, Math.min(4, initialVelocity));
      const stiffness = 620;
      const damping = 50; // 临界阻尼（2*√620≈49.8），零回弹并在 ~320ms 内利落落位至精确终点。
      let lastNow = performance.now();
      const tick = (now: number) => {
        const dt = Math.min(0.032, Math.max(0.001, (now - lastNow) / 1000));
        lastNow = now;
        const pos = visualPosRef.current;
        const vel = velocityRef.current;
        const steps = dt > 0.012 ? 2 : 1;
        const h = dt / steps;
        let nextPos = pos;
        let nextVel = vel;
        for (let i = 0; i < steps; i++) {
          const acc = -stiffness * (nextPos - clampedTarget) - damping * nextVel;
          nextVel += acc * h;
          nextPos += nextVel * h;
        }
        // 不允许越过目标值往反方向回弹超出轨道边界。
        nextPos = Math.min(1, Math.max(0, nextPos));
        if (Math.abs(nextPos - clampedTarget) < 0.002 && Math.abs(nextVel) < 0.05) {
          velocityRef.current = 0;
          springTargetRef.current = null;
          springRafRef.current = null;
          applyVisualPos(clampedTarget);
          return;
        }
        velocityRef.current = nextVel;
        applyVisualPos(nextPos);
        springRafRef.current = window.requestAnimationFrame(tick);
      };
      springRafRef.current = window.requestAnimationFrame(tick);
    },
    [applyVisualPos, motionEnabled, stopSpring]
  );

  const clearDrag = useCallback((springBackTarget?: number) => {
    const drag = dragStateRef.current;
    if (!drag) return;
    dragStateRef.current = null;
    setDragIdx(null);
    if (springBackTarget !== undefined) animateToPos(springBackTarget, 0);
  }, [animateToPos]);

  useEffect(() => stopSpring, [stopSpring]);

  const close = useCallback(() => {
    stopSpring();
    clearDrag();
    if (rootRef.current?.contains(document.activeElement)) {
      triggerRef.current?.focus({ preventScroll: true });
    }
    setOpen(false);
    setEffortMode(false);
  }, [clearDrag, stopSpring]);

  // 关闭后保留一帧退场画面；重新打开时直接复用，不打断新状态。
  if (open && !popoverMounted) setPopoverMounted(true);
  const showPopover = open || (motionEnabled && popoverMounted);
  useEffect(() => {
    if (!open && !motionEnabled && popoverMounted) setPopoverMounted(false);
  }, [open, motionEnabled, popoverMounted]);

  // 用键盘从入口打开时，将焦点移到当前模型。
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!open || !list) return;
    const current = list.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? list.querySelector("button");
    current?.scrollIntoView({ block: "nearest" });
    if (triggerRef.current?.matches(":focus-visible")) {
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
  const isOff = activeThinking?.value === "off";
  // 各模型的最高档可能是 high、xhigh 或 max。
  const isMax = !isOff && displayIdx === lastThinkingIdx;
  const progressRef = useRef(progress);
  progressRef.current = progress;
  const hasSyncedOpenRef = useRef(false);

  // 弹窗打开或轨道宽度变化时使用 offsetWidth 精确对齐（不受弹窗 scale 入场影响）。
  useLayoutEffect(() => {
    if (!showPopover || !hasEffortSlider) {
      hasSyncedOpenRef.current = false;
      stopSpring();
      return;
    }
    const rail = railRef.current;
    if (!rail) return;
    const syncWidth = () => {
      const nextWidth = rail.offsetWidth;
      if (nextWidth > 0) railWidthRef.current = nextWidth;
      if (!dragStateRef.current) applyVisualPos(visualPosRef.current);
    };
    if (!hasSyncedOpenRef.current) {
      hasSyncedOpenRef.current = true;
      railWidthRef.current = rail.offsetWidth;
      applyVisualPos(progressRef.current);
    } else {
      syncWidth();
    }
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncWidth);
    ro.observe(rail);
    return () => ro.disconnect();
  }, [applyVisualPos, hasEffortSlider, showPopover, stopSpring, thinkingOptions.length]);

  useEffect(() => {
    if (!showPopover || !hasEffortSlider || dragStateRef.current) return;
    if (!hasSyncedOpenRef.current) return;
    animateToPos(progress, 0);
  }, [animateToPos, hasEffortSlider, progress, showPopover]);

  const previewProgress = (position: number, now: number) => {
    const clamped = Math.min(1, Math.max(0, position));
    const drag = dragStateRef.current;
    if (drag) {
      const dt = Math.max(0.004, (now - drag.lastTime) / 1000);
      const instantVel = (clamped - drag.lastPos) / dt;
      velocityRef.current = velocityRef.current * 0.65 + instantVel * 0.35;
      drag.lastPos = clamped;
      drag.lastTime = now;
    }
    applyVisualPos(clamped);
    const nextIdx = Math.round(clamped * lastThinkingIdx);
    setDragIdx((prev) => (prev === nextIdx ? prev : nextIdx));
  };

  const startDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (selectionPending.current || !event.isPrimary || event.button !== 0) return;
    const track = event.currentTarget;
    const rail = railRef.current;
    if (!rail) return;
    stopSpring();
    const { left, width } = rail.getBoundingClientRect();
    if (width <= 0) return;
    railWidthRef.current = rail.offsetWidth || width;
    const offset = event.clientX - (left + visualPosRef.current * width);
    const grabOffset = Math.abs(offset) <= THUMB_RADIUS ? offset : 0;
    const progressAt = (clientX: number) => Math.min(1, Math.max(0, (clientX - left - grabOffset) / width));
    const initialPos = progressAt(event.clientX);
    velocityRef.current = 0;
    dragStateRef.current = {
      pointerId: event.pointerId,
      track,
      progressAt,
      moved: false,
      lastPos: visualPosRef.current,
      lastTime: performance.now(),
    };
    track.setPointerCapture(event.pointerId);
    if (Math.abs(offset) <= THUMB_RADIUS) {
      previewProgress(initialPos, performance.now());
    } else {
      animateToPos(initialPos, 0);
      setDragIdx(Math.round(initialPos * lastThinkingIdx));
    }
  };

  const cancelPointerDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget && dragStateRef.current?.pointerId === event.pointerId) {
      clearDrag(progress);
    }
  };

  return (
    <div
      ref={rootRef}
      className="relative flex min-w-0 max-w-[clamp(204px,43cqw,280px)] @max-[540px]:static"
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close();
      }}
    >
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
            close();
            return;
          }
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

      {showPopover && (
        <m.div
          onClick={(e) => e.stopPropagation()}
          inert={!open}
          aria-hidden={!open || undefined}
          initial={motionEnabled ? "hidden" : false}
          animate={motionEnabled ? (open ? "enter" : "exit") : "enter"}
          variants={POPOVER_VARIANTS}
          transition={open ? springs.snappy : exitTransition}
          onAnimationComplete={(definition) => {
            if (definition === "exit" && !openRef.current) setPopoverMounted(false);
          }}
          className={`pragent-model-popover absolute bottom-full left-0 z-40 mb-2 flex max-h-[72dvh] max-w-[100cqw] flex-col overflow-hidden p-1.5 text-xs dsw-shadow-popover origin-bottom-left ${
            hasMultipleProviders ? "w-[344px]" : "w-[320px]"
          }${open ? "" : " pointer-events-none"}`}
        >
          <div className="flex shrink-0 items-center justify-between gap-2 px-2 pt-0.5 pb-1.5">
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
            <div className="px-2 py-4 text-center text-[12px] text-tx-secondary">
              {t("composer.noModelsHint")}
            </div>
          ) : (
            <div
              ref={listRef}
              role="menu"
              aria-label={t("composer.modelHeading")}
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
                      <ProviderIcon model={model} size={16} className="justify-self-center" />
                      <span className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 pr-3">
                        <span className="pragent-model-name flex min-w-0 items-center gap-1 text-[13px] leading-[18px] text-tx-primary">
                          <span className={`truncate ${isSelectedModel ? "font-semibold" : "font-medium"}`}>
                            {model.name}
                          </span>
                          {isSelectedModel && (
                            <m.span
                              className="pragent-model-check inline-flex shrink-0"
                              initial={motionEnabled ? { scale: 0.84, opacity: 0 } : false}
                              animate={{ scale: 1, opacity: 1 }}
                              transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
                            >
                              <Check className="shrink-0" size={15} strokeWidth={2.4} aria-hidden="true" />
                            </m.span>
                          )}
                        </span>
                        {hasMultipleProviders && (
                          <span className="truncate text-[11.5px] leading-4 text-tx-secondary">{providerName}</span>
                        )}
                      </span>
                      <span className="pragent-model-cap justify-self-end text-[11.5px] leading-4 text-tx-secondary tabular-nums">
                        {contextLabel}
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
              className="pragent-effort-box mt-1.5 shrink-0 px-2 pt-2.5 pb-1.5 transition-colors"
            >
              <div className="mb-2.5 flex items-center justify-between gap-2">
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
                    stopSpring();
                    drag.moved = true;
                    previewProgress(drag.progressAt(event.clientX), performance.now());
                  }
                }}
                onPointerUp={(event) => {
                  const drag = dragStateRef.current;
                  if (drag?.pointerId !== event.pointerId) return;
                  const position = drag.progressAt(event.clientX);
                  const idx = Math.round(position * lastThinkingIdx);
                  const target = lastThinkingIdx > 0 ? idx / lastThinkingIdx : 1;
                  const releaseVel = drag.moved ? velocityRef.current : 0;
                  const wasMoved = drag.moved;
                  dragStateRef.current = null;
                  setDragIdx(null);
                  if (wasMoved) applyVisualPos(position);
                  animateToPos(target, releaseVel);
                  commitThinkingIndex(idx);
                }}
                onPointerCancel={cancelPointerDrag}
                onLostPointerCapture={cancelPointerDrag}
                className={`relative h-[60px] touch-pan-y select-none ${dragIdx !== null ? "cursor-grabbing" : "cursor-pointer"}`}
              >
                <div
                  ref={railRef}
                  className="pragent-effort-rail pointer-events-none absolute top-[18px] -translate-y-1/2"
                  data-max={isMax || undefined}
                  style={{ insetInline: `${50 / thinkingOptions.length}%` }}
                >
                  <div ref={fillRef} className="pragent-effort-rail-fill h-full" style={{ width: `${progress * 100}%` }} />
                  <div
                    ref={motifWindowRef}
                    aria-hidden="true"
                    className="pragent-effort-motif-window pointer-events-none absolute inset-0"
                    style={{ clipPath: `inset(0 ${(1 - progress) * 100}% 0 0 round 999px)` }}
                  >
                    <EffortSliderMotif isMax={isMax} />
                  </div>
                  {/* 刻度容器外扩半个点宽以对齐中间档位，首尾圆点单独向轨道内收。 */}
                  <div
                    role="slider"
                    aria-label={t("composer.reasoningLevel")}
                    aria-valuemin={0}
                    aria-valuemax={lastThinkingIdx}
                    aria-valuenow={displayIdx}
                    aria-valuetext={activeThinking.label}
                    tabIndex={0}
                    className="absolute -inset-x-[2px] top-1/2 flex h-[20px] -translate-y-1/2 items-center justify-between rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                  >
                    {thinkingOptions.map((opt, idx) => (
                      <span
                        key={opt.value}
                        data-active={(!isOff && idx <= displayIdx) || undefined}
                        className="pragent-effort-stop size-1 rounded-full transition-colors first:translate-x-[8px] last:-translate-x-[8px]"
                      />
                    ))}
                  </div>
                  <div ref={thumbRef} data-off={isOff || undefined} className={THUMB_CLASS}>
                    {isMax && <EffortThumbSparks />}
                  </div>
                </div>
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
                      className="pragent-effort-option @container flex min-w-0 flex-1 cursor-pointer items-center justify-center rounded-md pt-[40px] text-[11px] leading-4 focus-visible:outline-2 focus-visible:outline-accent"
                    >
                      {option.value === "medium" && option.label.toLowerCase() === "medium"
                        ? <span>{option.label.slice(0, 3)}<span className="@max-[44px]:hidden">{option.label.slice(3)}</span></span>
                        : option.label}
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
