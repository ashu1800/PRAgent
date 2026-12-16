import { create } from "zustand";
import {
  MAX_DRAFT_TEXT_CHARS,
  type DraftSnapshot,
} from "../lib/draftPersistence.ts";
import type { ImageAttachment } from "../types/ipc.ts";

interface SavedDraft extends DraftSnapshot { id: string }

const BASE_KEY = "pragent-saved-drafts-v1";
export const HERO_DRAFT_SCOPE = "__hero__";
const MAX_SAVED_DRAFTS = 30;

/** The shelf refuses a save it cannot honour instead of silently dropping images. */
export class DraftShelfError extends Error {
  readonly reason: "too-large" | "storage";

  constructor(reason: "too-large" | "storage") {
    super(reason === "too-large" ? "Draft exceeds the local draft budget" : "Draft storage unavailable");
    this.reason = reason;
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

/** Keeps newest drafts, never silently stripping images to fit. */
function fitDrafts(drafts: SavedDraft[], maxDrafts = MAX_SAVED_DRAFTS): SavedDraft[] {
  return drafts
    .slice(0, maxDrafts)
    .filter((draft) => draft.text.length <= MAX_DRAFT_TEXT_CHARS && (draft.text.trim() || draft.images.length));
}

/** Persist the bounded shelf atomically; quota failures keep the previous shelf intact. */
function persist(scope: string, drafts: SavedDraft[]): SavedDraft[] {
  const fitted = fitDrafts(drafts);
  try {
    localStorage.setItem(scopeKey(scope), JSON.stringify(fitted));
    return fitted;
  } catch {
    throw new DraftShelfError("storage");
  }
}

function snapshot(draft: DraftSnapshot): SavedDraft {
  if (draft.text.length > MAX_DRAFT_TEXT_CHARS) {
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
