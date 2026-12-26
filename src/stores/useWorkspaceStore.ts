import { create } from "zustand";
import { api } from "@/lib/tauri";
import type { FileLineRange } from "@/lib/filePresentation";
import { useConfigStore } from "@/stores/useConfigStore";
import { useImagePreviewStore } from "@/stores/useImagePreviewStore";
import type { GitWorkspaceDiff } from "@/types/ipc";
import {
  applyGitDiffError,
  applyGitDiffSuccess,
  applyWorkspaceDirChildren,
  applyWorkspaceTree,
  createEmptyWorkspaceState,
  resetWorkspaceForCwd,
  setWorkspaceTreeSplitPct,
  type WorkspaceState,
} from "@/stores/workspaceState";

export interface WorkspaceStoreState extends WorkspaceState {

  setCwd: (cwd: string, projectCwd?: string) => Promise<void>;
  refreshTree: () => Promise<void>;
  refreshSelectedFile: () => Promise<void>;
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
  ...createEmptyWorkspaceState(),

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
    set(resetWorkspaceForCwd(get(), cwd, projectCwd));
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
      set((state) => applyWorkspaceTree(state, tree));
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
      set((state) => applyWorkspaceDirChildren(state, relPath, nodes));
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
    set((state) => setWorkspaceTreeSplitPct(state, pct));
  },

  setSelectedChangeFile(selectedChangeFile) {
    set({ selectedChangeFile });
  },

  async refreshSelectedFile() {
    const { cwd, selectedFile } = get();
    if (!cwd || !selectedFile) return;
    const path = selectedFile.relPath;
    const seq = ++previewSeq;
    const activeCwdSeq = cwdSeq;
    try {
      const payload = await api.workspaceReadFilePreview(cwd, path);
      if (
        seq !== previewSeq ||
        activeCwdSeq !== cwdSeq ||
        get().cwd !== cwd ||
        get().selectedFile?.relPath !== path
      ) return;
      set({ selectedFile: { ...payload, relPath: payload.relPath.replace(/\\/g, "/") } });
    } catch {
      // 保留上一次可读内容；外部文件暂时不可读不应清空预览。
    }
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
      left.unavailableReason !== right.unavailableReason ||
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
    set(applyGitDiffSuccess(get(), cwd, gitDiff));
  } catch (err) {
    if (seq === diffSeq && activeCwdSeq === cwdSeq && get().cwd === cwd) {
      set(applyGitDiffError(get(), err instanceof Error ? err.message : String(err)));
    }
  }
}
