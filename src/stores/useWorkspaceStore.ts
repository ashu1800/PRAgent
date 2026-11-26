import { create } from "zustand";
import { api } from "@/lib/tauri";
import { useConfigStore } from "@/stores/useConfigStore";
import type { FilePreviewPayload, FileTreeNode, GitWorkspaceDiff } from "@/types/ipc";

interface WorkspaceStoreState {
  cwd: string;
  tree: FileTreeNode[];
  selectedFile: FilePreviewPayload | null;
  loadingTree: boolean;
  loadingPreview: boolean;
  gitDiff: GitWorkspaceDiff | null;

  setCwd: (cwd: string) => Promise<void>;
  refreshTree: () => Promise<void>;
  expandDir: (relPath: string) => Promise<FileTreeNode[]>;
  openFilePreview: (path: string) => Promise<void>;
  refreshGitDiff: () => Promise<void>;
}

let cwdSeq = 0;
let treeSeq = 0;
let previewSeq = 0;
let diffSeq = 0;

export const useWorkspaceStore = create<WorkspaceStoreState>((set, get) => ({
  cwd: "",
  tree: [],
  selectedFile: null,
  loadingTree: false,
  loadingPreview: false,
  gitDiff: null,

  async setCwd(cwd) {
    const seq = ++cwdSeq;
    set({ cwd, tree: [], selectedFile: null, gitDiff: null });
    await Promise.all([
      get().refreshTree(),
      get().refreshGitDiff(),
      useConfigStore
        .getState()
        .refreshConfig(cwd)
        .catch(() => {}),
      useConfigStore
        .getState()
        .refreshResources(cwd)
        .catch(() => {}),
    ]);
    if (seq !== cwdSeq) return;
  },

  async refreshTree() {
    const cwd = get().cwd;
    if (!cwd) return;
    const seq = ++treeSeq;
    const activeCwdSeq = cwdSeq;
    set({ loadingTree: true });
    try {
      const tree = await api.workspaceListTree(cwd, undefined, 2);
      if (seq !== treeSeq || activeCwdSeq !== cwdSeq || get().cwd !== cwd) return;
      set({ tree, loadingTree: false });
    } catch {
      if (seq === treeSeq) set({ loadingTree: false });
    }
  },

  async expandDir(relPath) {
    const cwd = get().cwd;
    if (!cwd) return [];
    return api.workspaceListTree(cwd, relPath, 2);
  },

  async openFilePreview(path) {
    const cwd = get().cwd;
    if (!cwd) return;
    const seq = ++previewSeq;
    const activeCwdSeq = cwdSeq;
    set({ loadingPreview: true });
    try {
      const payload = await api.workspaceReadFilePreview(cwd, path);
      if (seq !== previewSeq || activeCwdSeq !== cwdSeq || get().cwd !== cwd) return;
      set({ selectedFile: payload, loadingPreview: false });
    } catch {
      if (seq === previewSeq) set({ loadingPreview: false });
    }
  },

  async refreshGitDiff() {
    const cwd = get().cwd;
    if (!cwd) return;
    const seq = ++diffSeq;
    const activeCwdSeq = cwdSeq;
    try {
      const gitDiff = await api.workspaceGitStatusAndDiff(cwd);
      if (seq !== diffSeq || activeCwdSeq !== cwdSeq || get().cwd !== cwd) return;
      set({ gitDiff });
    } catch {
      // ignore
    }
  },
}));
