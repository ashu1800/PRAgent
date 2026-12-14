import type { DraftSnapshot } from "../lib/draftPersistence.ts";
import { HERO_DRAFT_KEY } from "../lib/draftPersistence.ts";
import type { DisplayEntry, ImageAttachment } from "../types/ipc.ts";

interface PreviousDraftSession {
  sessionId: string;
  hasUserPrompt: boolean;
  draft?: DraftSnapshot;
}

export function hasUserPrompt(entries: DisplayEntry[] | undefined): boolean {
  return Boolean(
    entries?.some(
      (entry) => entry.kind === "message" && entry.message.role === "user",
    ),
  );
}

/** Carries an untouched new-session draft forward, falling back to the hero draft. */
export function selectDraftForNewSession(
  previous: PreviousDraftSession | null,
  heroDraft: DraftSnapshot | undefined,
): DraftSnapshot | undefined {
  if (
    previous &&
    !previous.hasUserPrompt &&
    (previous.draft?.text || previous.draft?.images.length)
  ) {
    return previous.draft;
  }
  return heroDraft;
}

/** Preserves a draft from an untouched session when navigating to another session. */
export function preserveDraftAsHero(
  drafts: Record<string, DraftSnapshot>,
  previous: { sessionId: string; entries: DisplayEntry[] } | null,
  nextSessionId: string,
  composerDraft: string,
  composerImages: ImageAttachment[],
): Record<string, DraftSnapshot> {
  if (
    !previous ||
    previous.sessionId === nextSessionId ||
    hasUserPrompt(previous.entries)
  ) {
    return drafts;
  }

  const previousDraft = drafts[previous.sessionId] ?? {
    text: composerDraft,
    images: composerImages,
  };
  if (!previousDraft.text && previousDraft.images.length === 0) return drafts;

  return { ...drafts, [HERO_DRAFT_KEY]: previousDraft };
}

/** Restores one queued item after the current draft, keeping queued image order. */
export function appendQueuedInputToDraft(
  draft: DraftSnapshot,
  queuedText: string,
  queuedImages: ImageAttachment[],
): DraftSnapshot {
  const text = queuedText ? (draft.text ? `${draft.text}\n${queuedText}` : queuedText) : draft.text;
  return { text, images: [...draft.images, ...queuedImages] };
}

/** Moves the selected draft to a new session and consumes the temporary hero slot. */
export function assignDraftToNewSession(
  drafts: Record<string, DraftSnapshot>,
  sessionId: string,
  draft: DraftSnapshot | undefined,
): Record<string, DraftSnapshot> {
  const next = { ...drafts };
  delete next[HERO_DRAFT_KEY];
  if (draft?.text || draft?.images.length) next[sessionId] = draft;
  return next;
}

/** Removes a deleted session's draft while retaining all other session drafts. */
export function removeSessionDraft(
  drafts: Record<string, DraftSnapshot>,
  sessionId: string | undefined,
): Record<string, DraftSnapshot> {
  if (!sessionId) return drafts;
  const next = { ...drafts };
  delete next[sessionId];
  return next;
}

/** Installs the prompt used to fork a session as the new session's draft. */
export function installForkDraft(
  drafts: Record<string, DraftSnapshot>,
  sessionId: string,
  draft: DraftSnapshot | undefined,
): { draftsBySession: Record<string, DraftSnapshot>; draft: DraftSnapshot } {
  const nextDraft = draft ?? { text: "", images: [] };
  return {
    draftsBySession: draft ? { ...drafts, [sessionId]: draft } : drafts,
    draft: nextDraft,
  };
}
