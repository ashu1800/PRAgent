import { create } from "zustand";
import { api } from "@/lib/tauri";

const MAX_PENDING_CHUNK_CHARS = 2_000_000;

export interface TerminalTabItem {
  id: string;
  title: string;
  shellName: string;
  cwd: string;
  exited: boolean;
  exitCode?: number;
}

interface TerminalStoreState {
  tabs: TerminalTabItem[];
  activeTabId: string | null;
  pendingChunks: Record<string, string[]>;

  addTab: (tab: TerminalTabItem) => void;
  appendPendingChunk: (id: string, chunk: string) => void;
  consumePendingChunks: (id: string) => string[];
  renameTab: (id: string, title: string) => void;
  setActiveTab: (id: string) => void;
  markExited: (id: string, exitCode?: number) => void;
  closeTab: (id: string) => Promise<void>;
}

export const useTerminalStore = create<TerminalStoreState>((set, get) => ({
  tabs: [],
  activeTabId: null,
  pendingChunks: {},

  addTab(tab) {
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeTabId: tab.id,
    }));
  },

  appendPendingChunk(id, chunk) {
    if (!chunk) return;
    set((s) => {
      if (!s.tabs.some((t) => t.id === id)) return s;
      const boundedChunk =
        chunk.length > MAX_PENDING_CHUNK_CHARS
          ? chunk.slice(-MAX_PENDING_CHUNK_CHARS)
          : chunk;
      const prev = s.pendingChunks[id];
      if (!prev) {
        return { pendingChunks: { ...s.pendingChunks, [id]: [boundedChunk] } };
      }
      // Cap by characters (same order of magnitude as the session store's live-output cap) so a
      // chatty background build does not silently lose its head; drop oldest chunks first.
      let next = [...prev, boundedChunk];
      let total = 0;
      for (let i = next.length - 1; i >= 0; i -= 1) {
        total += next[i].length;
        if (total > MAX_PENDING_CHUNK_CHARS) {
          next = next.slice(i + 1);
          break;
        }
      }
      if (next.length === 0) next = [boundedChunk];
      return { pendingChunks: { ...s.pendingChunks, [id]: next } };
    });
  },

  consumePendingChunks(id) {
    const chunks = get().pendingChunks[id] || [];
    if (chunks.length > 0) {
      set((s) => {
        const next = { ...s.pendingChunks };
        delete next[id];
        return { pendingChunks: next };
      });
    }
    return chunks;
  },

  renameTab(id, title) {
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === id ? { ...t, title } : t)),
    }));
  },

  setActiveTab(id) {
    set({ activeTabId: id });
  },

  markExited(id, exitCode) {
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === id ? { ...t, exited: true, exitCode } : t)),
    }));
  },

  async closeTab(id) {
    set((s) => {
      const remaining = s.tabs.filter((t) => t.id !== id);
      const nextActive =
        s.activeTabId === id ? remaining[remaining.length - 1]?.id || null : s.activeTabId;
      const nextChunks = { ...s.pendingChunks };
      delete nextChunks[id];
      return { tabs: remaining, activeTabId: nextActive, pendingChunks: nextChunks };
    });
    await api.terminalKill(id).catch(() => {});
  },
}));
