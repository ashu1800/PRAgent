import React, { useState } from "react";
import { Brain, ChevronDown } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { Tooltip } from "@/components/ui/Tooltip";
import type { ThinkingLevel } from "@/types/ipc";

export interface ThinkingOption {
  value: ThinkingLevel;
  label: string;
}

interface ThinkingLevelSliderProps {
  value: ThinkingLevel;
  options: ThinkingOption[];
  disabled?: boolean;
  onChange: (level: ThinkingLevel) => Promise<void> | void;
}

export const ThinkingLevelSlider: React.FC<ThinkingLevelSliderProps> = ({
  value,
  options,
  disabled = false,
  onChange,
}) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const index = Math.max(
    0,
    options.findIndex(
      (option) => option.value === value || (option.value === "xhigh" && value === "max")
    )
  );
  const active = options[index];
  const [draftIndex, setDraftIndex] = useState(index);
  const draftActive = options[draftIndex] ?? active;
  const atMax = draftIndex === options.length - 1 && options.length > 1;

  const commit = (nextIndex: number) => {
    const next = options[nextIndex];
    if (next && nextIndex !== index) {
      void onChange(next.value);
    }
  };

  return (
    <div className="relative">
      <Tooltip content={t("composer.thinkingTitle")} disabled={open} wrapperClassName="inline-flex">
        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            setDraftIndex(index);
            setOpen((value) => !value);
          }}
          className={`inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[12px] leading-5 transition-colors cursor-pointer disabled:opacity-40 ${
            atMax ? "text-accent" : "text-tx-tertiary hover:bg-hover hover:text-tx-primary"
          }`}
          aria-label={t("composer.thinkingTitle")}
        >
          <Brain className={`w-3.5 h-3.5 ${atMax ? "animate-pulse" : ""}`} />
          <span className="font-medium">
            {active?.value === "off" ? t("composer.thinkingOff") : active?.label}
          </span>
          <ChevronDown className="w-3 h-3 opacity-60" />
        </button>
      </Tooltip>

      {open && (
        <>
          <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
          <div className="absolute bottom-full right-0 mb-2 w-64 rounded-2xl bg-elevated dsw-shadow-popover p-3 z-40">
            <div className="flex items-center justify-between px-0.5 text-[11px]">
              <span className="font-medium text-tx-secondary">
                {t("composer.thinkingTitle")}
              </span>
              <span className={atMax ? "text-accent font-semibold" : "text-tx-muted"}>
                {draftActive?.label}
              </span>
            </div>
            <div className={`relative mt-3 ${atMax ? "thinking-slider-max" : ""}`}>
              <input
                type="range"
                min={0}
                max={Math.max(0, options.length - 1)}
                step={1}
                value={draftIndex}
                disabled={disabled}
                onChange={(event) => setDraftIndex(Number(event.target.value))}
                onPointerUp={() => commit(draftIndex)}
                onKeyUp={() => commit(draftIndex)}
                className="thinking-slider w-full"
                style={
                  {
                    "--thinking-progress": `${
                      options.length > 1 ? (draftIndex / (options.length - 1)) * 100 : 0
                    }%`,
                  } as React.CSSProperties
                }
                aria-label={t("composer.thinkingTitle")}
              />
            </div>
            <div className="mt-2 flex justify-between px-0.5 text-[9px] font-medium text-tx-tertiary">
              {options.map((option, optionIndex) => (
                <span
                  key={option.value}
                  className={optionIndex === draftIndex ? "text-accent" : ""}
                >
                  {option.label}
                </span>
              ))}
            </div>
            {atMax && (
              <div className="mt-2 text-center text-[10px] font-medium text-accent animate-pulse">
                {t("composer.thinkingMax")}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
