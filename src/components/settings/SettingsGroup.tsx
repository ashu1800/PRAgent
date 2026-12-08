import React, { useEffect, useId, useState } from "react";
import { ChevronDown } from "lucide-react";

export const SettingsGroup: React.FC<{
  title: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
  collapsible?: boolean;
  defaultOpen?: boolean;
  /** Open while the settings search is active so folded rows remain discoverable. */
  forceOpen?: boolean;
  children: React.ReactNode;
}> = ({
  title,
  description,
  action,
  collapsible = false,
  defaultOpen = true,
  forceOpen = false,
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
        <h3 className="text-[13.5px] font-semibold text-tx-primary">{title}</h3>
        {description && (
          <div className="mt-0.5 text-[11.5px] leading-snug text-tx-muted">{description}</div>
        )}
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
    <section className="overflow-hidden rounded-[14px] border border-bd-subtle bg-surface/70">
      <div className="flex items-start gap-3 px-4 py-3.5">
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
        <div id={contentId} className="border-t border-bd-subtle px-4 pb-1">
          {children}
        </div>
      )}
    </section>
  );
};
