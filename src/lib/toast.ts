import { create } from "zustand";

export type ToastTone = "info" | "success" | "error";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastItem {
  id: number;
  tone: ToastTone;
  title: string;
  message?: string;
  durationMs: number;
  action?: ToastAction;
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
  message?: string;
  durationMs?: number;
  action?: ToastAction;
}

export const appToast = {
  info(title: string, opts?: ToastOptions): number {
    return useToastStore.getState().enqueue({
      tone: "info",
      title,
      message: opts?.message,
      durationMs: opts?.durationMs ?? 3200,
      action: opts?.action,
    });
  },
  success(title: string, opts?: ToastOptions): number {
    return useToastStore.getState().enqueue({
      tone: "success",
      title,
      message: opts?.message,
      durationMs: opts?.durationMs ?? 3200,
      action: opts?.action,
    });
  },
  error(title: string, opts?: ToastOptions): number {
    return useToastStore.getState().enqueue({
      tone: "error",
      title,
      message: opts?.message,
      durationMs: opts?.durationMs ?? 4800,
      action: opts?.action,
    });
  },
  dismiss(id: number) {
    useToastStore.getState().dismiss(id);
  },
  clear() {
    useToastStore.getState().clear();
  },
};
