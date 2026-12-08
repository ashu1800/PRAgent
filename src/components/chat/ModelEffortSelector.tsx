import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { ProviderIcon } from "@/components/ui/ProviderIcon";
import { Tooltip } from "@/components/ui/Tooltip";
import type { ModelPresetChoice, ResolvedModel, ThinkingLevel } from "@/types/ipc";
import { ModelPresetMenu } from "./ModelPresetMenu";

export interface ThinkingOption {
  value: ThinkingLevel;
  label: string;
}

interface ModelEffortSelectorProps {
  models: ResolvedModel[];
  selected: ResolvedModel | null;
  unlistedModelId?: string;
  hasMultipleProviders: boolean;
  isScoped: boolean;
  thinkingLevel: ThinkingLevel;
  thinkingOptions: ThinkingOption[];
  projectCwd: string;
  presetDisabled: boolean;
  applyingPreset: boolean;
  suppressed?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSelectPreset: (choice: ModelPresetChoice) => Promise<void>;
  onSelectModel: (model: ResolvedModel) => Promise<void>;
  onSelectThinking: (level: ThinkingLevel) => Promise<void>;
  onError: (message: string) => void;
}

function effortToneClass(level: ThinkingLevel): string {
  if (level === "off") return "text-tx-muted";
  if (level === "high" || level === "xhigh" || level === "max") {
    return "text-[#6d28d9] dark:text-[#a78bfa]";
  }
  return "text-[#4f46e5] dark:text-[#818cf8]";
}

const SLIDER_STARS = [
  { cx: 14, cy: 7, r: 1.0, o: 0.7, delay: "0s", dur: "2.4s" },
  { cx: 26, cy: 20, r: 0.85, o: 0.55, delay: "0.7s", dur: "2.8s" },
  { cx: 40, cy: 11, r: 1.3, o: 0.9, delay: "0.2s", dur: "2.1s" },
  { cx: 56, cy: 22, r: 0.95, o: 0.65, delay: "1.1s", dur: "2.6s" },
  { cx: 70, cy: 6, r: 0.9, o: 0.6, delay: "0.4s", dur: "3.0s" },
  { cx: 86, cy: 16, r: 1.4, o: 0.95, delay: "1.5s", dur: "2.2s" },
  { cx: 102, cy: 8, r: 0.85, o: 0.55, delay: "0.9s", dur: "2.5s" },
  { cx: 118, cy: 21, r: 1.25, o: 0.85, delay: "0.3s", dur: "2.3s" },
  { cx: 134, cy: 11, r: 0.9, o: 0.65, delay: "1.3s", dur: "2.7s" },
  { cx: 150, cy: 6, r: 1.15, o: 0.8, delay: "0.6s", dur: "2.0s" },
  { cx: 164, cy: 19, r: 1.35, o: 0.9, delay: "1.7s", dur: "2.4s" },
  { cx: 180, cy: 9, r: 0.85, o: 0.6, delay: "0.1s", dur: "2.9s" },
  { cx: 196, cy: 22, r: 1.1, o: 0.75, delay: "1.0s", dur: "2.2s" },
  { cx: 212, cy: 12, r: 1.45, o: 0.95, delay: "0.5s", dur: "1.9s" },
  { cx: 228, cy: 7, r: 0.9, o: 0.65, delay: "1.4s", dur: "2.6s" },
  { cx: 244, cy: 20, r: 1.2, o: 0.85, delay: "0.8s", dur: "2.3s" },
  { cx: 260, cy: 10, r: 1.0, o: 0.7, delay: "1.6s", dur: "2.5s" },
  { cx: 274, cy: 18, r: 1.25, o: 0.85, delay: "0.3s", dur: "2.1s" },
];

const MAX_SPARKLES = [
  { x: 24, y: 14, s: 4.5, delay: "0s", dur: "1.8s" },
  { x: 64, y: 12, s: 5.5, delay: "0.4s", dur: "2.1s" },
  { x: 108, y: 15, s: 4.8, delay: "0.9s", dur: "1.7s" },
  { x: 146, y: 11, s: 5.8, delay: "0.2s", dur: "2.0s" },
  { x: 188, y: 15, s: 5.0, delay: "0.7s", dur: "1.9s" },
  { x: 226, y: 10, s: 5.6, delay: "1.1s", dur: "1.8s" },
  { x: 258, y: 15, s: 4.6, delay: "0.5s", dur: "2.2s" },
];

const MAX_DRIFT_PARTICLES = [
  { cx: 18, cy: 23, r: 1.5, delay: "0s", dur: "1.9s" },
  { cx: 48, cy: 24, r: 1.2, delay: "0.5s", dur: "2.2s" },
  { cx: 78, cy: 22, r: 1.6, delay: "0.9s", dur: "1.7s" },
  { cx: 114, cy: 24, r: 1.3, delay: "0.2s", dur: "2.1s" },
  { cx: 142, cy: 23, r: 1.7, delay: "1.1s", dur: "1.8s" },
  { cx: 174, cy: 24, r: 1.4, delay: "0.4s", dur: "2.0s" },
  { cx: 204, cy: 22, r: 1.6, delay: "0.8s", dur: "1.7s" },
  { cx: 236, cy: 24, r: 1.3, delay: "0.3s", dur: "2.1s" },
  { cx: 266, cy: 22, r: 1.5, delay: "1.0s", dur: "1.9s" },
];

export const ModelEffortSelector: React.FC<ModelEffortSelectorProps> = ({
  models,
  selected,
  unlistedModelId,
  hasMultipleProviders,
  isScoped,
  thinkingLevel,
  thinkingOptions,
  projectCwd,
  presetDisabled,
  applyingPreset,
  suppressed = false,
  onOpenChange,
  onSelectPreset,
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

  const [open, setOpen] = useState(false);
  const [effortMode, setEffortMode] = useState(false);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const selectionPending = useRef(false);
  const [selectionBusy, setSelectionBusy] = useState(false);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const close = useCallback(() => {
    setOpen(false);
    setEffortMode(false);
    setDragIdx(null);
  }, []);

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
  const busy = applyingPreset || selectionBusy;

  const select = useCallback(async (action: () => Promise<void>, shouldClose: boolean) => {
    if (selectionPending.current || applyingPreset) return;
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
  }, [applyingPreset, close, onError]);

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
        setEffortMode(false);
        setOpen(nextOpen);
        return;
      }

      if (mod && event.shiftKey && !event.altKey && keyLower === "e") {
        if (!selected?.reasoning || thinkingOptions.length <= 1) return;
        event.preventDefault();
        const nextEffort = !(openRef.current && effortModeRef.current);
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
  const isMax =
    !isOff &&
    (thinkingOptions.length > 1
      ? displayIdx === thinkingOptions.length - 1
      : activeThinking?.value === "xhigh" || activeThinking?.value === "max");

  return (
    <div ref={rootRef} className="relative">
      <Tooltip content="Ctrl+Shift+I / Ctrl+Shift+E" disabled={open}>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (open) {
              close();
            } else {
              setOpen(true);
              setEffortMode(false);
            }
          }}
          className="inline-flex h-7 items-center gap-1.5 rounded-[var(--ui-radius-pill)] px-2 text-[12px] leading-5 transition-colors hover:bg-hover cursor-pointer"
          aria-haspopup="menu"
          aria-expanded={open}
        >
          {selected && <ProviderIcon model={selected} size={14} />}
          <span
            className={`max-w-[132px] sm:max-w-[180px] truncate ${
              selected || unlistedModelId ? "text-tx-secondary hover:text-tx-primary" : "text-tx-tertiary"
            }`}
          >
            {selected?.name ?? unlistedModelId ?? t("composer.noModel")}
          </span>
          {selected?.reasoning && activeThinking && (
            <span className="text-[12px] text-tx-tertiary">· {activeThinking.label}</span>
          )}
          <ChevronDown className="h-3 w-3 shrink-0 text-tx-tertiary" strokeWidth={1.6} />
        </button>
      </Tooltip>

      {open && (
        <div
          role="menu"
          onClick={(e) => e.stopPropagation()}
          className="absolute bottom-full right-0 z-40 mb-2 max-h-[min(60vh,460px)] w-[336px] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-2xl border-[0.5px] border-bd-strong bg-elevated p-2 text-xs dsw-shadow-popover"
        >
          <div className="flex items-center justify-between px-2 pt-0.5 pb-1.5">
            <span className="text-[12px] font-medium text-tx-secondary">
              {t("composer.modelHeading")}
            </span>
            {isScoped && (
              <span className="rounded-md bg-accent-subtle px-1.5 py-0.5 text-[10px] font-medium text-accent">
                {t("composer.scopedBadge")}
              </span>
            )}
          </div>

          {models.length === 0 ? (
            <div className="px-2.5 py-8 text-center text-[11px] text-tx-muted">
              {t("composer.noModelsHint")}
            </div>
          ) : (
            <div className="max-h-[272px] space-y-0.5 overflow-y-auto pr-0.5">
              {models.map((model) => {
                const isSelectedModel =
                  selected?.provider === model.provider && selected.id === model.id;
                const contextLabel = `${Math.round(model.contextWindow / 1000)}k`;

                return (
                  <button
                    key={`${model.provider}/${model.id}`}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelectedModel}
                    disabled={busy}
                    onClick={() => void select(() => onSelectModel(model), true)}
                    title={
                      hasMultipleProviders
                        ? `${model.provider} / ${model.id} · ${contextLabel}`
                        : `${model.id} · ${contextLabel}`
                    }
                    className={`group/row flex w-full items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left transition-colors cursor-pointer ${
                      isSelectedModel ? "bg-active" : "hover:bg-hover"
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

                      <span className="shrink-0 rounded-[5px] border border-bd-subtle bg-surface/75 px-1.5 py-[1px] text-[10.5px] leading-4 text-tx-tertiary tabular-nums">
                        {hasMultipleProviders
                          ? `${model.provider} · ${contextLabel}`
                          : contextLabel}
                      </span>
                    </div>

                    {isSelectedModel && (
                      <Check
                        className="ml-1 h-4 w-4 shrink-0 text-tx-primary"
                        strokeWidth={1.85}
                      />
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {projectCwd && (
            <ModelPresetMenu
              projectCwd={projectCwd}
              models={models}
              selected={selected}
              thinkingLevel={thinkingLevel}
              disabled={presetDisabled || selectionBusy}
              applying={applyingPreset}
              onSelect={(choice) => void select(async () => {
                try {
                  await onSelectPreset(choice);
                } finally {
                  close();
                }
              }, false)}
            />
          )}

          {hasEffortSlider && activeThinking && (
            <div
              className={`mt-2 rounded-xl border p-2.5 transition-colors ${
                effortMode
                  ? "border-[#7c3aed]/70 bg-surface/90 ring-2 ring-[#7c3aed]/20"
                  : "border-bd-strong bg-surface/55"
              }`}
            >
              <div className="mb-2 flex items-center justify-between gap-2 px-0.5">
                <span className="text-[12.5px] font-medium text-tx-primary">
                  {t("composer.reasoningLevel")}
                </span>
                <span
                  className={`text-[12.5px] font-semibold tabular-nums ${effortToneClass(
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
                className={`pragent-effort-track relative h-7 w-full overflow-hidden rounded-full select-none cursor-pointer ${
                  isMax ? "pragent-effort-track-max" : ""
                }`}
              >
                {/* Cosmic filled bar extending up to the right edge of the white thumb */}
                <div
                  className={`pointer-events-none absolute inset-y-0 left-0 overflow-hidden rounded-full transition-[width] duration-150 ${
                    isOff
                      ? "pragent-effort-fill-off"
                      : isMax
                        ? "pragent-effort-fill pragent-effort-fill-max"
                        : "pragent-effort-fill"
                  }`}
                  style={{
                    width: `calc(${progress * 100}% - ${progress * 28}px + 28px)`,
                  }}
                >
                  {isMax && <div className="pragent-effort-shimmer pointer-events-none absolute inset-0" />}
                  {!isOff && (
                    <svg
                      viewBox="0 0 296 28"
                      className="h-7 w-[296px] max-w-none"
                      aria-hidden="true"
                    >
                      {SLIDER_STARS.map((star, idx) => (
                        <circle
                          key={`s-${idx}`}
                          cx={star.cx}
                          cy={star.cy}
                          r={star.r}
                          fill="#ffffff"
                          fillOpacity={star.o}
                          className="pragent-star-twinkle"
                          style={{
                            animationDelay: star.delay,
                            animationDuration: star.dur,
                          }}
                        />
                      ))}
                      {isMax &&
                        MAX_DRIFT_PARTICLES.map((p, idx) => (
                          <circle
                            key={`p-${idx}`}
                            cx={p.cx}
                            cy={p.cy}
                            r={p.r}
                            fill="#e9d5ff"
                            className="pragent-particle-drift"
                            style={{
                              animationDelay: p.delay,
                              animationDuration: p.dur,
                            }}
                          />
                        ))}
                      {isMax &&
                        MAX_SPARKLES.map((sp, idx) => (
                          <g
                            key={`sp-${idx}`}
                            transform={`translate(${sp.x} ${sp.y})`}
                          >
                            <path
                              d={`M 0 ${-sp.s} Q 0 0 ${sp.s} 0 Q 0 0 0 ${sp.s} Q 0 0 ${-sp.s} 0 Q 0 0 0 ${-sp.s} Z`}
                              fill="#ffffff"
                              className="pragent-sparkle-pop"
                              style={{
                                animationDelay: sp.delay,
                                animationDuration: sp.dur,
                              }}
                            />
                          </g>
                        ))}
                    </svg>
                  )}
                </div>

                {/* Subtle step stop dots on the track */}
                <div className="pointer-events-none absolute inset-0 flex items-center justify-between px-[13px]">
                  {thinkingOptions.map((opt, idx) => (
                    <span
                      key={opt.value}
                      className={`h-1 w-1 rounded-full transition-opacity ${
                        idx <= displayIdx
                          ? "opacity-0"
                          : "bg-[#7c3aed]/35 dark:bg-[#a78bfa]/40 opacity-100"
                      }`}
                    />
                  ))}
                </div>

                {/* White circular thumb */}
                <div
                  className={`pointer-events-none absolute top-[3px] h-[22px] w-[22px] rounded-full bg-white transition-[left,box-shadow] duration-150 ${
                    isMax
                      ? "shadow-[0_0_12px_rgba(243,232,255,0.95),0_1px_4px_rgba(0,0,0,0.28)]"
                      : "shadow-[0_1px_4px_rgba(0,0,0,0.28)]"
                  }`}
                  style={{
                    left: `calc(${progress * 100}% - ${progress * 28}px + 3px)`,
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
