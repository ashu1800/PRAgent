import { create } from "zustand";
import type { DraftSnapshot } from "@/lib/draftPersistence";
import type { ImageAttachment } from "@/types/ipc";

interface SavedDraft extends DraftSnapshot { id: string }
const key = "pragent-saved-drafts-v1";

function readDrafts(): SavedDraft[] {
  const raw = localStorage.getItem(key);
  if (!raw) return [];
  const list: unknown = JSON.parse(raw);
  if (!Array.isArray(list) || !list.every((d) => d && typeof d.id === "string" &&
    typeof d.text === "string" && Array.isArray(d.images) && d.images.every((im: ImageAttachment) =>
      im && typeof im.data === "string" && typeof im.mimeType === "string" && (im.name == null || typeof im.name === "string")))) {
    throw new Error("Invalid saved drafts");
  }
  return list;
}

function snapshot(draft: DraftSnapshot): SavedDraft {
  return { ...draft, id: crypto.randomUUID() };
}

interface DraftShelf {
  drafts: SavedDraft[];
  refresh: () => void;
  save: (current: DraftSnapshot) => void;
  take: (id: string, current: DraftSnapshot) => SavedDraft | undefined;
}

export const useDraftShelf = create<DraftShelf>((set) => {
  const persist = (drafts: SavedDraft[]) => {
    if (drafts.length) localStorage.setItem(key, JSON.stringify(drafts));
    else localStorage.removeItem(key);
    set({ drafts });
  };
  return {
    drafts: [],
    refresh() {
      try { set({ drafts: readDrafts() }); } catch { /* 保留内存中的列表，不覆盖无法读取的本地数据。 */ }
    },
    save(current) {
      if (current.text.trim() || current.images.length) persist([snapshot(current), ...readDrafts()]);
    },
    take(id, current) {
      const drafts = readDrafts();
      const chosen = drafts.find((d) => d.id === id);
      if (!chosen) { set({ drafts }); return; }
      const rest = drafts.filter((d) => d.id !== id);
      if (current.text || current.images.length) rest.unshift(snapshot(current));
      persist(rest);
      return chosen;
    },
  };
});
