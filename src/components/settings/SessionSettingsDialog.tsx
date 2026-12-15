import React from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { PurgePaneTab } from "@/components/workbench/PurgePaneTab";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { useAppStore } from "@/stores/useAppStore";

export const SessionSettingsDialog: React.FC = () => {
  const open = useAppStore((s) => s.sessionSettingsOpen);
  const setOpen = useAppStore((s) => s.setSessionSettingsOpen);
  const { t } = useI18n();
  const dialogRef = useFocusTrap<HTMLDivElement>(open);

  if (!open) return null;

  return createPortal(
    <div
      className="pragent-animate-backdrop fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4 backdrop-blur-[1px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) setOpen(false);
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-settings-title"
        onClick={(event) => event.stopPropagation()}
        className="pragent-animate-modal flex max-h-[min(680px,88vh)] w-full max-w-[560px] flex-col overflow-hidden rounded-[var(--ui-radius-dialog)] border border-bd-strong bg-canvas dsw-shadow-popover"
      >
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-bd-divider px-4 py-3">
          <h2 id="session-settings-title" className="text-[13px] font-semibold text-tx-primary">
            {t("sessionSettings.title")}
          </h2>
          <button
            type="button"
            aria-label={t("chat.dismiss")}
            onClick={() => setOpen(false)}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-tx-tertiary transition-colors hover:bg-hover hover:text-tx-primary"
          >
            <X className="h-4 w-4" />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <PurgePaneTab />
        </div>
      </div>
    </div>,
    document.body
  );
};
