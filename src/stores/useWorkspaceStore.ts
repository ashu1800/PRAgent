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
  treeSplitPct: number | null;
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
  expandDir: (relPath: string) => Promise<void>;
  setDirExpanded: (relPath: string, expanded: boolean) => void;
  setFileFilter: (filter: string) => void;
  setTreeSplitPct: (pct: number) => void;
  setSelectedChangeFile: (path: string | null) => void;
  openFilePreview: (path: string, range?: FileLineRange, rootCwd?: string | Promise<string | null>) => Promise<"file" | "image" | "stale" | null>;
  refreshGitDiff: () => Promise<void>;
  pollGitDiffSilent: () => Promise<void>;
}

let cwdSeq = 0;
let treeSeq = 0;
let previewSeq = 0;
let diffSeq = 0;
const pendingDirs = new Map<string, Promise<void>>();

export const useWorkspaceStore = create<WorkspaceStoreState>((set, get) => ({
  cwd: "",
  projectCwd: "",
  tree: [],
  expandedDirs: {},
  dirChildrenCache: {},
  fileFilter: "",
  // 首次展示按面板宽度自适应，用户调宽后再沿用指定比例。
  treeSplitPct: null,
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
    pendingDirs.clear();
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
      // 新树到达后，展开的目录按需重读；旧响应不能写回同名目录。
      pendingDirs.clear();
      set({ tree, dirChildrenCache: {}, loadingTree: false });
    } catch {
      if (seq === treeSeq) set({ loadingTree: false });
    }
  },

  async expandDir(relPath) {
    const { cwd, dirChildrenCache } = get();
    if (!cwd || dirChildrenCache[relPath]) return;
    const pending = pendingDirs.get(relPath);
    if (pending) return pending;

    const request = api.workspaceListTree(cwd, relPath, 2).then((nodes) => {
      if (pendingDirs.get(relPath) !== request) return;
      set((s) => ({ dirChildrenCache: { ...s.dirChildrenCache, [relPath]: nodes } }));
    }, (error) => {
      if (pendingDirs.get(relPath) === request) throw error;
    }).finally(() => {
      if (pendingDirs.get(relPath) === request) pendingDirs.delete(relPath);
    });
    pendingDirs.set(relPath, request);
    return request;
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
    const seq = ++previewSeq;
    const activeCwdSeq = cwdSeq;
    const isCurrent = () => seq === previewSeq && activeCwdSeq === cwdSeq;
    set({ loadingPreview: true });
    try {
      // 下载目录解析也属于本次预览。过期请求不是读取失败，调用方不应弹窗或再尝试其他路径。
      const previewRoot = rootCwd === undefined ? workspaceCwd : await rootCwd;
      if (!isCurrent()) return "stale";
      if (!previewRoot) {
        set({ loadingPreview: false });
        return null;
      }
      const payload = await api.workspaceReadFilePreview(previewRoot, path);
      if (!isCurrent()) return "stale";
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
      // 筛选只临时展开匹配项。预览成功后记住实际路径，清空筛选或从变更跳转时仍能定位。
      const relPath = payload.relPath.replace(/\\/g, "/");
      const expandedDirs = { ...get().expandedDirs };
      if (previewRoot === workspaceCwd) {
        const parts = relPath.split("/");
        for (let i = 1; i < parts.length; i++) expandedDirs[parts.slice(0, i).join("/")] = true;
      }
      set({ selectedFile: { ...payload, relPath }, selectedFileRange: range, expandedDirs, loadingPreview: false });
      return "file";
    } catch {
      if (!isCurrent()) return "stale";
      set({ loadingPreview: false });
      return null;
    }
  },

  async refreshGitDiff() {
    await runGitDiffRefresh(get, set, false);
  },

  async pollGitDiffSilent() {
    await runGitDiffRefresh(get, set, true);
  },
}));

function sameGitDiffFiles(
  a: GitWorkspaceDiff["files"],
  b: GitWorkspaceDiff["files"]
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (
      left.path !== right.path ||
      left.status !== right.status ||
      left.addedLines !== right.addedLines ||
      left.removedLines !== right.removedLines ||
      left.hunks.length !== right.hunks.length
    ) {
      return false;
    }
    for (let h = 0; h < left.hunks.length; h++) {
      const lh = left.hunks[h];
      const rh = right.hunks[h];
      if (
        lh.oldStart !== rh.oldStart ||
        lh.newStart !== rh.newStart ||
        lh.lines.length !== rh.lines.length
      ) {
        return false;
      }
      for (let l = 0; l < lh.lines.length; l++) {
        if (
          lh.lines[l].kind !== rh.lines[l].kind ||
          lh.lines[l].content !== rh.lines[l].content
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

function sameGitWorkspaceDiff(
  prev: GitWorkspaceDiff | null,
  next: GitWorkspaceDiff
): boolean {
  if (!prev) return false;
  return (
    prev.isGitRepo === next.isGitRepo &&
    prev.branch === next.branch &&
    prev.headSha === next.headSha &&
    prev.commitSnapshot === next.commitSnapshot &&
    prev.commitIssue === next.commitIssue &&
    sameGitDiffFiles(prev.files, next.files) &&
    sameGitDiffFiles(prev.staged, next.staged) &&
    sameGitDiffFiles(prev.unstaged, next.unstaged)
  );
}

async function runGitDiffRefresh(
  get: () => WorkspaceStoreState,
  set: (partial: Partial<WorkspaceStoreState>) => void,
  silent: boolean
): Promise<void> {
  const cwd = get().cwd;
  if (!cwd) {
    set({ loadingGitDiff: false, gitDiffError: null });
    return;
  }
  const seq = ++diffSeq;
  const activeCwdSeq = cwdSeq;
  if (!silent) {
    set({ loadingGitDiff: true, gitDiffError: null });
  }
  try {
    const gitDiff = await api.workspaceGitStatusAndDiff(cwd);
    if (seq !== diffSeq || activeCwdSeq !== cwdSeq || get().cwd !== cwd) return;
    if (
      get().gitDiffCwd === cwd &&
      get().gitDiffError === null &&
      sameGitWorkspaceDiff(get().gitDiff, gitDiff)
    ) {
      if (get().loadingGitDiff) set({ loadingGitDiff: false });
      return;
    }
    set({ gitDiff, gitDiffCwd: cwd, loadingGitDiff: false, gitDiffError: null });
  } catch (err) {
    if (seq === diffSeq && activeCwdSeq === cwdSeq && get().cwd === cwd) {
      set({
        loadingGitDiff: false,
        gitDiffError: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
