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

function effortToneClass(level: ThinkingLevel): string {
  if (level === "off") return "text-tx-muted";
  return "text-accent";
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
  const trackRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    dragging: boolean;
    lastIdx: number;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);
  const openedByHoverRef = useRef(false);

  const [open, setOpen] = useState(false);
  const [effortMode, setEffortMode] = useState(false);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const selectionPending = useRef(false);
  const [selectionBusy, setSelectionBusy] = useState(false);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const close = useCallback(() => {
    clearCloseTimer();
    openedByHoverRef.current = false;
    setOpen(false);
    setEffortMode(false);
    setDragIdx(null);
  }, [clearCloseTimer]);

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
  const exactThinkingIdx = thinkingOptions.findIndex(({ value }) => value === thinkingLevel);
  const currentThinkingIdx =
    exactThinkingIdx >= 0
      ? exactThinkingIdx
      : thinkingOptions.length > 1
        ? thinkingOptions.length - 1
        : 0;
  const displayIdx = dragIdx ?? currentThinkingIdx;
  const activeThinking = thinkingOptions[displayIdx] ?? thinkingOptions[0];
  const hasEffortSlider = Boolean(selected?.reasoning && thinkingOptions.length > 1);
  const busy = selectionBusy;

  const select = useCallback(async (action: () => Promise<void>, shouldClose: boolean) => {
    if (selectionPending.current) return;
    selectionPending.current = true;
    setSelectionBusy(true);
    try {
      await action();
      if (shouldClose) close();
    } catch (err) {
      onError(String(err));
    } finally {
      selectionPending.current = false;
      setSelectionBusy(false);
    }
  }, [close, onError]);

  const commitThinkingIndex = useCallback(
    (idx: number, shouldClose = false) => {
      const opt = thinkingOptions[idx];
      if (!opt) return;
      void select(() => onSelectThinking(opt.value), shouldClose);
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
        const nextOpen = !openRef.current;
        openedByHoverRef.current = false;
        setEffortMode(false);
        setOpen(nextOpen);
        return;
      }

      if (mod && event.shiftKey && !event.altKey && keyLower === "e") {
        if (!selected?.reasoning || thinkingOptions.length <= 1) return;
        event.preventDefault();
        const nextEffort = !(openRef.current && effortModeRef.current);
        openedByHoverRef.current = false;
        setEffortMode(nextEffort);
        setOpen(nextEffort);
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
  ]);

  const idxFromClientX = (clientX: number): number => {
    const el = trackRef.current;
    if (!el || thinkingOptions.length <= 1) return 0;
    const rect = el.getBoundingClientRect();
    const usable = Math.max(1, rect.width - 28);
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left - 14) / usable));
    return Math.round(ratio * (thinkingOptions.length - 1));
  };

  const progress =
    thinkingOptions.length > 1 ? displayIdx / (thinkingOptions.length - 1) : 1;
  const isOff = activeThinking?.value === "off";

  return (
    <div
      ref={rootRef}
      className="relative"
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
          className="pragent-composer-pill inline-flex h-7 items-center gap-1.5 pl-2 pr-2.5 text-[12px] leading-4 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
          aria-haspopup="menu"
          aria-expanded={open}
        >
          {selected && <ProviderIcon model={selected} size={14} />}
          <span
            className={`max-w-[128px] sm:max-w-[172px] truncate font-medium ${
              selected || unlistedModelId ? "text-tx-primary" : "text-tx-tertiary"
            }`}
          >
            {selected?.name ?? unlistedModelId ?? t("composer.noModel")}
          </span>
          {selected?.reasoning && activeThinking && (
            <span
              className={`shrink-0 text-[11.5px] ${
                activeThinking.value === "off"
                  ? "font-medium text-tx-muted"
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
          role="menu"
          onClick={(e) => e.stopPropagation()}
          className="pragent-model-popover absolute bottom-full right-0 z-40 mb-2 max-h-[min(60vh,460px)] w-[336px] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-2xl border-[0.5px] border-bd-strong bg-elevated p-2 text-xs dsw-shadow-popover"
        >
          <div className="flex items-center justify-between px-2 pt-0.5 pb-1">
            <span className="pragent-model-heading text-[12px] font-medium text-tx-secondary">
              {t("composer.modelHeading")}
            </span>
            {isScoped && (
              <span className="pragent-card-badge rounded-md bg-accent-subtle px-1.5 py-0.5 text-[10px] font-medium text-accent">
                {t("composer.scopedBadge")}
              </span>
            )}
          </div>

          {models.length === 0 ? (
            <div className="px-2.5 py-8 text-center text-[11px] text-tx-muted">
              {t("composer.noModelsHint")}
            </div>
          ) : (
            <div className="max-h-[272px] space-y-0 overflow-y-auto pr-0.5">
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
                    className={`pragent-model-row relative group/row flex w-full items-center gap-2 rounded-[10px] px-2 py-1.5 text-left transition-colors cursor-pointer ${
                      isSelectedModel
                        ? "bg-[color-mix(in_srgb,var(--ui-text-primary)_7.5%,transparent)]"
                        : "hover:bg-hover"
                    }`}
                  >
                    <ProviderIcon model={model} size={16} />

                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span
                        className={`truncate text-[13px] ${
                          isSelectedModel
                            ? "font-semibold text-tx-primary"
                            : "font-medium text-tx-primary"
                        }`}
                      >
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

                      <span className="pragent-model-cap min-w-0 max-w-[50%] shrink-0 truncate rounded-[5px] border border-bd-subtle bg-surface/75 px-1.5 py-[1px] text-[10.5px] leading-4 text-tx-tertiary tabular-nums">
                        {hasMultipleProviders
                          ? `${providerName} · ${contextLabel}`
                          : contextLabel}
                      </span>
                    </div>

                    {isSelectedModel && (
                      <Check
                        className="pragent-model-check ml-1 h-4 w-4 shrink-0 text-accent"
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
              data-effort-mode={effortMode ? "true" : undefined}
              className={`pragent-effort-box mt-1.5 rounded-xl border-[0.5px] px-3 py-2.5 transition-colors ${
                effortMode
                  ? "border-accent/60 bg-surface/90 ring-1 ring-accent/20"
                  : "border-bd-subtle bg-surface/55"
              }`}
            >
              <div className="mb-2 flex items-center justify-between gap-2">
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
                ref={trackRef}
                role="slider"
                aria-label={t("composer.reasoningLevel")}
                aria-valuemin={0}
                aria-valuemax={thinkingOptions.length - 1}
                aria-valuenow={displayIdx}
                aria-valuetext={activeThinking.label}
                tabIndex={-1}
                onPointerDown={(e) => {
                  if (busy || e.button !== 0) return;
                  dragStateRef.current = {
                    pointerId: e.pointerId,
                    startX: e.clientX,
                    dragging: false,
                    lastIdx: idxFromClientX(e.clientX),
                  };
                }}
                onPointerMove={(e) => {
                  const st = dragStateRef.current;
                  if (!st || st.pointerId !== e.pointerId) return;
                  if (!st.dragging && Math.abs(e.clientX - st.startX) > 4) {
                    st.dragging = true;
                    try {
                      trackRef.current?.setPointerCapture(e.pointerId);
                    } catch {
                      // Ignore capture failures on synthetic events
                    }
                  }
                  if (st.dragging) {
                    const nextIdx = idxFromClientX(e.clientX);
                    st.lastIdx = nextIdx;
                    setDragIdx(nextIdx);
                  }
                }}
                onPointerUp={(e) => {
                  const st = dragStateRef.current;
                  if (!st || st.pointerId !== e.pointerId) return;
                  dragStateRef.current = null;
                  if (st.dragging) {
                    suppressClickRef.current = true;
                    window.setTimeout(() => {
                      suppressClickRef.current = false;
                    }, 0);
                    const finalIdx = idxFromClientX(e.clientX);
                    setDragIdx(null);
                    commitThinkingIndex(finalIdx, false);
                  }
                }}
                onPointerCancel={() => {
                  dragStateRef.current = null;
                  setDragIdx(null);
                }}
                className="relative flex h-5 w-full items-center select-none cursor-pointer"
              >
                {/* Minimal precision rail */}
                <div className="pragent-effort-rail pointer-events-none absolute inset-x-0 top-1/2 h-[4px] -translate-y-1/2 rounded-full bg-[color-mix(in_srgb,var(--ui-text-primary)_12%,transparent)]">
                  <div
                    data-off={isOff ? "true" : undefined}
                    className={`pragent-effort-rail-fill h-full rounded-full transition-[width] duration-150 ${
                      isOff ? "bg-tx-muted/50" : "bg-accent"
                    }`}
                    style={{
                      width:
                        progress === 0
                          ? "0%"
                          : progress === 1
                            ? "100%"
                            : `calc(${progress * 100}% - ${progress * 14}px + 7px)`,
                    }}
                  />
                </div>

                {/* Subtle stop ticks centered exactly on thumb stops */}
                <div className="pointer-events-none absolute inset-x-[4px] top-1/2 flex -translate-y-1/2 items-center justify-between">
                  {thinkingOptions.map((opt, idx) => (
                    <span
                      key={opt.value}
                      data-active={idx <= displayIdx ? (isOff ? "off" : "true") : undefined}
                      className={`pragent-effort-stop h-1.5 w-1.5 rounded-full transition-colors ${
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
                  className="pragent-effort-thumb pointer-events-none absolute top-1/2 z-[2] h-[14px] w-[14px] -translate-y-1/2 rounded-full border border-bd-strong/70 bg-elevated shadow-[0_1px_3px_rgba(0,0,0,0.28)] transition-[left] duration-150 dark:bg-tx-primary"
                  style={{
                    left: `calc(${progress * 100}% - ${progress * 14}px)`,
                  }}
                />

                {/* Accessible segmented stop triggers (also supports direct radio selection in tests) */}
                <div className="relative z-10 flex h-full w-full">
                  {thinkingOptions.map((option, idx) => {
                    const isChecked = idx === currentThinkingIdx;
                    return (
                      <Tooltip key={option.value} content={option.label} wrapperClassName="flex h-full flex-1">
                        <button
                          type="button"
                          role="menuitemradio"
                          disabled={busy}
                          aria-checked={isChecked}
                          aria-label={option.label}
                          onClick={() => {
                            if (suppressClickRef.current) return;
                            commitThinkingIndex(idx, false);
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
