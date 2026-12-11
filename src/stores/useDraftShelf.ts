import { create } from "zustand";
import {
  MAX_DRAFT_TEXT_CHARS,
  MAX_IMAGE_BASE64_CHARS,
  type DraftSnapshot,
} from "@/lib/draftPersistence";
import type { ImageAttachment } from "@/types/ipc";

interface SavedDraft extends DraftSnapshot { id: string }

const BASE_KEY = "pragent-saved-drafts-v1";
export const HERO_DRAFT_SCOPE = "__hero__";
const MAX_SAVED_DRAFTS = 30;

/** The shelf refuses a save it cannot honour instead of silently dropping images. */
export class DraftShelfError extends Error {
  constructor(readonly reason: "too-large" | "storage") {
    super(reason === "too-large" ? "Draft exceeds the local draft budget" : "Draft storage unavailable");
  }
}

function scopeKey(scope: string): string {
  return `${BASE_KEY}:${encodeURIComponent(scope || HERO_DRAFT_SCOPE)}`;
}

function isImage(value: unknown): value is ImageAttachment {
  if (!value || typeof value !== "object") return false;
  const image = value as Record<string, unknown>;
  return typeof image.data === "string"
    && typeof image.mimeType === "string"
    && (image.name == null || typeof image.name === "string");
}

function isSavedDraft(value: unknown): value is SavedDraft {
  if (!value || typeof value !== "object") return false;
  const draft = value as Record<string, unknown>;
  return typeof draft.id === "string"
    && typeof draft.text === "string"
    && Array.isArray(draft.images)
    && draft.images.every(isImage);
}

/**
 * Reads and validates saved drafts. Malformed individual entries are dropped, but an
 * unreadable payload throws so the caller keeps the in-memory list instead of
 * overwriting data it could not understand.
 */
function readDrafts(scope: string): SavedDraft[] {
  const raw = localStorage.getItem(scopeKey(scope));
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DraftShelfError("storage");
  }
  if (!Array.isArray(parsed)) throw new DraftShelfError("storage");
  return parsed.filter(isSavedDraft);
}

/**
 * Applies the same budget as the composer's in-progress drafts: newest first, text
 * always wins, and images are kept until the shared base64 budget is spent.
 */
function fitDrafts(drafts: SavedDraft[], maxDrafts = MAX_SAVED_DRAFTS): SavedDraft[] {
  let imageBudget = MAX_IMAGE_BASE64_CHARS;
  const fitted: SavedDraft[] = [];
  for (const draft of drafts.slice(0, maxDrafts)) {
    if (draft.text.length > MAX_DRAFT_TEXT_CHARS) continue;
    const images: ImageAttachment[] = [];
    for (const image of draft.images) {
      if (image.data.length > imageBudget) continue;
      imageBudget -= image.data.length;
      images.push(image);
    }
    if (draft.text.trim() || images.length) fitted.push({ ...draft, images });
  }
  return fitted;
}

/**
 * Persists with degradation: first the full budgeted list, then fewer older drafts.
 * The newest draft is always first, so a quota failure never silently drops what the
 * user just tried to save. Throws instead of clearing the shelf when nothing fits.
 */
function persist(scope: string, drafts: SavedDraft[]): SavedDraft[] {
  const key = scopeKey(scope);
  for (const candidate of [
    fitDrafts(drafts),
    fitDrafts(drafts, 10),
    fitDrafts(drafts, 3),
  ]) {
    try {
      localStorage.setItem(key, JSON.stringify(candidate));
      return candidate;
    } catch {
      // Quota exceeded: retry with a shorter history before giving up.
    }
  }
  throw new DraftShelfError("storage");
}

function snapshot(draft: DraftSnapshot): SavedDraft {
  const imageSize = draft.images.reduce((total, image) => total + image.data.length, 0);
  // Both saving and swapping put the new snapshot first. Reject it before writing
  // anything if fitting the history would drop any part of the current input.
  if (draft.text.length > MAX_DRAFT_TEXT_CHARS || imageSize > MAX_IMAGE_BASE64_CHARS) {
    throw new DraftShelfError("too-large");
  }
  return { ...draft, id: crypto.randomUUID() };
}

interface DraftShelf {
  drafts: SavedDraft[];
  scope: string;
  refresh: (scope?: string) => void;
  save: (scope: string, current: DraftSnapshot) => void;
  take: (scope: string, id: string, current: DraftSnapshot) => SavedDraft | undefined;
  clear: (scope?: string) => void;
}

export const useDraftShelf = create<DraftShelf>((set, get) => ({
  drafts: [],
  scope: HERO_DRAFT_SCOPE,
  refresh(scope = get().scope) {
    const next = scope || HERO_DRAFT_SCOPE;
    try {
      set({ scope: next, drafts: readDrafts(next) });
    } catch {
      // Keep an already loaded list for the same scope; never replace it with data we
      // could not parse. Switching to another scope starts empty.
      if (next !== get().scope) set({ scope: next, drafts: [] });
    }
  },
  save(scope, current) {
    const target = scope || HERO_DRAFT_SCOPE;
    if (!current.text.trim() && !current.images.length) return;
    const snap = snapshot(current);
    const existing = readDrafts(target);
    const drafts = persist(target, [snap, ...existing]);
    set({ scope: target, drafts });
  },
  take(scope, id, current) {
    const target = scope || HERO_DRAFT_SCOPE;
    const drafts = readDrafts(target);
    const chosen = drafts.find((draft) => draft.id === id);
    if (!chosen) {
      set({ scope: target, drafts });
      return;
    }
    const rest = drafts.filter((draft) => draft.id !== id);
    if (current.text.trim() || current.images.length) rest.unshift(snapshot(current));
    const stored = persist(target, rest);
    set({ scope: target, drafts: stored });
    return chosen;
  },
  clear(scope = get().scope) {
    const target = scope || HERO_DRAFT_SCOPE;
    localStorage.removeItem(scopeKey(target));
    set({ scope: target, drafts: [] });
  },
}));
