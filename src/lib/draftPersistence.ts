import type { ImageAttachment } from "@/types/ipc";

/**
 * Draft persistence for the composer.
 *
 * Drafts used to live only in memory, so closing the window (or reloading) threw
 * away whatever the user had typed. This module snapshots them into localStorage
 * with conservative size limits, and degrades instead of failing when the payload
 * does not fit: images are dropped first, then the least recently edited drafts.
 *
 * All pure helpers are kept free of `window`/store imports so they can be unit
 * tested under Node.
 */

export const DRAFTS_STORAGE_KEY = "pragent-drafts-v1";
export const HERO_DRAFT_KEY = "__hero__";

/** A single draft never exceeds this many characters; larger ones are skipped. */
export const MAX_DRAFT_TEXT_CHARS = 400_000;
/**
 * Total base64 budget for all attached images across drafts. Kept well under the
 * ~5 MB localStorage quota because the whole payload is re-serialized on every
 * debounced save and must leave room for other app preferences.
 */
export const MAX_IMAGE_BASE64_CHARS = 1_500_000;
/** Upper bound on restored drafts, newest first. */
export const MAX_PERSISTED_DRAFTS = 60;

export interface DraftSnapshot {
  text: string;
  images: ImageAttachment[];
}

export interface PersistedDraft extends DraftSnapshot {
  updatedAt: number;
}

interface PersistedPayload {
  version: 1;
  drafts: Record<string, PersistedDraft>;
}

const VERSION = 1 as const;

function isImageAttachment(value: unknown): value is ImageAttachment {
  if (!value || typeof value !== "object") return false;
  const im = value as Record<string, unknown>;
  return typeof im.data === "string" && typeof im.mimeType === "string";
}

export interface PersistedDrafts {
  drafts: Record<string, DraftSnapshot>;
  updatedAt: Record<string, number>;
}

/**
 * Parses stored JSON into drafts plus their edit times, dropping anything
 * malformed instead of throwing.
 */
function parsePersistedPayload(raw: string | null | undefined): PersistedDrafts {
  const empty: PersistedDrafts = { drafts: {}, updatedAt: {} };
  if (!raw) return empty;
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!payload || typeof payload !== "object") return empty;
  const stored = (payload as Partial<PersistedPayload>).drafts;
  if (!stored || typeof stored !== "object") return empty;

  for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const draft = value as Record<string, unknown>;
    const text = typeof draft.text === "string" ? draft.text : "";
    const images = Array.isArray(draft.images) ? draft.images.filter(isImageAttachment) : [];
    if (!text && images.length === 0) continue;
    empty.drafts[key] = { text, images };
    const at = draft.updatedAt;
    if (typeof at === "number" && Number.isFinite(at)) empty.updatedAt[key] = at;
  }
  return empty;
}

/** Parses stored drafts, dropping anything malformed instead of throwing. */
export function parsePersistedDrafts(raw: string | null | undefined): Record<string, DraftSnapshot> {
  return parsePersistedPayload(raw).drafts;
}

/**
 * Picks the drafts worth keeping and encodes them as JSON.
 *
 * Steps, in order: drop drafts beyond `maxDrafts` (oldest edit first), skip texts
 * over the per-draft cap, then shed attached images once the shared budget is
 * exhausted. Text always wins over images: losing a pasted screenshot is
 * recoverable, losing a long prompt is not.
 */
export function serializeDrafts(
  drafts: Record<string, DraftSnapshot>,
  updatedAt: Record<string, number>,
  now: number,
  limits: {
    maxDrafts?: number;
    maxTextChars?: number;
    maxImageChars?: number;
  } = {}
): string {
  const maxDrafts = limits.maxDrafts ?? MAX_PERSISTED_DRAFTS;
  const maxTextChars = limits.maxTextChars ?? MAX_DRAFT_TEXT_CHARS;
  let imageBudget = limits.maxImageChars ?? MAX_IMAGE_BASE64_CHARS;

  // Eligibility is decided before the quota cut so empty or oversized drafts
  // cannot displace a real one from the limited history.
  const entries = Object.entries(drafts)
    .filter(([, draft]) => draft.text.length <= maxTextChars && (draft.text.length > 0 || draft.images.length > 0))
    .map(([key, draft]) => ({ key, draft, at: updatedAt[key] ?? 0 }))
    .sort((a, b) => b.at - a.at)
    .slice(0, maxDrafts);

  const payload: PersistedPayload = { version: VERSION, drafts: {} };
  for (const { key, draft, at } of entries) {
    const images: ImageAttachment[] = [];
    for (const image of draft.images) {
      if (image.data.length > imageBudget) continue;
      imageBudget -= image.data.length;
      images.push(image);
    }
    // Text always wins over images, so a draft can still become empty here once
    // the shared image budget is spent.
    if (!draft.text && images.length === 0) continue;
    payload.drafts[key] = { text: draft.text, images, updatedAt: at || now };
  }
  return JSON.stringify(payload);
}

function storage(): Storage | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    // Private mode / disabled storage: drafts stay in memory only.
    return null;
  }
}

/** Reads persisted drafts and their last-edit times. Never throws. */
export function loadPersistedDrafts(): PersistedDrafts {
  const store = storage();
  if (!store) return { drafts: {}, updatedAt: {} };
  try {
    return parsePersistedPayload(store.getItem(DRAFTS_STORAGE_KEY));
  } catch {
    return { drafts: {}, updatedAt: {} };
  }
}

/**
 * Writes the draft snapshot, degrading rather than throwing on quota errors:
 * first the full snapshot, then without images, then with a shorter history.
 * Returns false only when nothing at all could be stored.
 */
export function writePersistedDrafts(
  drafts: Record<string, DraftSnapshot>,
  updatedAt: Record<string, number>,
  now: number
): boolean {
  const store = storage();
  if (!store) return false;
  const attempts = [
    {},
    { maxImageChars: 0 },
    { maxDrafts: 10, maxImageChars: 0 },
  ];
  for (const limits of attempts) {
    try {
      store.setItem(DRAFTS_STORAGE_KEY, serializeDrafts(drafts, updatedAt, now, limits));
      return true;
    } catch {
      // Quota exceeded: try the next, smaller representation.
    }
  }
  try {
    store.removeItem(DRAFTS_STORAGE_KEY);
  } catch {
    // ignore
  }
  return false;
}

const SAVE_DEBOUNCE_MS = 400;

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let pending: { drafts: Record<string, DraftSnapshot>; updatedAt: Record<string, number> } | null = null;

/** Debounced write, coalescing keystrokes into one localStorage update. */
export function scheduleDraftSave(
  drafts: Record<string, DraftSnapshot>,
  updatedAt: Record<string, number>
): void {
  pending = { drafts, updatedAt };
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushDraftSave();
  }, SAVE_DEBOUNCE_MS);
}

/** Writes any pending snapshot immediately (window close / tab hidden). */
export function flushDraftSave(): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!pending) return;
  const { drafts, updatedAt } = pending;
  pending = null;
  writePersistedDrafts(drafts, updatedAt, Date.now());
}
