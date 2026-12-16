import React from "react";

export interface KbdProps extends React.HTMLAttributes<HTMLElement> {
  children: React.ReactNode;
}

/** Shared keyboard shortcut cap tuned for crisp legibility across all 6 palettes. */
export const Kbd: React.FC<KbdProps> = ({ children, className = "", ...rest }) => (
  <kbd
    {...rest}
    className={`pragent-kbd inline-flex items-center justify-center rounded-[5px] border-[0.5px] border-bd-strong/80 bg-surface px-1.5 py-[1px] font-mono text-[10px] leading-[1.35] text-tx-muted tabular-nums shadow-[0_1px_0_color-mix(in_srgb,var(--ui-border-strong)_65%,transparent)] ${className}`}
  >
    {children}
  </kbd>
);
