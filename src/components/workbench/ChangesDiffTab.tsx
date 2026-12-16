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
      <div className="flex flex-wrap items-center justify-between gap-2 border-b-[0.5px] border-bd-divider px-3 py-1.5 text-[11px] text-tx-muted">
        <div className="flex min-w-0 items-center gap-3">
          <span className="shrink-0 font-medium text-tx-secondary">
            {showPullRequest ? t("pr.remoteReview") : t("changes.gitHeader", { count: gitDiff?.files.length ?? 0 })}
          </span>
          {!showPullRequest && (
            <div role="tablist" className="dsw-settings-segmented">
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
                  className="dsw-settings-segment !h-[22px] !px-2 !text-[11px] cursor-pointer disabled:opacity-50"
                >
                  {t(key === "staged" ? "changes.staged" : "changes.unstaged", { count: (key === "staged" ? staged : unstaged).length })}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1">
          {!showPullRequest && activeDiff && (
            <button type="button" className="pragent-changes-list-toggle rounded p-1 text-tx-secondary hover:bg-hover" aria-label={t("changes.list")} aria-expanded={fileListOpen} onClick={() => setFileListOpen((open) => !open)}>
              <FolderTree aria-hidden="true" className="size-3.5" />
            </button>
          )}
          <button type="button" aria-pressed={showPullRequest} onClick={() => setShowPullRequest((previous) => !previous)}
            className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[11.5px] focus-visible:ring-1 focus-visible:ring-accent cursor-pointer ${showPullRequest ? "bg-accent-subtle text-accent font-medium" : "text-tx-secondary hover:bg-hover hover:text-tx-primary"}`}>
            <GitPullRequest aria-hidden="true" className="size-3.5" />{t("pr.title")}
          </button>
          {!showPullRequest && (
            <Tooltip content={t("changes.refresh")}>
              <button type="button" disabled={busy} onClick={refreshGitDiff} aria-label={t("changes.refresh")}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md hover:bg-hover hover:text-tx-primary disabled:opacity-40 cursor-pointer">
                <RefreshCw className="size-3.5" />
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
          <div data-testid="changes-file-list" className="pragent-changes-list h-full min-h-0 w-[34%] min-w-[140px] max-w-[360px] shrink-0 overflow-y-auto border-r-[0.5px] border-bd-divider p-1.5 space-y-0.5">
            {files.map((f) => (
              <button
                key={f.path}
                type="button"
                onClick={() => { setSelectedFile(f.path); setFileListOpen(false); }}
                className={`relative flex w-full items-center justify-between gap-2 rounded-[var(--ui-radius-pill)] px-2 py-1.5 text-left text-xs transition-colors cursor-pointer ${
                  activeDiff?.path === f.path
                    ? "bg-[color-mix(in_srgb,var(--ui-text-primary)_7.5%,transparent)] text-tx-primary font-medium before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[2px] before:rounded-full before:bg-accent"
                    : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
                }`}
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  <FileTypeIcon filename={f.path} size={14} />
                  <span className="truncate font-mono">{f.path}</span>
                </div>
                <span className="flex items-center gap-1 font-mono text-[10px] shrink-0">
                  <span className="text-success">+{f.addedLines}</span>
                  <span className="text-danger">-{f.removedLines}</span>
                </span>
              </button>
            ))}
          </div>

          {activeDiff && (
            <div data-testid="changes-diff-pane" className="pragent-changes-diff flex-1 min-w-0 min-h-0 overflow-hidden flex flex-col">
              <div className="flex items-center gap-2 px-3 py-1.5 bg-surface/75 border-b-[0.5px] border-bd-divider font-mono text-[11px] text-tx-primary">
                <span className="truncate flex-1">{activeDiff.path} ({activeDiff.status})</span>
                <Tooltip content={t("changes.openFile")}>
                  <button
                    type="button"
                    disabled={activeDiff.status === "D"}
                    onClick={() => void openActiveFile()}
                    aria-label={t("changes.openFile")}
                    className="shrink-0 rounded p-1 text-tx-secondary hover:bg-hover hover:text-accent disabled:opacity-40 focus-visible:ring-1 focus-visible:ring-accent cursor-pointer"
                  >
                    <FolderOpen aria-hidden="true" className="size-3.5" />
                  </button>
                </Tooltip>
                {effectiveGroup === "unstaged" && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void runAction(() => api.workspaceGitStage(cwd, activeDiff.path))}
                    className="shrink-0 rounded-[var(--ui-radius-pill)] border-[0.5px] border-bd-strong px-2 py-0.5 font-sans hover:bg-hover disabled:opacity-50 cursor-pointer"
                  >
                    {t("changes.stageFile")}
                  </button>
                )}
                {effectiveGroup === "staged" && activeDiff.status !== "U" && (
                  <button type="button" disabled={busy}
                    onClick={() => void runAction(() => api.workspaceGitUnstage(cwd, activeDiff.path))}
                    className="shrink-0 rounded-[var(--ui-radius-pill)] border-[0.5px] border-bd-strong px-2 py-0.5 font-sans hover:bg-hover disabled:opacity-50 cursor-pointer">
                    {t("changes.unstageFile")}
                  </button>
                )}
              </div>
              <div className="flex-1 overflow-auto">
                <GitHunkReview key={JSON.stringify([effectiveGroup, activeDiff.path])} cwd={cwd} group={effectiveGroup} file={activeDiff} />
              </div>
            </div>
          )}
        </div>
      )}

      {effectiveGroup === "staged" && staged.length > 0 && (
        <div className="shrink-0 border-t-[0.5px] border-bd-divider bg-surface/50 p-2">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={busy || !snapshot}
              onClick={() => commit()}
              className="flex-1 rounded-[var(--ui-radius-pill)] bg-accent px-3 py-1.5 text-xs font-medium text-white shadow-[0_1px_2px_rgba(0,0,0,0.12)] transition-colors hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
            >
              {t("changes.commit")}
            </button>
            <Tooltip content={t("changes.commitDraftFromDiff")}>
              <button
                type="button"
                disabled={busy || !snapshot}
                onClick={() => commit(buildDraftCommitMessage())}
                aria-label={t("changes.commitDraftFromDiff")}
                className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-elevated px-2.5 py-1.5 text-xs font-medium text-tx-secondary transition-colors hover:border-bd-strong hover:text-tx-primary disabled:opacity-50 cursor-pointer"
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
      <div className="flex flex-wrap items-center gap-2 border-b-[0.5px] border-bd-divider bg-surface/40 px-3 py-1 text-xs">
        <label className="flex min-w-0 flex-1 items-center gap-2 text-tx-secondary">
          <span className="shrink-0 text-[11px]">{t("changes.hunk")}</span>
          <Select value={String(index)} onChange={(value) => { setSelected(Number(value)); setNotice(""); }}
            ariaLabel={t("changes.hunk")}
            optionClassName="font-mono"
            className="min-h-7 min-w-0 flex-1 rounded-md border-[0.5px] border-bd-subtle bg-canvas/80 px-1.5 font-mono text-[11px] focus-visible:ring-1 focus-visible:ring-accent">
            {file.hunks.map((item, position) => <option key={position} value={position}>{position + 1}/{file.hunks.length} · @@ {hunkRange(item)} @@</option>)}
          </Select>
        </label>
        <button type="button" disabled={!canQuote} onClick={quote}
          className="min-h-7 rounded-md border-[0.5px] border-bd-subtle px-2 text-[11px] text-tx-secondary hover:bg-hover hover:text-tx-primary focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-50 cursor-pointer">
          {t("changes.hunkQuote")}
        </button>
        {notice && <p role="status" className="basis-full text-tx-muted">{notice}</p>}
      </div>
      <DiffView key={index} hunks={hunkList} maxHeightClass="max-h-none" hideSingleHunkHeader />
    </>
  );
}
