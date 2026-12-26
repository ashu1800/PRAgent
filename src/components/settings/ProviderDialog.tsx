import { useEffect, useId, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { ModalBackdrop } from "@/components/ui/ModalShell";

interface ProviderDialogProps {
  title: string;
  busy: boolean;
  onClose: () => void;
  onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
  children: ReactNode;
  footer: ReactNode;
}

export const PROVIDER_DIALOG_SECONDARY = "rounded-lg border border-bd-subtle bg-elevated px-4 py-1.5 text-[12px] text-tx-primary transition-[background-color,color,transform] hover:bg-hover active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer";
export const PROVIDER_DIALOG_PRIMARY = "rounded-lg bg-brand px-4 py-1.5 text-[12px] font-medium text-brand-fg transition-[opacity,transform] hover:opacity-90 active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer";

export function ProviderDialog({ title, busy, onClose, onSubmit, children, footer }: ProviderDialogProps) {
  const { t } = useI18n();
  const titleId = useId();
  const dialogRef = useFocusTrap<HTMLFormElement>(true);

  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") event.stopPropagation();
    };
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, []);

  useEffect(() => {
    if (busy) dialogRef.current?.focus();
  }, [busy, dialogRef]);

  return createPortal(
    <ModalBackdrop
      state="open"
      className="z-[70] p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) event.preventDefault();
      }}
    >
      <form
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy}
        tabIndex={-1}
        onSubmit={onSubmit ?? ((event) => event.preventDefault())}
        className="pragent-animate-modal relative z-10 flex max-h-[calc(100dvh-2rem)] w-full max-w-[620px] flex-col overflow-hidden rounded-[var(--ui-radius-dialog)] border border-bd-subtle bg-canvas text-tx-primary outline-none dsw-shadow-popover"
      >
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-bd-subtle px-5 py-3">
          <h2 id={titleId} className="min-w-0 break-words text-[14px] font-semibold">{title}</h2>
          <button
            type="button"
            aria-label={t("chat.dismiss")}
            onClick={onClose}
            disabled={busy}
            className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-tx-muted transition-colors hover:bg-hover hover:text-tx-primary focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-40"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
          <fieldset disabled={busy} className="min-w-0 space-y-4">{children}</fieldset>
        </div>

        <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-bd-subtle bg-surface px-5 py-3">
          {footer}
        </footer>
      </form>
    </ModalBackdrop>,
    document.body,
  );
}
