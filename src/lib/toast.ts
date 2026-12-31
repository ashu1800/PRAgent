import { create } from "zustand";

export type ToastTone = "info" | "success" | "warning" | "error";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastItem extends ToastOptions {
  id: number;
  tone: ToastTone;
  title: string;
  durationMs: number;
}

interface ToastState {
  items: ToastItem[];
  enqueue: (item: Omit<ToastItem, "id">) => number;
  dismiss: (id: number) => void;
  clear: () => void;
}

const MAX_VISIBLE_TOASTS = 4;
let nextToastId = 1;

/** 顶部通知栈与底部确认条分开计数：通知爆发时不会挤掉带「撤销」的底部提示。 */
export function trimToastItems(items: ToastItem[]): ToastItem[] {
  const trimGroup = (group: ToastItem[]) => {
    const persistent = group.filter((item) => item.durationMs <= 0);
    const transient = group.filter((item) => item.durationMs > 0);
    const transientLimit = Math.max(0, MAX_VISIBLE_TOASTS - persistent.length);
    return [
      ...(transientLimit > 0 ? transient.slice(-transientLimit) : []),
      ...persistent,
    ];
  };
  const bottom = trimGroup(items.filter((item) => item.placement === "bottom-center"));
  const top = trimGroup(items.filter((item) => item.placement !== "bottom-center"));
  return [...bottom, ...top];
}

export const useToastStore = create<ToastState>((set) => ({
  items: [],
  enqueue: (item) => {
    const id = nextToastId++;
    set((s) => ({
      items: trimToastItems([...s.items, { ...item, id }]),
    }));
    return id;
  },
  dismiss: (id) =>
    set((s) => ({
      items: s.items.filter((item) => item.id !== id),
    })),
  clear: () => set({ items: [] }),
}));

export interface ToastOptions {
  placement?: "top-right" | "bottom-center";
  message?: string;
  durationMs?: number;
  pauseOnInteraction?: boolean;
  action?: ToastAction;
  onClose?: () => void;
}

function notify(tone: ToastTone, title: string, opts?: ToastOptions): number {
  const needsAttention = tone === "warning" || tone === "error";
  return useToastStore.getState().enqueue({
    tone,
    title,
    message: opts?.message,
    placement: opts?.placement,
    durationMs: opts?.durationMs ?? (needsAttention ? 4800 : 3200),
    pauseOnInteraction: opts?.pauseOnInteraction,
    action: opts?.action,
    onClose: opts?.onClose,
  });
}

export const appToast = {
  info: (title: string, opts?: ToastOptions) => notify("info", title, opts),
  success: (title: string, opts?: ToastOptions) => notify("success", title, opts),
  warning: (title: string, opts?: ToastOptions) => notify("warning", title, opts),
  error: (title: string, opts?: ToastOptions) => notify("error", title, opts),
  dismiss(id: number) {
    useToastStore.getState().dismiss(id);
  },
  clear() {
    useToastStore.getState().clear();
  },
};
