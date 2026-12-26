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

export const useToastStore = create<ToastState>((set) => ({
  items: [],
  enqueue: (item) => {
    const id = nextToastId++;
    set((s) => ({
      items: [...s.items, { ...item, id }].slice(-MAX_VISIBLE_TOASTS),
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
