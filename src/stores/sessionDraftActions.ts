import type { DraftSnapshot } from "@/lib/draftPersistence";
import { HERO_DRAFT_KEY } from "@/lib/draftPersistence";
import type { ImageAttachment } from "@/types/ipc";

interface SessionDraftReadState {
  current: { sessionId: string } | null;
  draftsBySession: Record<string, DraftSnapshot>;
  composerDraft: string;
  composerImages: ImageAttachment[];
}

type SessionDraftWriteState = Omit<SessionDraftReadState, "current">;

interface SessionDraftStateAccess {
  get: () => SessionDraftReadState;
  update: (updater: (state: SessionDraftWriteState) => Partial<SessionDraftWriteState>) => void;
}

export interface SessionDraftActions {
  setComposerDraft: (text: string) => void;
  setComposerImages: (images: ImageAttachment[]) => void;
  consumeComposerDraft: (
    sessionId: string | undefined,
    draft: DraftSnapshot,
  ) => (() => void) | undefined;
}

/** Creates the Composer's edit, consume, and retry/rollback operations. */
export function createSessionDraftActions(store: SessionDraftStateAccess): SessionDraftActions {
  return {
    setComposerDraft(text) {
      const key = store.get().current?.sessionId ?? HERO_DRAFT_KEY;
      store.update((state) => ({
        composerDraft: text,
        draftsBySession: {
          ...state.draftsBySession,
          [key]: {
            text,
            images: state.draftsBySession[key]?.images ?? state.composerImages,
          } satisfies DraftSnapshot,
        },
      }));
    },

    setComposerImages(images) {
      const key = store.get().current?.sessionId ?? HERO_DRAFT_KEY;
      store.update((state) => ({
        composerImages: images,
        draftsBySession: {
          ...state.draftsBySession,
          [key]: {
            text: state.draftsBySession[key]?.text ?? state.composerDraft,
            images,
          } satisfies DraftSnapshot,
        },
      }));
    },

    // Each edit replaces the draft object, even when the user types and then deletes text.
    // Only roll back if this submission still owns the empty draft.
    consumeComposerDraft(sessionId, draft) {
      const state = store.get();
      if (
        state.current?.sessionId !== sessionId ||
        state.composerDraft !== draft.text ||
        state.composerImages !== draft.images
      ) return;

      const key = sessionId ?? HERO_DRAFT_KEY;
      const empty: DraftSnapshot = { text: "", images: [] };
      store.update(() => ({
        composerDraft: empty.text,
        composerImages: empty.images,
        draftsBySession: { ...state.draftsBySession, [key]: empty },
      }));
      return () => {
        const latest = store.get();
        if (latest.draftsBySession[key] !== empty) return;
        store.update(() => ({
          draftsBySession: { ...latest.draftsBySession, [key]: draft },
          ...(latest.current?.sessionId === sessionId
            ? { composerDraft: draft.text, composerImages: draft.images }
            : {}),
        }));
      };
    },
  };
}
