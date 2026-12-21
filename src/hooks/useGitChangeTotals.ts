import { useMemo } from "react";
import { normalizeWorkspacePathKey, toRelativeDisplayPath } from "@/lib/agentHelpers";
import { readCodeRefactorFiles } from "@/lib/liveFileStats";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";

export interface GitChangeTotals {
  added: number;
  removed: number;
}

/**
 * 优先显示当前工作区的 Git 快照，尚未返回时统计活动分支上实际写入的文件。
 */
export function useGitChangeTotals(): GitChangeTotals {
  const gitDiff = useWorkspaceStore((s) => s.gitDiff);
  const gitDiffCwd = useWorkspaceStore((s) => s.gitDiffCwd);
  const cwd = useWorkspaceStore((s) => s.cwd);
  const sessionCwd = useSessionStore((s) => s.current?.cwd);
  const sessionModifiedFiles = useSessionStore((s) => s.sessionModifiedFiles);
  const linearEntries = useSessionStore((s) => s.current?.linearEntries);

  return useMemo(() => {
    const root = sessionCwd || cwd;
    // A snapshot is only usable for the workspace it was fetched from. While switching
    // sessions the store keeps the previous result around until the new fetch lands; using
    // it would attribute another folder's changes to this conversation.
    const snapshotOwned =
      gitDiff !== null &&
      normalizeWorkspacePathKey(gitDiffCwd ?? "") === normalizeWorkspacePathKey(root);
    if (snapshotOwned) {
      if (!gitDiff.isGitRepo) return { added: 0, removed: 0 };
      const files = gitDiff.files;
      // A loaded snapshot is authoritative even when it has no rows: falling back to old
      // edit/write tool results here would resurrect counts after a commit or revert.
      if (files.length === 0) return { added: 0, removed: 0 };
      return files.reduce<GitChangeTotals>(
        (totals, file) => ({
          added: totals.added + Math.max(0, file.addedLines),
          removed: totals.removed + Math.max(0, file.removedLines),
        }),
        { added: 0, removed: 0 }
      );
    }
    if (sessionModifiedFiles.length === 0) return { added: 0, removed: 0 };

    const stats = new Map<string, GitChangeTotals>();
    for (const entry of linearEntries ?? []) {
      if (entry.kind !== "message" || entry.message.role !== "toolResult") continue;
      const { toolName, isError, details } = entry.message;
      if (isError || details?.fileUnchanged) continue;
      const edits = toolName === "code_refactor" ? readCodeRefactorFiles(details)
        : (toolName === "edit" || toolName === "write") && details ? [details] : [];
      for (const edit of edits) {
        const path = toolName === "code_refactor" ? edit.recordedPath ?? edit.path : edit.path;
        if (!path) continue;
        const key = toRelativeDisplayPath(path, root).toLowerCase();
        const previous = stats.get(key) ?? { added: 0, removed: 0 };
        previous.added += Math.max(0, edit.addedLines ?? 0);
        previous.removed += Math.max(0, edit.removedLines ?? 0);
        stats.set(key, previous);
      }
    }

    let added = 0;
    let removed = 0;
    for (const filePath of sessionModifiedFiles) {
      const stat = stats.get(toRelativeDisplayPath(filePath, root).toLowerCase());
      if (!stat) continue;
      added += stat.added;
      removed += stat.removed;
    }
    return { added, removed };
  }, [cwd, gitDiff, gitDiffCwd, linearEntries, sessionCwd, sessionModifiedFiles]);
}
