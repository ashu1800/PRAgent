import React, { useCallback, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { create } from "zustand";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";

type DialogRequest =
  | {
      id: number;
      kind: "confirm";
      title: string;
      message?: string;
      confirmLabel?: string;
      cancelLabel?: string;
      destructive?: boolean;
      resolve: (ok: boolean) => void;
    }
  | {
      id: number;
      kind: "prompt";
      title: string;
      message?: string;
      defaultValue?: string;
      placeholder?: string;
      inputLabel?: string;
      required?: boolean;
      confirmLabel?: string;
      cancelLabel?: string;
      resolve: (value: string | null) => void;
    }
  | {
      id: number;
      kind: "alert";
      title: string;
      message?: string;
      confirmLabel?: string;
      resolve: () => void;
    };

interface AppDialogState {
  queue: DialogRequest[];
  enqueue: (req: DialogRequest) => void;
  shift: () => void;
}

const useAppDialogStore = create<AppDialogState>((set) => ({
  queue: [],
  enqueue: (req) => set((s) => ({ queue: [...s.queue, req] })),
  shift: () => set((s) => ({ queue: s.queue.slice(1) })),
}));

let nextDialogId = 1;

export function appConfirm(options: {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    useAppDialogStore.getState().enqueue({
      id: nextDialogId++,
      kind: "confirm",
      ...options,
      resolve,
    });
  });
}

export function appPrompt(options: {
  title: string;
  message?: string;
  defaultValue?: string;
  placeholder?: string;
  inputLabel?: string;
  required?: boolean;
  confirmLabel?: string;
  cancelLabel?: string;
}): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    useAppDialogStore.getState().enqueue({
      id: nextDialogId++,
      kind: "prompt",
      ...options,
      resolve,
    });
  });
}

export function appAlert(options: {
  title: string;
  message?: string;
  confirmLabel?: string;
}): Promise<void> {
  return new Promise<void>((resolve) => {
    useAppDialogStore.getState().enqueue({
      id: nextDialogId++,
      kind: "alert",
      ...options,
      resolve,
    });
  });
}

export const AppDialogHost: React.FC = () => {
  const active = useAppDialogStore((s) => s.queue[0] ?? null);
  const shift = useAppDialogStore((s) => s.shift);
  const { t } = useI18n();
  const [draft, setDraft] = useState("");
  const dialogRef = useFocusTrap<HTMLDivElement>(Boolean(active));
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const settledIdRef = useRef<number | null>(null);
  const overlayPressRef = useRef(false);

  const dismiss = useCallback(() => {
    if (!active || settledIdRef.current === active.id) return;
    settledIdRef.current = active.id;
    if (active.kind === "confirm") {
      active.resolve(false);
    } else if (active.kind === "prompt") {
      active.resolve(null);
    } else {
      active.resolve();
    }
    shift();
  }, [active, shift]);

  const accept = useCallback(() => {
    if (!active || settledIdRef.current === active.id) return;
    if (active.kind === "prompt" && active.required && !draft.trim()) return;
    settledIdRef.current = active.id;
    if (active.kind === "confirm") {
      active.resolve(true);
    } else if (active.kind === "prompt") {
      active.resolve(draft);
    } else {
      active.resolve();
    }
    shift();
  }, [active, draft, shift]);

  useEffect(() => {
    if (!active) return;
    settledIdRef.current = null;
    if (active.kind === "prompt") {
      setDraft(active.defaultValue ?? "");
      inputRef.current?.focus();
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    } else {
      if (active.kind === "confirm" && active.destructive) {
        cancelBtnRef.current?.focus();
      } else {
        confirmBtnRef.current?.focus();
      }
    }
  }, [active]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        dismiss();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active, dismiss]);

  if (!active) return null;

  return (
    <div
      className="pragent-animate-backdrop fixed inset-0 z-[110] flex items-center justify-center bg-black/35 backdrop-blur-[1px] p-4"
      onMouseDown={(e) => {
        overlayPressRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const startedOnBackdrop = overlayPressRef.current;
        overlayPressRef.current = false;
        if (e.target === e.currentTarget && startedOnBackdrop) {
          dismiss();
        }
      }}
    >
      <div
        ref={dialogRef}
        role={active.kind === "prompt" ? "dialog" : "alertdialog"}
        aria-modal="true"
        aria-labelledby="app-dialog-title"
        aria-describedby={active.message ? "app-dialog-message" : undefined}
        onClick={(e) => e.stopPropagation()}
        className="pragent-animate-modal w-full max-w-[420px] overflow-hidden rounded-[var(--ui-radius-dialog)] border-[0.5px] border-bd-strong bg-elevated dsw-shadow-popover"
      >
        <div className="flex items-center justify-between border-b-[0.5px] border-bd-subtle px-4 py-3">
          <h2 id="app-dialog-title" className="text-[13px] font-semibold text-tx-primary">
            {active.title}
          </h2>
          <button
            type="button"
            aria-label={t("chat.dismiss")}
            onClick={dismiss}
            className="rounded-lg p-1 text-tx-tertiary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="px-4 py-4 space-y-3">
          {active.message && (
            <p
              id="app-dialog-message"
              className="max-h-[45vh] overflow-auto whitespace-pre-wrap break-words text-[13px] leading-relaxed text-tx-secondary"
            >
              {active.message}
            </p>
          )}
          {active.kind === "prompt" && (
            <label className="block space-y-1">
              {active.inputLabel && <span className="block text-xs font-medium text-tx-secondary">{active.inputLabel}</span>}
              <input
                ref={inputRef}
                data-dialog-autofocus="true"
                type="text"
                value={draft}
                placeholder={active.placeholder}
                aria-label={active.inputLabel ?? active.title}
                required={active.required}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    accept();
                  }
                }}
                className="w-full rounded-[var(--ui-radius-pill)] border border-bd-strong bg-composer px-3 py-2 text-[13px] text-tx-primary placeholder:text-tx-muted outline-none focus:border-bd-focus"
              />
            </label>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t-[0.5px] border-bd-subtle px-4 py-3">
          {active.kind !== "alert" && (
            <button
              ref={cancelBtnRef}
              data-dialog-autofocus={active.kind === "confirm" && active.destructive ? "true" : undefined}
              type="button"
              onClick={dismiss}
              className="rounded-[var(--ui-radius-pill)] border border-bd-subtle px-3 py-1.5 text-[12px] font-medium text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
            >
              {active.cancelLabel || t("common.cancel")}
            </button>
          )}
          <button
            ref={confirmBtnRef}
            type="button"
            disabled={active.kind === "prompt" && active.required && !draft.trim()}
            onClick={accept}
            className={`rounded-[var(--ui-radius-pill)] px-3.5 py-1.5 text-[12px] font-medium transition-colors cursor-pointer disabled:opacity-50 ${
              active.kind === "confirm" && active.destructive
                ? "bg-danger text-white hover:opacity-90"
                : "bg-brand text-brand-fg hover:opacity-90"
            }`}
          >
            {active.confirmLabel || t("common.confirm")}
          </button>
        </div>
      </div>
    </div>
  );
};
