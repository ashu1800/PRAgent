import React, { useEffect, useId, useState } from "react";
import { ChevronDown } from "lucide-react";

export const SettingsGroup: React.FC<{
  title: React.ReactNode;
  action?: React.ReactNode;
  collapsible?: boolean;
  defaultOpen?: boolean;
  /** Open while the settings search is active so folded rows remain discoverable. */
  forceOpen?: boolean;
  /** Render children directly on the canvas without an enclosing card shell. */
  frameless?: boolean;
  children: React.ReactNode;
}> = ({
  title,
  action,
  collapsible = false,
  defaultOpen = true,
  forceOpen = false,
  frameless = false,
  children,
}) => {
  const [open, setOpen] = useState(defaultOpen);
  const contentId = useId();

  useEffect(() => {
    if (forceOpen) setOpen(true);
  }, [forceOpen]);

  return (
    <section className="space-y-[8px]">
      <div className="flex items-center gap-3">
        <h2 className="min-w-0 flex-1 text-[14.5px] font-semibold leading-[22px] text-tx-primary">
          {collapsible ? (
            <button
              type="button"
              onClick={() => setOpen((value) => !value)}
              aria-expanded={open}
              aria-controls={open ? contentId : undefined}
              className="flex min-h-[40px] w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--ui-radius-card)] border border-bd-subtle bg-surface/60 px-[14px] text-left transition-colors hover:border-bd-strong hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent-ink"
            >
              {title}
              <ChevronDown
                aria-hidden="true"
                className={`size-[16px] shrink-0 text-tx-secondary transition-transform duration-150 ${open ? "" : "-rotate-90"}`}
                strokeWidth={1.75}
              />
            </button>
          ) : title}
        </h2>
        {action && <div className="shrink-0">{action}</div>}
      </div>
      {open && (
        frameless ? (
          <div id={contentId}>{children}</div>
        ) : (
          <div id={contentId} className="pragent-settings-panel">
            {children}
          </div>
        )
      )}
    </section>
  );
};
