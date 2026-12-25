import type { FileLineRange } from "../lib/filePresentation.ts";
import type { FilePreviewPayload, FileTreeNode, GitWorkspaceDiff } from "../types/ipc.ts";

export interface WorkspaceState {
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
  gitDiffCwd: string | null;
  loadingGitDiff: boolean;
  gitDiffError: string | null;
}

export function createEmptyWorkspaceState(): WorkspaceState {
  return {
    cwd: "",
    projectCwd: "",
    tree: [],
    expandedDirs: {},
    dirChildrenCache: {},
    fileFilter: "",
    treeSplitPct: null,
    selectedChangeFile: null,
    selectedFile: null,
    loadingTree: false,
    loadingPreview: false,
    gitDiff: null,
    gitDiffCwd: null,
    loadingGitDiff: false,
    gitDiffError: null,
  };
}

export function resetWorkspaceForCwd(
  state: WorkspaceState,
  cwd: string,
  projectCwd: string,
): WorkspaceState {
  return {
    ...state,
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
  };
}

export function applyWorkspaceTree(
  state: WorkspaceState,
  tree: FileTreeNode[],
): WorkspaceState {
  return { ...state, tree, dirChildrenCache: {}, loadingTree: false };
}

export function applyWorkspaceDirChildren(
  state: WorkspaceState,
  relPath: string,
  nodes: FileTreeNode[],
): WorkspaceState {
  return {
    ...state,
    dirChildrenCache: { ...state.dirChildrenCache, [relPath]: nodes },
  };
}

export function setWorkspaceTreeSplitPct(state: WorkspaceState, pct: number): WorkspaceState {
  return { ...state, treeSplitPct: Math.max(18, Math.min(72, Math.round(pct))) };
}

export function applyGitDiffSuccess(
  state: WorkspaceState,
  cwd: string,
  gitDiff: GitWorkspaceDiff,
): WorkspaceState {
  return { ...state, gitDiff, gitDiffCwd: cwd, loadingGitDiff: false, gitDiffError: null };
}

export function applyGitDiffError(state: WorkspaceState, error: string): WorkspaceState {
  return { ...state, loadingGitDiff: false, gitDiffError: error };
}
