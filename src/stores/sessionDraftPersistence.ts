import type { StoreApi } from "zustand";
import {
  flushDraftSave,
  scheduleDraftSave,
  type DraftSnapshot,
} from "@/lib/draftPersistence";

interface DraftPersistenceState {
  draftsBySession: Record<string, DraftSnapshot>;
  draftAutoSaveFailed: boolean;
}

/** Keeps the store's drafts synchronized with localStorage for the app lifetime. */
export function installSessionDraftPersistence<T extends DraftPersistenceState>(
  store: StoreApi<T>,
  restoredUpdatedAt: Record<string, number>,
): void {
  const draftUpdatedAt = { ...restoredUpdatedAt };

  for (const key of Object.keys(store.getState().draftsBySession)) {
    draftUpdatedAt[key] ??= Date.now();
  }

  store.subscribe((state, previous) => {
    if (state.draftsBySession === previous.draftsBySession) return;

    const now = Date.now();
    for (const key of Object.keys(state.draftsBySession)) {
      const next = state.draftsBySession[key];
      const prev = previous.draftsBySession[key];
      if (!prev || prev.text !== next.text || prev.images !== next.images) {
        draftUpdatedAt[key] = now;
      }
    }

    for (const key of Object.keys(previous.draftsBySession)) {
      if (!(key in state.draftsBySession)) delete draftUpdatedAt[key];
    }

    scheduleDraftSave(state.draftsBySession, draftUpdatedAt, (success) => {
      if (store.getState().draftAutoSaveFailed !== !success) {
        store.setState((current) => ({ ...current, draftAutoSaveFailed: !success }));
      }
    });
  });

  if (typeof window !== "undefined") {
    window.addEventListener("beforeunload", flushDraftSave);
    window.addEventListener("pagehide", flushDraftSave);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushDraftSave();
    });
  }
}
