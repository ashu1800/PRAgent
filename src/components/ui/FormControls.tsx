import React from "react";
import { Check } from "lucide-react";

interface BaseControlProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
}

/**
 * Accessible DSH-styled square checkbox backed by a native checkbox input.
 * Safe to place inside an outer `<label>` or standalone.
 */
export const Checkbox: React.FC<BaseControlProps> = ({
  checked,
  onChange,
  disabled = false,
  ariaLabel,
  className = "",
}) => (
  <span
    className={`relative inline-flex h-4 w-4 shrink-0 items-center justify-center ${className}`}
  >
    <input
      type="checkbox"
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.checked)}
      className="peer absolute inset-0 z-10 m-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
    />
    <span
      aria-hidden="true"
      className={`pragent-checkbox-box flex h-4 w-4 items-center justify-center rounded-[5px] border transition-colors peer-disabled:opacity-50 ${
        checked
          ? "border-brand bg-brand text-brand-fg"
          : "border-tx-muted/60 bg-canvas text-transparent peer-hover:border-tx-tertiary peer-hover:bg-hover group-hover:border-tx-tertiary"
      }`}
    >
      <Check
        className={`h-3 w-3 transition-[transform,opacity] duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${
          checked ? "scale-100 opacity-100" : "scale-75 opacity-0"
        }`}
        strokeWidth={2.5}
      />
    </span>
  </span>
);

/**
 * Accessible DSH-styled pill switch backed by a native `role="switch"` input.
 */
export const ToggleSwitch: React.FC<BaseControlProps & { ariaDescribedBy?: string }> = ({
  checked,
  onChange,
  disabled = false,
  ariaLabel,
  ariaDescribedBy,
  className = "",
}) => (
  <span
    className={`pragent-switch relative inline-flex h-5 w-9 shrink-0 items-center ${className}`}
  >
    <input
      type="checkbox"
      role="switch"
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      onChange={(e) => onChange(e.target.checked)}
      className="peer absolute inset-0 z-10 m-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
    />
    <span
      aria-hidden="true"
      data-checked={checked ? "true" : "false"}
      className={`pragent-switch-track inline-flex h-5 w-9 items-center rounded-full border transition-colors duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-snap)] peer-disabled:opacity-50 ${
        checked
          ? "border-accent bg-accent"
          : "border-bd-strong bg-selector peer-hover:border-tx-tertiary group-hover:border-tx-tertiary"
      }`}
    >
      <span
        className={`pragent-switch-thumb inline-block h-3.5 w-3.5 rounded-full bg-white shadow-[0_1px_2px_rgba(0,0,0,0.22)] transition-[transform,width] duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-snap)] peer-enabled:peer-active:w-4 ${
          checked ? "translate-x-[18px]" : "translate-x-[2px]"
        }`}
      />
    </span>
  </span>
);
