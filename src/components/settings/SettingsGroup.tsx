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

  const heading = (
    <>
      <div className="min-w-0 flex-1">
        <h2 className="text-[14px] font-semibold leading-5 text-tx-primary">{title}</h2>
      </div>
      {collapsible && (
        <ChevronDown
          aria-hidden="true"
          className={`h-4 w-4 shrink-0 text-tx-muted transition-transform duration-150 ${
            open ? "rotate-0" : "-rotate-90"
          }`}
          strokeWidth={1.5}
        />
      )}
    </>
  );

  return (
    <section className="space-y-2">
      <div className="flex items-start gap-3 px-0.5">
        {collapsible ? (
          <button
            type="button"
            onClick={() => setOpen((value) => !value)}
            aria-expanded={open}
            aria-controls={open ? contentId : undefined}
            className="flex min-w-0 flex-1 items-start gap-3 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-bd-focus"
          >
            {heading}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-start gap-3">{heading}</div>
        )}
        {action && <div className="shrink-0 pt-0.5">{action}</div>}
      </div>
      {open && (
        frameless ? (
          <div id={contentId}>{children}</div>
        ) : (
          <div
            id={contentId}
            className="overflow-hidden rounded-[12px] border-[0.5px] border-bd-subtle bg-surface px-4 dsw-shadow-card"
          >
            {children}
          </div>
        )
      )}
    </section>
  );
};
