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
  <header className="flex flex-wrap items-center justify-between gap-x-[16px] gap-y-[10px]">
    <div className="min-w-0 max-w-[620px]">
      <div className="flex min-w-0 flex-wrap items-center gap-2.5">
        <h1 className="text-[22px] font-semibold leading-[30px] tracking-[-0.02em] text-tx-primary min-[900px]:text-[24px]">
          {title}
        </h1>
        {badge}
      </div>
    </div>
    {actions && (
      <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-2">{actions}</div>
    )}
  </header>
);
