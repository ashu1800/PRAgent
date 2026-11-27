import React, { useEffect, useState } from "react";
import { Check, ChevronDown, ChevronRight } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { ResolvedModel, ThinkingLevel } from "@/types/ipc";

export interface ThinkingOption {
  value: ThinkingLevel;
  label: string;
}

interface ModelEffortSelectorProps {
  models: ResolvedModel[];
  selected: ResolvedModel | null;
  hasMultipleProviders: boolean;
  isScoped: boolean;
  thinkingLevel: ThinkingLevel;
  thinkingOptions: ThinkingOption[];
  onSelectModel: (model: ResolvedModel) => Promise<void>;
  onSelectThinking: (level: ThinkingLevel) => Promise<void>;
  onError: (message: string) => void;
}

export const ModelEffortSelector: React.FC<ModelEffortSelectorProps> = ({
  models,
  selected,
  hasMultipleProviders,
  isScoped,
  thinkingLevel,
  thinkingOptions,
  onSelectModel,
  onSelectThinking,
  onError,
}) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [effortOpen, setEffortOpen] = useState(false);

  const close = () => {
    setOpen(false);
    setEffortOpen(false);
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        close();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const activeThinking =
    thinkingOptions.find(
      (option) =>
        option.value === thinkingLevel ||
        (option.value === "xhigh" && thinkingLevel === "max")
    ) ?? thinkingOptions[0];

  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const targetEl = event.target as HTMLElement | null;
      if (targetEl?.closest(".xterm")) return;

      const mod = event.ctrlKey || event.metaKey;
      const keyLower = event.key.toLowerCase();

      if (mod && event.shiftKey && !event.altKey && keyLower === "i") {
        event.preventDefault();
        setOpen((prev) => {
          const next = !prev;
          setEffortOpen(false);
          return next;
        });
        return;
      }

      if (mod && event.shiftKey && !event.altKey && keyLower === "e") {
        if (!selected?.reasoning || thinkingOptions.length <= 1) return;
        event.preventDefault();
        setOpen(true);
        setEffortOpen((prev) => (open ? !prev : true));
        return;
      }

      if (!open || event.ctrlKey || event.metaKey || event.altKey) return;

      if (/^[1-9]$/.test(event.key)) {
        const idx = Number(event.key) - 1;
        if (effortOpen) {
          const opt = thinkingOptions[idx];
          if (!opt) return;
          event.preventDefault();
          void onSelectThinking(opt.value)
            .then(() => close())
            .catch((err) => onError(String(err)));
        } else {
          const model = models[idx];
          if (!model) return;
          event.preventDefault();
          void onSelectModel(model)
            .then(() => close())
            .catch((err) => onError(String(err)));
        }
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => window.removeEventListener("keydown", onGlobalKeyDown);
  }, [open, effortOpen, models, thinkingOptions, selected?.reasoning, onSelectModel, onSelectThinking, onError]);

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => {
          if (open) {
            close();
          } else {
            setOpen(true);
            setEffortOpen(false);
          }
        }}
        className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] px-1.5 py-0.5 text-[12px] leading-5 transition-colors hover:bg-hover cursor-pointer"
        title="Ctrl+Shift+I / Ctrl+Shift+E"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <span
          className={`max-w-[190px] truncate ${
            selected ? "text-tx-secondary hover:text-tx-primary" : "text-tx-tertiary"
          }`}
        >
          {selected ? selected.name : t("composer.noModel")}
        </span>
        {selected?.reasoning && activeThinking && (
          <span className="text-[12px] text-tx-tertiary">· {activeThinking.label}</span>
        )}
        <ChevronDown className="ml-0.5 h-3 w-3 shrink-0 text-tx-tertiary" />
      </button>

      {open && (
        <>
          <div className="fixed inset-0 z-30" onClick={close} />
          <div
            role="menu"
            className="absolute bottom-full right-0 z-40 mb-2 w-[260px] overflow-visible rounded-2xl border-[0.5px] border-bd-strong bg-elevated p-1.5 text-xs dsw-shadow-popover"
          >
            {models.length === 0 ? (
              <div className="px-2.5 py-8 text-center text-[11px] text-tx-muted">
                {t("composer.noModelsHint")}
              </div>
            ) : (
              <div className="max-h-[220px] space-y-0.5 overflow-y-auto">
                {models.map((model, idx) => {
                  const selectedModel =
                    selected?.provider === model.provider && selected.id === model.id;
                  return (
                    <button
                      key={`${model.provider}/${model.id}`}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selectedModel}
                      onClick={async () => {
                        try {
                          await onSelectModel(model);
                          close();
                        } catch (err) {
                          onError(String(err));
                        }
                      }}
                      className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                        selectedModel ? "bg-hover" : "hover:bg-hover"
                      }`}
                    >
                      {idx < 9 && (
                        <span className="mt-0.5 w-3 shrink-0 font-mono text-[10px] text-tx-muted">
                          {idx + 1}
                        </span>
                      )}
                      <div className="min-w-0 flex-1">
                        <div
                          className={`truncate text-[12.5px] ${
                            selectedModel
                              ? "font-semibold text-tx-primary"
                              : "font-medium text-tx-primary"
                          }`}
                        >
                          {model.name}
                        </div>
                        <div className="mt-0.5 truncate text-[9.5px] text-tx-muted">
                          {hasMultipleProviders && <span>{model.provider} · </span>}
                          {t("composer.contextLength", {
                            size: `${Math.round(model.contextWindow / 1000)}k`,
                          })}
                        </div>
                      </div>
                      {selectedModel && <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />}
                    </button>
                  );
                })}
              </div>
            )}

            {isScoped && (
              <div className="px-2.5 pb-1.5 pt-1 text-[10px] text-accent">
                {t("composer.scopedBadge")}
              </div>
            )}

            {selected?.reasoning && thinkingOptions.length > 1 && (
              <>
                <div className="my-1.5 h-[0.5px] bg-bd-subtle" />
                <button
                  type="button"
                  onClick={() => setEffortOpen((value) => !value)}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
                  aria-haspopup="menu"
                  aria-expanded={effortOpen}
                >
                  <span className="font-medium">{t("composer.effort")}</span>
                  <span className="flex items-center gap-1 text-tx-muted">
                    {activeThinking?.label}
                    <ChevronRight className="h-3.5 w-3.5" />
                  </span>
                </button>

                {effortOpen && (
                  <div
                    role="menu"
                    className="absolute bottom-0 right-full z-50 mr-2 w-[270px] rounded-2xl border-[0.5px] border-bd-strong bg-elevated p-2.5 dsw-shadow-popover"
                  >
                    <p className="px-1 pb-2 text-[11px] leading-5 text-tx-muted">
                      {t("composer.effortDescription")}
                    </p>
                    <div className="space-y-0.5">
                      {thinkingOptions.map((option, idx) => {
                        const selectedThinking = option.value === thinkingLevel;
                        return (
                          <button
                            key={option.value}
                            type="button"
                            role="menuitemradio"
                            aria-checked={selectedThinking}
                            onClick={async () => {
                              try {
                                await onSelectThinking(option.value);
                                close();
                              } catch (err) {
                                onError(String(err));
                              }
                            }}
                            className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-[12px] text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
                          >
                            <span className="flex items-center gap-2">
                              {idx < 9 && (
                                <span className="w-3 font-mono text-[10px] text-tx-muted">
                                  {idx + 1}
                                </span>
                              )}
                              <span className={selectedThinking ? "font-medium text-tx-primary" : ""}>
                                {option.label}
                              </span>
                            </span>
                            {selectedThinking && (
                              <Check className="h-3.5 w-3.5 shrink-0 text-accent" />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
};
