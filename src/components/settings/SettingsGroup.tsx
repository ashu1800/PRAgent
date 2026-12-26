import React, { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Collapse } from "@/components/ui/Collapse";

export const SettingsGroup: React.FC<{
  setting?: string;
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
  setting,
  icon,
  summary,
  action,
  collapsible = false,
  defaultOpen = true,
  forceOpen = false,
  frameless = false,
  children,
}) => {
  const [expanded, setOpen] = useState(defaultOpen);
  const open = !collapsible || expanded || forceOpen;
  const contentId = useId();

  if (collapsible) {
    const header = (
      <h2 className="m-0 min-w-0 flex-1">
        <button
          data-setting={setting}
          type="button"
          aria-disabled={forceOpen || undefined}
          onClick={() => { if (!forceOpen) setOpen((value) => !value); }}
          aria-expanded={open}
          aria-controls={open ? contentId : undefined}
          className="group flex min-h-[56px] w-full cursor-pointer items-center gap-2.5 rounded-[var(--ui-radius-card)] py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-accent-ink"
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
              className={`size-4 transition-transform duration-[var(--ui-dur-base)] ease-[var(--ui-ease-snap)] ${open ? "rotate-180" : ""}`}
            />
          </span>
        </button>
      </h2>
    );

    if (frameless) {
      return (
        <section className="space-y-[10px]">
          <div className="flex items-center gap-3 border-t border-bd-subtle">
            {header}
            {action && <div className="shrink-0 pr-4">{action}</div>}
          </div>
          <Collapse open={open}>
            <div id={contentId}>{children}</div>
          </Collapse>
        </section>
      );
    }

    return (
      <section className="border-t border-bd-subtle">
        <div className="flex items-center gap-3">
          {header}
          {action && <div className="shrink-0 pr-4">{action}</div>}
        </div>
        <Collapse open={open}>
          <div id={contentId} className="border-t border-bd-subtle">
            {children}
          </div>
        </Collapse>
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
