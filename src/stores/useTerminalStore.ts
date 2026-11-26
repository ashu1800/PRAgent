import { create } from "zustand";
import { api } from "@/lib/tauri";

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
    set((s) => {
      const prev = s.pendingChunks[id] || [];
      return {
        pendingChunks: {
          ...s.pendingChunks,
          [id]: prev.length > 512 ? [...prev.slice(-256), chunk] : [...prev, chunk],
        },
      };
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
    await api.terminalKill(id).catch(() => {});
    const remaining = get().tabs.filter((t) => t.id !== id);
    const nextActive =
      get().activeTabId === id
        ? remaining[remaining.length - 1]?.id || null
        : get().activeTabId;
    set((s) => {
      const nextChunks = { ...s.pendingChunks };
      delete nextChunks[id];
      return { tabs: remaining, activeTabId: nextActive, pendingChunks: nextChunks };
    });
  },
}));
