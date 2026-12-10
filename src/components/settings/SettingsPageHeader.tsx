import React from "react";

/**
 * Shared page heading for every settings section.
 * Keeps the large title / right-aligned actions rhythm
 * used across the settings dialog.
 */
export const SettingsPageHeader: React.FC<{
  title: React.ReactNode;
  badge?: React.ReactNode;
  actions?: React.ReactNode;
}> = ({ title, badge, actions }) => (
  <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 pr-10 sm:pr-0">
    <div className="min-w-0 max-w-[620px]">
      <div className="flex min-w-0 flex-wrap items-center gap-2.5">
        <h1 className="text-[24px] font-semibold leading-[1.25] tracking-[-0.02em] text-tx-primary">
          {title}
        </h1>
        {badge}
      </div>
    </div>
    {actions && (
      <div className="ml-auto flex shrink-0 flex-wrap items-center gap-2 pt-0.5">{actions}</div>
    )}
  </header>
);
