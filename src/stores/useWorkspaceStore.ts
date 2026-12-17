import { create } from "zustand";
import { api } from "@/lib/tauri";
import type { FileLineRange } from "@/lib/filePresentation";
import { useConfigStore } from "@/stores/useConfigStore";
import { useImagePreviewStore } from "@/stores/useImagePreviewStore";
import type { FilePreviewPayload, FileTreeNode, GitWorkspaceDiff } from "@/types/ipc";

interface WorkspaceStoreState {
  cwd: string;
  projectCwd: string;
  tree: FileTreeNode[];
  expandedDirs: Record<string, boolean>;
  dirChildrenCache: Record<string, FileTreeNode[]>;
  fileFilter: string;
  treeSplitPct: number;
  selectedChangeFile: string | null;
  selectedFile: FilePreviewPayload | null;
  selectedFileRange?: FileLineRange;
  loadingTree: boolean;
  loadingPreview: boolean;
  gitDiff: GitWorkspaceDiff | null;
  /** Workspace path the current `gitDiff` snapshot belongs to (preserved across refetches). */
  gitDiffCwd: string | null;
  loadingGitDiff: boolean;
  gitDiffError: string | null;

  setCwd: (cwd: string, projectCwd?: string) => Promise<void>;
  refreshTree: () => Promise<void>;
  expandDir: (relPath: string) => Promise<FileTreeNode[]>;
  setDirExpanded: (relPath: string, expanded: boolean) => void;
  setFileFilter: (filter: string) => void;
  setTreeSplitPct: (pct: number) => void;
  setSelectedChangeFile: (path: string | null) => void;
  openFilePreview: (path: string, range?: FileLineRange, rootCwd?: string) => Promise<"file" | "image" | null>;
  refreshGitDiff: () => Promise<void>;
}

let cwdSeq = 0;
let treeSeq = 0;
let previewSeq = 0;
let diffSeq = 0;

export const useWorkspaceStore = create<WorkspaceStoreState>((set, get) => ({
  cwd: "",
  projectCwd: "",
  tree: [],
  expandedDirs: {},
  dirChildrenCache: {},
  fileFilter: "",
  treeSplitPct: 40,
  selectedChangeFile: null,
  selectedFile: null,
  loadingTree: false,
  loadingPreview: false,
  gitDiff: null,
  gitDiffCwd: null,
  loadingGitDiff: false,
  gitDiffError: null,

  async setCwd(cwd, projectCwd = cwd) {
    const state = get();
    if (
      cwd === state.cwd &&
      projectCwd === state.projectCwd &&
      (state.loadingTree || state.tree.length > 0 || !cwd)
    ) {
      return;
    }
    ++cwdSeq;
    const configCwd = cwd || projectCwd || undefined;
    set({
      cwd,
      projectCwd,
      tree: [],
      expandedDirs: {},
      dirChildrenCache: {},
      fileFilter: "",
      selectedChangeFile: null,
      selectedFile: null,
      selectedFileRange: undefined,
      loadingTree: Boolean(cwd),
      loadingPreview: false,
      gitDiff: null,
      gitDiffCwd: null,
      loadingGitDiff: Boolean(cwd),
      gitDiffError: null,
    });
    await Promise.all([
      get().refreshTree(),
      get().refreshGitDiff(),
      useConfigStore
        .getState()
        .refreshConfig(configCwd)
        .catch(() => {}),
      useConfigStore
        .getState()
        .refreshResources(configCwd ?? "")
        .catch(() => {}),
    ]);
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
    const activeCwdSeq = cwdSeq;
    if (!cwd) return [];
    const nodes = await api.workspaceListTree(cwd, relPath, 2);
    if (activeCwdSeq !== cwdSeq || get().cwd !== cwd) return [];
    set((s) => ({
      dirChildrenCache: { ...s.dirChildrenCache, [relPath]: nodes },
    }));
    return nodes;
  },

  setDirExpanded(relPath, expanded) {
    set((s) => ({
      expandedDirs: { ...s.expandedDirs, [relPath]: expanded },
    }));
  },

  setFileFilter(fileFilter) {
    set({ fileFilter });
  },

  setTreeSplitPct(pct) {
    set({ treeSplitPct: Math.max(18, Math.min(72, Math.round(pct))) });
  },

  setSelectedChangeFile(selectedChangeFile) {
    set({ selectedChangeFile });
  },

  async openFilePreview(path, range, rootCwd) {
    const workspaceCwd = get().cwd;
    const previewRoot = rootCwd ?? workspaceCwd;
    if (!previewRoot) return null;
    const seq = ++previewSeq;
    const activeCwdSeq = cwdSeq;
    set({ loadingPreview: true });
    try {
      const payload = await api.workspaceReadFilePreview(previewRoot, path);
      if (
        seq !== previewSeq ||
        activeCwdSeq !== cwdSeq ||
        (!rootCwd && get().cwd !== workspaceCwd)
      ) {
        return null;
      }
      if (payload.kind === "image" && payload.content) {
        useImagePreviewStore.getState().openGallery([
          {
            data: payload.content,
            mimeType: payload.mimeType ?? "image/png",
            name: payload.relPath,
          },
        ]);
        set({ loadingPreview: false });
        return "image";
      }
      set({ selectedFile: payload, selectedFileRange: range, loadingPreview: false });
      return "file";
    } catch {
      if (seq === previewSeq) set({ loadingPreview: false });
      return null;
    }
  },

  async refreshGitDiff() {
    const cwd = get().cwd;
    if (!cwd) {
      set({ loadingGitDiff: false, gitDiffError: null });
      return;
    }
    const seq = ++diffSeq;
    const activeCwdSeq = cwdSeq;
    set({ loadingGitDiff: true, gitDiffError: null });
    try {
      const gitDiff = await api.workspaceGitStatusAndDiff(cwd);
      if (seq !== diffSeq || activeCwdSeq !== cwdSeq || get().cwd !== cwd) return;
      set({ gitDiff, gitDiffCwd: cwd, loadingGitDiff: false, gitDiffError: null });
    } catch (err) {
      if (seq === diffSeq && activeCwdSeq === cwdSeq && get().cwd === cwd) {
        set({
          loadingGitDiff: false,
          gitDiffError: err instanceof Error ? err.message : String(err),
        });
      }
    }
  },
}));
