import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertTriangle, X } from "lucide-react";
import { create } from "zustand";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import * as m from "motion/react-m";
import { useMotionEnabled } from "@/lib/useMotionEnabled";
import { exitTransition, modalEnterTransition, modalVariants, shadeTransition, springs } from "@/lib/motionTokens";

type DialogRequest =
  | {
      id: number;
      kind: "confirm";
      title: string;
      message?: string;
      confirmLabel?: string;
      cancelLabel?: string;
      destructive?: boolean;
      /** When set, renders a compact popover beside this element instead of a centered modal. */
      anchorRect?: DOMRect;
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

const DIALOG_BACKDROP_VARIANTS = {
  hidden: { backgroundColor: "rgba(0, 0, 0, 0)" },
  enter: { backgroundColor: "rgba(0, 0, 0, 0.35)" },
  compact: { backgroundColor: "rgba(0, 0, 0, 0)" },
  exit: { backgroundColor: "rgba(0, 0, 0, 0)" },
};

const DIALOG_POPOVER_VARIANTS = {
  hidden: { opacity: 0, y: 5, scale: 0.96 },
  enter: { opacity: 1, y: 0, scale: 1 },
  exit: { opacity: 0, y: 4, scale: 0.97 },
};

// 让确认按钮而非卡片中心对齐触发点，用布局尺寸避开入场动画的影响。
function positionConfirm(card: HTMLElement, confirm: HTMLButtonElement, anchor: DOMRect) {
  const gap = 6;
  const margin = 8;
  const maxLeft = window.innerWidth - card.offsetWidth - margin;
  const height = card.offsetHeight;
  const maxTop = window.innerHeight - height - margin;
  let left = anchor.right + gap;
  let top = anchor.top + anchor.height / 2 - (confirm.offsetTop + confirm.offsetHeight / 2);
  let origin = "left center";
  if (left > maxLeft) {
    left = anchor.left + anchor.width / 2 - (confirm.offsetLeft + confirm.offsetWidth / 2);
    const above = anchor.top - height - gap;
    top = above >= margin ? above : anchor.bottom + gap;
    origin = above >= margin ? "bottom center" : "top center";
  }
  card.style.left = `${Math.max(margin, Math.min(left, maxLeft))}px`;
  card.style.top = `${Math.max(margin, Math.min(top, maxTop))}px`;
  card.style.transformOrigin = origin;
}

export function appConfirm(options: {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  anchorRect?: DOMRect;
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
  const pending = useAppDialogStore((s) => s.queue[0] ?? null);
  const [leaving, setLeaving] = useState<DialogRequest | null>(null);
  const motionEnabled = useMotionEnabled();
  const active = pending ?? (motionEnabled ? leaving : null);
  const shift = useAppDialogStore((s) => s.shift);
  const { t } = useI18n();
  const [draft, setDraft] = useState("");
  const dialogRef = useFocusTrap<HTMLDivElement>(Boolean(pending));
  const messageRef = useRef<HTMLParagraphElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const settledIdRef = useRef<number | null>(null);
  const overlayPressRef = useRef(false);
  const anchor = active?.kind === "confirm" ? active.anchorRect : undefined;
  const destructive = active?.kind === "confirm" && active.destructive;

  useLayoutEffect(() => {
    if (!active) return;
    const card = dialogRef.current!;
    const message = messageRef.current;
    const update = () => {
      if (anchor) positionConfirm(card, confirmBtnRef.current!, anchor);
      if (message) message.tabIndex = message.scrollHeight > message.clientHeight ? 0 : -1;
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(card);
    if (message) observer.observe(message);
    if (anchor) window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      card.style.removeProperty("top");
      card.style.removeProperty("left");
      card.style.removeProperty("transform-origin");
    };
  }, [active, anchor, dialogRef]);

  // 只保留不可交互的退场画面。业务、焦点和后续请求都不等待动画。
  useEffect(() => {
    if (!leaving) return;
    if (pending || !motionEnabled) setLeaving(null);
  }, [leaving, pending, motionEnabled]);

  const finishExit = useCallback(() => {
    if (useAppDialogStore.getState().queue.length > 0) return;
    setLeaving((current) => (current ? null : current));
  }, []);

  const settle = useCallback((accepted: boolean) => {
    if (!pending || settledIdRef.current === pending.id) return;
    if (accepted && pending.kind === "prompt" && pending.required && !draft.trim()) return;
    settledIdRef.current = pending.id;
    if (motionEnabled && useAppDialogStore.getState().queue.length === 1) setLeaving(pending);
    shift();
    if (pending.kind === "confirm") pending.resolve(accepted);
    else if (pending.kind === "prompt") pending.resolve(accepted ? draft : null);
    else pending.resolve();
  }, [pending, draft, shift, motionEnabled]);
  const dismiss = () => settle(false);
  const accept = () => settle(true);

  // 同步于绘制前重置草稿，避免新弹窗先用上一弹窗的残留文字渲染后再被清空。
  useLayoutEffect(() => {
    if (!pending) return;
    settledIdRef.current = null;
    if (pending.kind === "prompt") setDraft(pending.defaultValue ?? "");
  }, [pending]);

  // 等 useFocusTrap 记住打开弹窗的控件后再移动焦点，否则关闭时无法返回原控件。
  useEffect(() => {
    if (!pending) return;
    if (pending.kind === "prompt") {
      inputRef.current?.focus();
      const frame = requestAnimationFrame(() => inputRef.current?.select());
      return () => cancelAnimationFrame(frame);
    }
    if (pending.kind === "confirm" && pending.destructive) cancelBtnRef.current?.focus();
    else confirmBtnRef.current?.focus();
  }, [pending]);

  useEffect(() => {
    if (!pending) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        settle(false);
      } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        e.stopImmediatePropagation();
        settle(true);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [pending, settle]);

  if (!active) return null;

  const compact = Boolean(anchor);
  const actionsOnly = compact && !active.message;
  const cancelButton = active.kind !== "alert" && (
    <button
      ref={cancelBtnRef}
      data-dialog-autofocus={destructive ? "true" : undefined}
      type="button"
      onClick={dismiss}
      className="pragent-dialog-cancel"
    >
      {active.cancelLabel || t("common.cancel")}
    </button>
  );
  return (
    <m.div
      inert={!pending}
      aria-hidden={!pending || undefined}
      initial={compact ? false : motionEnabled ? "hidden" : false}
      animate={compact ? "compact" : motionEnabled ? (pending ? "enter" : "exit") : "enter"}
      variants={DIALOG_BACKDROP_VARIANTS}
      transition={pending ? shadeTransition : exitTransition}
      className={`fixed inset-0 z-[110] ${
        compact
          ? ""
          : "flex items-center justify-center bg-black/35 p-4 backdrop-blur-[2px]"
      }`}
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
      <m.div
        ref={dialogRef}
        role={active.kind === "prompt" ? "dialog" : "alertdialog"}
        aria-modal={pending ? true : undefined}
        aria-label={actionsOnly ? active.title : undefined}
        aria-labelledby={actionsOnly ? undefined : "app-dialog-title"}
        aria-describedby={active.message ? "app-dialog-message" : undefined}
        onClick={(e) => e.stopPropagation()}
        data-compact={compact || undefined}
        data-actions-only={actionsOnly || undefined}
        data-destructive={destructive || undefined}
        initial={motionEnabled ? "hidden" : false}
        animate={motionEnabled ? (pending ? "enter" : "exit") : "enter"}
        variants={compact ? DIALOG_POPOVER_VARIANTS : modalVariants}
        transition={
          pending
            ? compact
              ? springs.snappy
              : modalEnterTransition
            : exitTransition
        }
        onAnimationComplete={(definition) => {
          if (definition === "exit") finishExit();
        }}
        className="pragent-dialog-card dsw-shadow-popover"
      >
        {!actionsOnly && (
          <div className="pragent-dialog-header">
            <h2 id="app-dialog-title" className="flex min-w-0 items-center gap-2 font-semibold text-tx-primary">
              {destructive && <AlertTriangle aria-hidden="true" className="size-4 shrink-0 text-danger" />}
              <span>{active.title}</span>
            </h2>
            {!compact && (
              <button
                type="button"
                aria-label={t("chat.dismiss")}
                onClick={dismiss}
                className="pragent-dismiss"
              >
                <X aria-hidden="true" size={15} />
              </button>
            )}
          </div>
        )}

        <div className="pragent-dialog-body">
          {active.message && (
            <p key={active.id} ref={messageRef} id="app-dialog-message" className="whitespace-pre-wrap text-tx-secondary">
              {active.message}
            </p>
          )}
          {active.kind === "prompt" && (
            <label className="block shrink-0 space-y-1.5">
              {active.inputLabel && <span className="block text-[12px] font-medium text-tx-secondary">{active.inputLabel}</span>}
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
                className="pragent-input w-full px-3 py-2 text-[13px] text-tx-primary"
              />
            </label>
          )}
        </div>

        <div className="pragent-dialog-actions">
          {!compact && cancelButton}
          <button
            ref={confirmBtnRef}
            type="button"
            disabled={active.kind === "prompt" && active.required && !draft.trim()}
            onClick={accept}
            className="pragent-dialog-confirm"
          >
            {active.confirmLabel || t("common.confirm")}
          </button>
          {compact && cancelButton}
        </div>
      </m.div>
    </m.div>
  );
};
