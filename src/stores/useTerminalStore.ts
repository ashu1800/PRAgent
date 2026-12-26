import { create } from "zustand";
import { api } from "@/lib/tauri";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";

const MAX_PENDING_CHUNK_CHARS = 2_000_000;

export interface TerminalTabItem {
  id: string;
  title: string;
  shellName: string;
  cwd: string;
  projectCwd: string;
  exited: boolean;
  exitCode?: number;
}

interface TerminalStoreState {
  directoryRequest: { cwd: string; directory: string } | null;
  tabs: TerminalTabItem[];
  activeByCwd: ReadonlyMap<string, string>;
  spawning: ReadonlyMap<string, string>;
  beginSpawn: (cwd: string, projectCwd: string) => boolean;
  finishSpawn: (cwd: string) => void;
  pendingChunks: Record<string, string[]>;

  addTab: (tab: TerminalTabItem) => void;
  appendPendingChunk: (id: string, chunk: string) => void;
  consumePendingChunks: (id: string) => string[];
  renameTab: (id: string, title: string) => void;
  setActiveTab: (id: string) => void;
  markExited: (id: string, exitCode?: number) => void;
  closeTab: (id: string) => Promise<void>;
  projectTabs: (project: string) => TerminalTabItem[];
  projectStarting: (project: string) => boolean;
}

export const useTerminalStore = create<TerminalStoreState>((set, get) => ({
  directoryRequest: null,
  tabs: [],
  activeByCwd: new Map(),
  spawning: new Map(),
  beginSpawn(cwd, projectCwd) {
    const key = normalizeWorkspacePathKey(cwd);
    if (get().spawning.has(key)) return false;
    set({ spawning: new Map(get().spawning).set(key, normalizeWorkspacePathKey(projectCwd)) });
    return true;
  },
  finishSpawn(cwd) {
    const spawning = new Map(get().spawning);
    spawning.delete(normalizeWorkspacePathKey(cwd));
    set({ spawning });
  },
  pendingChunks: {},

  addTab(tab) {
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeByCwd: new Map(s.activeByCwd).set(normalizeWorkspacePathKey(tab.cwd), tab.id),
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
    const tab = get().tabs.find((item) => item.id === id);
    if (tab) set({ activeByCwd: new Map(get().activeByCwd).set(normalizeWorkspacePathKey(tab.cwd), id) });
  },

  markExited(id, exitCode) {
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === id ? { ...t, exited: true, exitCode } : t)),
    }));
  },

  projectTabs(project) {
    const key = normalizeWorkspacePathKey(project);
    return get().tabs.filter((tab) => normalizeWorkspacePathKey(tab.projectCwd) === key);
  },

  projectStarting(project) {
    return [...get().spawning.values()].includes(normalizeWorkspacePathKey(project));
  },

  async closeTab(id) {
    const tab = get().tabs.find((item) => item.id === id);
    if (!tab) return;
    if (!tab.exited) await api.terminalKill(id);
    set((s) => {
      const remaining = s.tabs.filter((t) => t.id !== id);
      const activeByCwd = new Map(s.activeByCwd);
      const key = normalizeWorkspacePathKey(tab.cwd);
      if (activeByCwd.get(key) === id) {
        const siblings = remaining.filter((item) => normalizeWorkspacePathKey(item.cwd) === key);
        const next = siblings[siblings.length - 1];
        if (next) activeByCwd.set(key, next.id);
        else activeByCwd.delete(key);
      }
      const nextChunks = { ...s.pendingChunks };
      delete nextChunks[id];
      return { tabs: remaining, activeByCwd, pendingChunks: nextChunks };
    });
  },
}));
