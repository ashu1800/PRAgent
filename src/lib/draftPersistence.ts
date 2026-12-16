import type { ImageAttachment } from "@/types/ipc";

/**
 * Draft persistence for the composer.
 *
 * Drafts are stored in localStorage. If a snapshot exceeds the size or storage
 * limit, keep the previous snapshot rather than writing one with missing content.
 *
 * All pure helpers are kept free of `window`/store imports so they can be unit
 * tested under Node.
 */

export const DRAFTS_STORAGE_KEY = "pragent-drafts-v1";
export const HERO_DRAFT_KEY = "__hero__";

/** Maximum text length for a draft included in a snapshot. */
export const MAX_DRAFT_TEXT_CHARS = 400_000;
/**
 * Total base64 budget for all attached images across drafts. Chromium's local
 * storage quota is about 5,000,000 characters per origin; leaving room for text
 * and app preferences keeps full snapshots below that limit. Larger attachments
 * are compressed on ingestion before they reach the draft store.
 */
export const MAX_IMAGE_BASE64_CHARS = 4_000_000;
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

/** Serializes newest drafts first, prioritizing text and shedding images when budgets are exceeded. */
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
  const maxImageChars = limits.maxImageChars ?? MAX_IMAGE_BASE64_CHARS;
  let imageBudget = maxImageChars;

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
    if (!draft.text && images.length === 0) continue;
    payload.drafts[key] = { text: draft.text, images, updatedAt: at || now };
  }
  return JSON.stringify(payload);
}

export function draftImageChars(draft: DraftSnapshot): number {
  return draft.images.reduce((sum, image) => sum + image.data.length, 0);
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

function sameImage(left: ImageAttachment, right: ImageAttachment): boolean {
  return left.data === right.data
    && left.mimeType === right.mimeType
    && left.name === right.name;
}

/** Verifies every retained non-empty draft was serialized without losing text or images. */
function snapshotIsComplete(
  drafts: Record<string, DraftSnapshot>,
  updatedAt: Record<string, number>,
  persisted: Record<string, DraftSnapshot>
): boolean {
  const expected = Object.entries(drafts)
    .filter(([, draft]) => draft.text.length > 0 || draft.images.length > 0)
    .map(([key, draft]) => ({ key, draft, at: updatedAt[key] ?? 0 }))
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_PERSISTED_DRAFTS);
  for (const { key, draft } of expected) {
    if (draft.text.length > MAX_DRAFT_TEXT_CHARS) return false;
    const saved = persisted[key];
    if (
      !saved ||
      saved.text !== draft.text ||
      saved.images.length !== draft.images.length ||
      !saved.images.every((image, index) => sameImage(image, draft.images[index]))
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Writes a draft snapshot only when every retained draft fits intact. Quota or
 * budget failures keep the previous snapshot instead of overwriting it with
 * missing text or images.
 */
export function writePersistedDrafts(
  drafts: Record<string, DraftSnapshot>,
  updatedAt: Record<string, number>,
  now: number
): boolean {
  const store = storage();
  if (!store) return false;
  const serialized = serializeDrafts(drafts, updatedAt, now);
  const persisted = parsePersistedPayload(serialized).drafts;
  if (!snapshotIsComplete(drafts, updatedAt, persisted)) return false;
  try {
    store.setItem(DRAFTS_STORAGE_KEY, serialized);
    return true;
  } catch {
    return false;
  }
}

const SAVE_DEBOUNCE_MS = 400;

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let pending: {
  drafts: Record<string, DraftSnapshot>;
  updatedAt: Record<string, number>;
  onSaved: (success: boolean) => void;
} | null = null;

/** Debounced write, coalescing keystrokes into one localStorage update. */
export function scheduleDraftSave(
  drafts: Record<string, DraftSnapshot>,
  updatedAt: Record<string, number>,
  onSaved: (success: boolean) => void,
): void {
  pending = { drafts, updatedAt, onSaved };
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
  const { drafts, updatedAt, onSaved } = pending;
  pending = null;
  onSaved(writePersistedDrafts(drafts, updatedAt, Date.now()));
}
