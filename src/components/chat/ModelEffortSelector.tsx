import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { formatContextTokens } from "@/lib/contextStats";
import { useI18n } from "@/lib/i18n";
import { ProviderIcon } from "@/components/ui/ProviderIcon";
import { Tooltip } from "@/components/ui/Tooltip";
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

function effortCenter(progress: number): string {
  return `calc(${progress * 100}% + ${(1 - 2 * progress) * THUMB_RADIUS}px)`;
}

function effortToneClass(level: ThinkingLevel): string {
  return level === "off" ? "text-tx-secondary" : "text-accent-ink";
}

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
  const rootRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    track: HTMLDivElement;
    progressAt: (clientX: number) => number;
  } | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const openedByHoverRef = useRef(false);

  const [open, setOpen] = useState(false);
  const [effortMode, setEffortMode] = useState(false);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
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
    setOpen(false);
    setEffortMode(false);
  }, [clearCloseTimer, clearDrag]);

  const scheduleClose = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      if (dragStateRef.current) return;
      close();
    }, 120);
  }, [clearCloseTimer, close]);

  useEffect(() => clearCloseTimer, [clearCloseTimer]);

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
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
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
      if (event.isComposing || event.keyCode === 229) return;
      const targetEl = event.target as HTMLElement | null;
      if (targetEl?.closest(".xterm")) return;

      const mod = event.ctrlKey || event.metaKey;
      const keyLower = event.key.toLowerCase();

      if (mod && event.shiftKey && !event.altKey && keyLower === "i") {
        event.preventDefault();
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

      if (hasEffortSlider && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
        event.preventDefault();
        const delta = event.key === "ArrowRight" ? 1 : -1;
        const nextIdx = Math.min(
          thinkingOptions.length - 1,
          Math.max(0, currentThinkingIdx + delta)
        );
        if (nextIdx !== currentThinkingIdx) {
          commitThinkingIndex(nextIdx, false);
        }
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
  const thumbCenter = effortCenter(progress);
  const isOff = activeThinking?.value === "off";

  const previewProgress = (track: HTMLDivElement, position: number) => {
    // 连续位置交给轨道样式，只有跨档时才更新 React 里的档位预览。
    track.style.setProperty("--effort-drag-center", effortCenter(position));
    setDragIdx(Math.round(position * lastThinkingIdx));
  };

  const startDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (selectionPending.current || !event.isPrimary || event.button !== 0) return;
    const track = event.currentTarget;
    const rect = track.getBoundingClientRect();
    const left = rect.left + THUMB_RADIUS;
    const width = Math.max(1, rect.width - 2 * THUMB_RADIUS);
    const offset = event.clientX - (left + progress * width);
    const grabOffset = Math.abs(offset) <= THUMB_RADIUS ? offset : 0;
    const progressAt = (clientX: number) => Math.min(1, Math.max(0, (clientX - left - grabOffset) / width));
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
        if (suppressed) return;
        clearCloseTimer();
        if (!open) {
          openedByHoverRef.current = true;
          setEffortMode(false);
          setOpen(true);
        }
      }}
      onMouseLeave={() => {
        if (open) scheduleClose();
      }}
    >
      <Tooltip content="Ctrl+Shift+I / Ctrl+Shift+E" disabled={open}>
        <button
          type="button"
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
          aria-expanded={open}
        >
          {selected && <ProviderIcon model={selected} size={14} />}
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

      {open && (
        <div
          onClick={(e) => e.stopPropagation()}
          className={`pragent-model-popover absolute bottom-full right-0 z-40 mb-2 flex max-h-[min(68dvh,460px)] max-w-[100cqw] flex-col overflow-hidden rounded-2xl border border-bd-strong bg-elevated p-2 text-xs dsw-shadow-popover ${
            hasMultipleProviders ? "w-[384px]" : "w-[352px]"
          }`}
        >
          <div className="flex shrink-0 items-center justify-between px-2.5 pt-1 pb-2">
            <span className="pragent-model-heading text-[12px] font-semibold text-tx-secondary">
              {t("composer.modelHeading")}
            </span>
            {isScoped && (
              <span className="pragent-card-badge rounded-md bg-accent-subtle px-1.5 py-0.5 text-[11px] font-medium text-accent-ink">
                {t("composer.scopedBadge")}
              </span>
            )}
          </div>

          {models.length === 0 ? (
            <div className="px-2.5 py-8 text-center text-[12px] text-tx-secondary">
              {t("composer.noModelsHint")}
            </div>
          ) : (
            <div
              role="menu"
              aria-label={t("composer.modelHeading")}
              className={`pragent-model-list min-h-0 overflow-y-auto overscroll-contain ${
                hasMultipleProviders ? "[--model-row-height:50px]" : "[--model-row-height:36px]"
              }`}
            >
              {models.map((model) => {
                const isSelectedModel =
                  selected?.provider === model.provider && selected.id === model.id;
                const contextLabel = formatContextTokens(model.contextWindow);
                const providerName = providerNames.get(model.provider) || model.provider;

                return (
                  <button
                    key={`${model.provider}/${model.id}`}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelectedModel}
                    data-selected={isSelectedModel ? "true" : undefined}
                    disabled={busy}
                    onClick={() => void select(() => onSelectModel(model), true)}
                    title={
                      hasMultipleProviders
                        ? `${providerName} / ${model.id} · ${contextLabel}`
                        : `${model.id} · ${contextLabel}`
                    }
                    className="pragent-model-row grid min-h-[var(--model-row-height)] w-full grid-cols-[16px_minmax(0,1fr)_16px] items-center gap-2.5 rounded-[10px] px-2.5 py-[7px] text-left cursor-pointer"
                  >
                    <ProviderIcon model={model} size={16} />

                    <div className={`min-w-0 items-center gap-x-2 ${
                      hasMultipleProviders ? "grid grid-cols-[minmax(0,1fr)_auto] gap-y-[2px]" : "pragent-model-summary flex"
                    }`}>
                      <span className={`truncate text-[13px] leading-[18px] text-tx-primary ${
                        isSelectedModel ? "font-semibold" : "font-medium"
                      }`}>
                        {model.name}
                      </span>

                      {isSelectedModel && model.reasoning && activeThinking && (
                        <span
                          className={`shrink-0 text-[12px] font-medium ${effortToneClass(
                            activeThinking.value
                          )}`}
                        >
                          {activeThinking.label}
                        </span>
                      )}

                      {hasMultipleProviders ? (
                        <span className="col-span-2 flex min-w-0 items-baseline gap-1 text-[11.5px] leading-[16px] text-tx-secondary tabular-nums">
                          <span className="truncate">{providerName}</span>
                          <span className="shrink-0">· {contextLabel}</span>
                        </span>
                      ) : (
                        <span className="pragent-model-cap ml-auto shrink-0 rounded-[5px] border px-1.5 py-px text-[11px] leading-4 tabular-nums">
                          {contextLabel}
                        </span>
                      )}
                    </div>

                    {isSelectedModel && (
                      <Check
                        className="pragent-model-check h-4 w-4 text-accent"
                        strokeWidth={2}
                      />
                    )}
                  </button>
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
              className={`pragent-effort-box mt-2 shrink-0 rounded-xl border px-3 py-2.5 transition-colors ${
                effortMode
                  ? "border-accent/60 bg-surface/90 ring-1 ring-accent/20"
                  : "border-bd-subtle bg-surface/55"
              }`}
            >
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="pragent-effort-heading text-[12px] font-medium text-tx-secondary">
                  {t("composer.reasoningLevel")}
                </span>
                <span
                  className={`text-[12px] font-medium tabular-nums ${effortToneClass(
                    activeThinking.value
                  )}`}
                >
                  {activeThinking.label}
                </span>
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
                  const idx = Math.round(drag.progressAt(event.clientX) * lastThinkingIdx);
                  clearDrag();
                  commitThinkingIndex(idx);
                }}
                onPointerCancel={cancelPointerDrag}
                onLostPointerCapture={cancelPointerDrag}
                className="relative flex h-[28px] w-full touch-pan-y items-center select-none cursor-pointer"
              >
                {/* Minimal precision rail */}
                <div className="pragent-effort-rail pointer-events-none absolute inset-x-0 top-1/2 h-[4px] -translate-y-1/2 rounded-full bg-[color-mix(in_srgb,var(--ui-text-primary)_12%,transparent)]">
                  <div
                    data-off={isOff ? "true" : undefined}
                    className={`pragent-effort-rail-fill h-full rounded-full ${isOff ? "bg-tx-muted/50" : "bg-accent"}`}
                    style={{ width: isOff ? "0px" : `var(--effort-drag-center, ${progress === 1 ? "100%" : thumbCenter})` }}
                  />
                </div>

                {/* 轨道与逐档按钮是同组控件，不能把可聚焦按钮嵌在 slider 内。 */}
                <div
                  role="slider"
                  aria-label={t("composer.reasoningLevel")}
                  aria-valuemin={0}
                  aria-valuemax={thinkingOptions.length - 1}
                  aria-valuenow={displayIdx}
                  aria-valuetext={activeThinking.label}
                  tabIndex={0}
                  className="pointer-events-none absolute inset-0 flex items-center justify-between rounded-md px-[4px] focus-visible:outline-2 focus-visible:outline-accent"
                >
                  {thinkingOptions.map((opt, idx) => (
                    <span
                      key={opt.value}
                      data-active={idx <= displayIdx ? (isOff ? "off" : "true") : undefined}
                      className={`pragent-effort-stop size-[6px] rounded-full transition-colors ${
                        idx <= displayIdx
                          ? isOff
                            ? "bg-tx-muted"
                            : "bg-accent"
                          : "bg-bd-strong"
                      }`}
                    />
                  ))}
                </div>

                {/* Clean elevated thumb */}
                <div
                  data-off={isOff ? "true" : undefined}
                  className="pragent-effort-thumb pointer-events-none absolute top-1/2 z-[2] size-[14px] -translate-1/2 rounded-full border border-bd-strong/70 bg-elevated shadow-[0_1px_3px_rgba(0,0,0,0.28)] dark:bg-tx-primary"
                  style={{ left: `var(--effort-drag-center, ${thumbCenter})` }}
                />

                {/* 首尾各占半个刻度间距和半个滑块，点击与拖动都按刻度中点换档。 */}
                <div
                  role="menu"
                  aria-label={t("composer.reasoningLevel")}
                  aria-orientation="horizontal"
                  className="relative z-10 flex h-full w-full"
                >
                  {thinkingOptions.map((option, idx) => {
                    const isChecked = idx === currentThinkingIdx;
                    return (
                      <Tooltip
                        key={option.value}
                        content={option.label}
                        disabled={dragIdx !== null}
                        wrapperClassName="flex h-full flex-1 first:flex-[0.5_0_7px] last:flex-[0.5_0_7px]"
                      >
                        <button
                          type="button"
                          role="menuitemradio"
                          disabled={busy}
                          aria-checked={isChecked}
                          aria-label={option.label}
                          onClick={(event) => {
                            // 鼠标和触摸统一由轨道的 pointerup 提交，按钮只处理键盘激活。
                            if (event.detail === 0) commitThinkingIndex(idx);
                          }}
                          className="h-full w-full bg-transparent cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent rounded-full"
                        />
                      </Tooltip>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
