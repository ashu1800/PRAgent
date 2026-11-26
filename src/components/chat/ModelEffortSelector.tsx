import React, { useEffect, useState } from "react";
import { Check, ChevronDown, ChevronRight, Settings } from "lucide-react";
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
  onConfigure: () => void;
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
  onConfigure,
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
        className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[13px] leading-5 transition-colors hover:bg-hover cursor-pointer"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <span
          className={`max-w-[190px] truncate font-medium ${
            selected ? "text-tx-primary" : "text-tx-tertiary"
          }`}
        >
          {selected ? selected.name : t("composer.noModel")}
        </span>
        {selected?.reasoning && activeThinking && (
          <span className="text-[11px] text-tx-tertiary">{activeThinking.label}</span>
        )}
        <ChevronDown className="ml-0.5 h-3.5 w-3.5 shrink-0 text-tx-tertiary" />
      </button>

      {open && (
        <>
          <div className="fixed inset-0 z-30" onClick={close} />
          <div
            role="menu"
            className="absolute bottom-full right-0 z-40 mb-2 w-[300px] overflow-visible rounded-2xl border-[0.5px] border-bd-strong bg-elevated p-2 text-xs dsw-shadow-popover"
          >
            {models.length === 0 ? (
              <div className="px-2.5 py-8 text-center text-[11px] text-tx-muted">
                {t("composer.noModelsHint")}
              </div>
            ) : (
              <div className="max-h-[300px] space-y-0.5 overflow-y-auto">
                {models.map((model) => {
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
                      className={`flex w-full items-start gap-2 rounded-xl px-2.5 py-2 text-left transition-colors ${
                        selectedModel ? "bg-hover" : "hover:bg-hover"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div
                          className={`truncate text-[13px] ${
                            selectedModel
                              ? "font-semibold text-tx-primary"
                              : "font-medium text-tx-primary"
                          }`}
                        >
                          {model.name}
                        </div>
                        <div className="mt-0.5 truncate text-[10px] text-tx-muted">
                          {hasMultipleProviders && <span>{model.provider} · </span>}
                          {t("composer.contextLength", {
                            size: `${Math.round(model.contextWindow / 1000)}k`,
                          })}
                        </div>
                      </div>
                      {selectedModel && <Check className="mt-1 h-3.5 w-3.5 shrink-0 text-accent" />}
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
                  className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-[12px] text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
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
                      {thinkingOptions.map((option) => {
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
                            <span className={selectedThinking ? "font-medium text-tx-primary" : ""}>
                              {option.label}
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

            <button
              type="button"
              onClick={() => {
                close();
                onConfigure();
              }}
              className="mt-1.5 flex w-full items-center justify-center gap-1.5 border-t-[0.5px] border-bd-subtle px-3 py-2 text-[11px] text-accent transition-colors hover:bg-accent-subtle/40"
            >
              <Settings className="h-3 w-3" />
              <span>{t("composer.configureModels")}</span>
            </button>
          </div>
        </>
      )}
    </div>
  );
};
