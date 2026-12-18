import { useEffect, useMemo, useState } from "react";
import { RefreshCw, GitPullRequest, Sparkles, FolderOpen, FolderTree } from "lucide-react";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import { appendComposerReference } from "@/lib/composerDraft";
import { useAppStore } from "@/stores/useAppStore";
import { Tooltip } from "@/components/ui/Tooltip";
import { Select } from "@/components/ui/Select";
import { FileTypeIcon } from "@/components/ui/FileTypeIcon";
import { DiffView } from "@/components/tools/DiffView";
import { appPrompt } from "@/components/ui/AppDialog";
import { appToast } from "@/lib/toast";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import { api } from "@/lib/tauri";
import type { DiffHunk, GitFileDiff } from "@/types/ipc";
import { PullRequestPanel } from "./PullRequestPanel";
import { WorkbenchPath } from "./WorkbenchPath";

type DiffGroup = "staged" | "unstaged";

export function ChangesDiffTab() {
  const cwd = useWorkspaceStore((s) => s.cwd);
  return <WorkspaceChanges key={cwd} cwd={cwd} />;
}

function WorkspaceChanges({ cwd }: { cwd: string }) {
  const gitDiff = useWorkspaceStore((s) => s.gitDiff);
  const loadingGitDiff = useWorkspaceStore((s) => s.loadingGitDiff);
  const gitDiffError = useWorkspaceStore((s) => s.gitDiffError);
  const refreshGitDiff = useWorkspaceStore((s) => s.refreshGitDiff);
  const sessionModifiedFiles = useSessionStore((s) => s.sessionModifiedFiles);
  const openFilePreview = useWorkspaceStore((s) => s.openFilePreview);
  const setActiveMainView = useAppStore((s) => s.setActiveMainView);
  const requestedChangeFile = useWorkspaceStore((s) => s.selectedChangeFile);
  const setSelectedChangeFile = useWorkspaceStore((s) => s.setSelectedChangeFile);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [group, setGroup] = useState<DiffGroup | null>(null);

  useEffect(() => {
    if (!requestedChangeFile || !gitDiff) return;
    const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
    const target = norm(requestedChangeFile);
    const inUnstaged = gitDiff.unstaged.find(
      (f) => norm(f.path) === target || norm(f.path).endsWith(`/${target}`)
    );
    const inStaged = gitDiff.staged.find(
      (f) => norm(f.path) === target || norm(f.path).endsWith(`/${target}`)
    );
    if (inUnstaged) {
      setGroup("unstaged");
      setSelectedFile(inUnstaged.path);
    } else if (inStaged) {
      setGroup("staged");
      setSelectedFile(inStaged.path);
    }
    setSelectedChangeFile(null);
  }, [requestedChangeFile, gitDiff, setSelectedChangeFile]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [committed, setCommitted] = useState<string | null>(null);
  const [showPullRequest, setShowPullRequest] = useState(false);
  const [fileListOpen, setFileListOpen] = useState(false);
  const { t } = useI18n();

  if (!cwd) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-xs text-tx-muted">
        {t("changes.openWs")}
      </div>
    );
  }

  if (gitDiff && !gitDiff.isGitRepo) {
    return (
      <div className="p-3 space-y-2">
        <div className="text-xs text-tx-muted">
          {t("changes.notGit")}
        </div>
        {sessionModifiedFiles.length === 0 ? (
          <div className="text-xs text-tx-muted italic">{t("changes.noModified")}</div>
        ) : (
          sessionModifiedFiles.map((f) => (
            <div key={f} className="rounded-md border border-bd-subtle bg-surface px-2.5 py-1.5 font-mono text-xs">
              {f}
            </div>
          ))
        )}
      </div>
    );
  }

  const staged = gitDiff?.staged ?? [];
  const unstaged = gitDiff?.unstaged ?? [];
  const effectiveGroup = group ?? (unstaged.length > 0 ? "unstaged" : "staged");
  const files = effectiveGroup === "staged" ? staged : unstaged;
  const hasChanges = staged.length + unstaged.length > 0;
  const activeDiff = files.find((f) => f.path === selectedFile) ?? files[0] ?? null;
  const snapshot = gitDiff?.commitSnapshot;
  const commitIssue = gitDiff?.commitIssue ?? "unavailable";

  const openActiveFile = async () => {
    if (!activeDiff || activeDiff.status === "D") return;
    if ((await openFilePreview(activeDiff.path)) === "file") setActiveMainView("files");
  };

  const runAction = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setCommitted(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (useWorkspaceStore.getState().cwd === cwd) await refreshGitDiff();
      setBusy(false);
    }
  };

  const buildDraftCommitMessage = () => {
    if (staged.length === 0) return "";
    const names = staged.slice(0, 3).map((f) => f.path.split(/[\\/]/).pop() || f.path);
    const suffix = staged.length > 3 ? ` (+${staged.length - 3})` : "";
    const hasOnlyAdds = staged.every((f) => f.status === "A");
    const prefix = hasOnlyAdds ? "feat" : "chore";
    return `${prefix}: update ${names.join(", ")}${suffix}`;
  };

  const commit = (defaultValue?: string) => {
    if (!snapshot) return;
    void runAction(async () => {
      const message = await appPrompt({
        title: t("changes.commit"),
        message: t("changes.commitConfirm", { count: staged.length }),
        defaultValue,
        required: true,
        placeholder: t("changes.commitMessage"),
        confirmLabel: t("changes.commit"),
      });
      if (!message?.trim() || useWorkspaceStore.getState().cwd !== cwd) return;
      const result = await api.workspaceGitCommit(cwd, message.trim(), snapshot);
      if (result.status === "committed") {
        setCommitted(result.id);
      } else {
        setError(t(`changes.reviewIssue.${result.issue}`));
      }
    });
  };

  return (
    <div className="pragent-changes relative flex h-full flex-col" data-has-selection={activeDiff ? "true" : "false"} data-file-list-open={fileListOpen ? "true" : "false"}>
      <div className="pragent-wb-bar pragent-changes-bar flex-wrap justify-between">
        <div className="flex min-w-0 items-center gap-4">
          <span className="shrink-0 text-[13px] font-semibold tabular-nums">
            {showPullRequest ? t("pr.remoteReview") : t("changes.gitHeader", { count: gitDiff?.files.length ?? 0 })}
          </span>
          {!showPullRequest && (
            <div role="tablist" aria-label={t("wb.tab.changes")} className="dsw-settings-segmented">
              {(["staged", "unstaged"] as const).map((key, idx) => (
                <button
                  key={key}
                  id={`changes-tab-${key}`}
                  type="button"
                  role="tab"
                  aria-selected={effectiveGroup === key}
                  data-active={effectiveGroup === key || undefined}
                  tabIndex={effectiveGroup === key ? 0 : -1}
                  disabled={busy}
                  onClick={() => { setGroup(key); setSelectedFile(null); }}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                      e.preventDefault();
                      const nextKey = idx === 0 ? "unstaged" : "staged";
                      setGroup(nextKey);
                      setSelectedFile(null);
                      document.getElementById(`changes-tab-${nextKey}`)?.focus();
                    }
                  }}
                  className="dsw-settings-segment flex-1 tabular-nums cursor-pointer disabled:opacity-50"
                >
                  {t(key === "staged" ? "changes.staged" : "changes.unstaged", { count: (key === "staged" ? staged : unstaged).length })}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1">
          {!showPullRequest && activeDiff && (
            <button type="button" className="pragent-changes-list-toggle pragent-wb-icon" aria-label={t("changes.list")} aria-expanded={fileListOpen} onClick={() => setFileListOpen((open) => !open)}>
              <FolderTree aria-hidden="true" className="size-3.5" />
            </button>
          )}
          <button type="button" aria-pressed={showPullRequest} onClick={() => setShowPullRequest((previous) => !previous)}
            className={`inline-flex h-[28px] items-center gap-[6px] rounded-md px-2 text-[12px] focus-visible:ring-1 focus-visible:ring-accent cursor-pointer ${showPullRequest ? "bg-accent-subtle text-accent-ink font-medium" : "text-tx-secondary hover:bg-hover hover:text-tx-primary"}`}>
            <GitPullRequest aria-hidden="true" className="size-3.5" />{t("pr.title")}
          </button>
          {!showPullRequest && (
            <Tooltip content={t("changes.refresh")}>
              <button type="button" disabled={busy} onClick={refreshGitDiff} aria-label={t("changes.refresh")}
                className="pragent-wb-icon">
                <RefreshCw className={loadingGitDiff ? "animate-spin" : ""} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      {showPullRequest ? <PullRequestPanel key={cwd} cwd={cwd} /> : <>

      {error && <p role="alert" className="shrink-0 px-3 py-1.5 text-xs text-danger">{t("changes.actionFailed")}: {error}</p>}
      {committed && <p role="status" className="shrink-0 px-3 py-1.5 text-xs text-success">{t("changes.commitSucceeded", { id: committed })}</p>}

      {gitDiff === null ? (
        gitDiffError ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-xs">
            <p role="alert" className="break-words text-danger">{gitDiffError}</p>
            <button
              type="button"
              onClick={() => void refreshGitDiff()}
              className="rounded border border-bd-strong bg-surface px-2.5 py-1 text-tx-primary hover:bg-hover cursor-pointer"
            >
              {t("app.retry")}
            </button>
          </div>
        ) : (
          <div role="status" className="flex flex-1 items-center justify-center text-xs text-tx-muted">
            {loadingGitDiff ? t("files.loading") : t("changes.clean")}
          </div>
        )
      ) : !hasChanges ? (
        <div className="flex flex-1 items-center justify-center text-xs text-tx-muted">
          {t("changes.clean")}
        </div>
      ) : files.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-xs text-tx-muted">
          {t("changes.noChangesInView")}
        </div>
      ) : (
        <div className="pragent-changes-panes relative flex flex-1 min-h-0 flex-row">
          <div data-testid="changes-file-list" className="pragent-changes-list h-full min-h-0 shrink-0 overflow-y-auto p-[8px] space-y-[2px]">
            {files.map((f) => (
              <button
                key={f.path}
                type="button"
                aria-label={`${f.path} +${f.addedLines} -${f.removedLines}`}
                aria-current={activeDiff?.path === f.path ? "true" : undefined}
                onClick={() => { setSelectedFile(f.path); setFileListOpen(false); }}
                className="pragent-wb-row flex items-center gap-[8px] px-[10px] py-[7px]"
              >
                <FileTypeIcon filename={f.path} size={16} />
                <WorkbenchPath path={f.path} stacked />
                <span className="pragent-diff-stat">
                  <span className="text-[var(--diff-add-ink)]">+{f.addedLines}</span>
                  <span className="text-[var(--diff-del-ink)]">-{f.removedLines}</span>
                </span>
              </button>
            ))}
          </div>

          {activeDiff && (
            <div data-testid="changes-diff-pane" className="pragent-changes-diff flex-1 min-w-0 min-h-0 overflow-hidden flex flex-col bg-code">
              <div className="pragent-wb-bar">
                <WorkbenchPath path={activeDiff.path} status={activeDiff.status} />
                <Tooltip content={t("changes.openFile")}>
                  <button
                    type="button"
                    disabled={activeDiff.status === "D"}
                    onClick={() => void openActiveFile()}
                    aria-label={t("changes.openFile")}
                    className="pragent-wb-icon"
                  >
                    <FolderOpen aria-hidden="true" className="size-3.5" />
                  </button>
                </Tooltip>
                {effectiveGroup === "unstaged" && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void runAction(() => api.workspaceGitStage(cwd, activeDiff.path))}
                    className="pragent-wb-action"
                  >
                    {t("changes.stageFile")}
                  </button>
                )}
                {effectiveGroup === "staged" && activeDiff.status !== "U" && (
                  <button type="button" disabled={busy}
                    onClick={() => void runAction(() => api.workspaceGitUnstage(cwd, activeDiff.path))}
                    className="pragent-wb-action">
                    {t("changes.unstageFile")}
                  </button>
                )}
              </div>
              <div className="flex min-h-0 flex-1 flex-col overflow-auto">
                <GitHunkReview key={JSON.stringify([effectiveGroup, activeDiff.path])} cwd={cwd} group={effectiveGroup} file={activeDiff} />
              </div>
            </div>
          )}
        </div>
      )}

      {effectiveGroup === "staged" && staged.length > 0 && (
        <div className="shrink-0 border-t border-bd-subtle bg-canvas px-3 py-2">
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              disabled={busy || !snapshot}
              onClick={() => commit()}
              className="pragent-wb-action pragent-commit"
            >
              {t("changes.commit")}
            </button>
            <Tooltip content={t("changes.commitDraftFromDiff")}>
              <button
                type="button"
                disabled={busy || !snapshot}
                onClick={() => commit(buildDraftCommitMessage())}
                aria-label={t("changes.commitDraftFromDiff")}
                className="pragent-wb-action inline-flex items-center gap-1.5"
              >
                <Sparkles className="h-3.5 w-3.5 text-accent" />
                <span>{t("changes.commitDraftFromDiff")}</span>
              </button>
            </Tooltip>
          </div>
          {!snapshot && <p className="mt-1.5 text-xs text-tx-muted">{t(`changes.reviewIssue.${commitIssue}`)}</p>}
        </div>
      )}
      </>}
    </div>
  );
}

function hunkRange(hunk: DiffHunk) {
  return `-${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines}`;
}

function GitHunkReview({ cwd, group, file }: { cwd: string; group: DiffGroup; file: GitFileDiff }) {
  const { t } = useI18n();
  const [selected, setSelected] = useState(0);
  const [notice, setNotice] = useState("");
  const sessionId = useSessionStore((state) => state.current?.sessionId);
  const sessionCwd = useSessionStore((state) => state.current?.cwd);
  const canQuote = Boolean(sessionId && normalizeWorkspacePathKey(sessionCwd ?? "") === normalizeWorkspacePathKey(cwd));
  const index = Math.min(selected, file.hunks.length - 1);
  const hunk = file.hunks[index];
  const hunkList = useMemo(() => (hunk ? [hunk] : []), [hunk]);
  if (!hunk) return <p className="p-3 text-xs text-tx-muted">{t("changes.diffUnavailable")}</p>;

  const quote = () => {
    const session = useSessionStore.getState();
    if (!canQuote || session.current?.sessionId !== sessionId || useWorkspaceStore.getState().cwd !== cwd) return;
    const path = JSON.stringify(file.path).replaceAll("@", "\\u0040");
    const reference = t(group === "staged" ? "changes.hunkReference.staged" : "changes.hunkReference.unstaged", { path, range: hunkRange(hunk) });
    appendComposerReference(reference);
    setNotice(t("changes.hunkQuoted"));
    appToast.success(t("changes.hunkQuoted"));
  };

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-[8px] border-b border-bd-subtle bg-surface px-[10px] py-[6px] text-[12px]">
        <label className="flex min-w-0 max-w-[440px] flex-[1_1_224px] items-center gap-[8px] text-tx-secondary">
          <span className="shrink-0">{t("changes.hunk")}</span>
          <Select value={String(index)} onChange={(value) => { setSelected(Number(value)); setNotice(""); }}
            ariaLabel={t("changes.hunk")}
            optionClassName="font-mono"
            className="min-h-[28px] min-w-0 flex-1 rounded-md border border-bd-subtle bg-canvas px-2 font-mono text-[12px] text-tx-primary hover:border-bd-strong focus-visible:ring-1 focus-visible:ring-accent">
            {file.hunks.map((item, position) => <option key={position} value={position}>{position + 1}/{file.hunks.length} · @@ {hunkRange(item)} @@</option>)}
          </Select>
        </label>
        <button type="button" disabled={!canQuote} onClick={quote}
          className="pragent-wb-action ml-auto">
          {t("changes.hunkQuote")}
        </button>
        {notice && <p role="status" className="basis-full text-tx-muted">{notice}</p>}
      </div>
      <DiffView key={index} hunks={hunkList} maxHeightClass="min-h-[76px] flex-1" hideSingleHunkHeader />
    </>
  );
}
