import React, { useEffect, useId, useState } from "react";
import { ChevronDown } from "lucide-react";

export const SettingsGroup: React.FC<{
  title: React.ReactNode;
  icon?: React.ReactNode;
  summary?: React.ReactNode;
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
  icon,
  summary,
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

  if (collapsible) {
    const header = (
      <h2 className="m-0 min-w-0 flex-1">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          aria-controls={open ? contentId : undefined}
          className="group flex min-h-[56px] w-full cursor-pointer items-center gap-2.5 rounded-[var(--ui-radius-card)] px-4 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-accent-ink"
        >
          {icon && (
            <span className="flex size-4 shrink-0 items-center justify-center text-accent" aria-hidden="true">
              {icon}
            </span>
          )}
          <span className="min-w-0 flex-1 truncate text-[14px] font-medium leading-5 text-tx-primary">
            {title}
          </span>
          {summary && (
            <span className="shrink-0 truncate text-[12px] font-normal text-tx-secondary">
              {summary}
            </span>
          )}
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg text-tx-secondary group-hover:bg-hover group-hover:text-tx-primary">
            <ChevronDown
              aria-hidden="true"
              className={`size-4 motion-safe:transition-transform motion-safe:duration-150 ${open ? "rotate-180" : ""}`}
            />
          </span>
        </button>
      </h2>
    );

    if (frameless) {
      return (
        <section className="space-y-[10px]">
          <div className="flex items-center gap-3 rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)]">
            {header}
            {action && <div className="shrink-0 pr-4">{action}</div>}
          </div>
          {open && <div id={contentId} className="pragent-collapse-body">{children}</div>}
        </section>
      );
    }

    return (
      <section className="rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)]">
        <div className="flex items-center gap-3">
          {header}
          {action && <div className="shrink-0 pr-4">{action}</div>}
        </div>
        {open && (
          <div id={contentId} className="pragent-collapse-body border-t border-bd-subtle px-4">
            {children}
          </div>
        )}
      </section>
    );
  }

  return (
    <section className="space-y-[10px]">
      <div className="flex items-center gap-3">
        <h2 className="min-w-0 flex-1 text-[15px] font-semibold leading-[22px] text-tx-primary">
          {title}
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
