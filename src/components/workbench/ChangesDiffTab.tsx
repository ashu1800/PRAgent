import { useMemo, useState } from "react";
import { RefreshCw, FileDiff, GitPullRequest } from "lucide-react";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import { Tooltip } from "@/components/ui/Tooltip";
import { DiffView } from "@/components/tools/DiffView";
import { appPrompt } from "@/components/ui/AppDialog";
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
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [group, setGroup] = useState<DiffGroup | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [committed, setCommitted] = useState<string | null>(null);
  const [showPullRequest, setShowPullRequest] = useState(false);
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

  const commit = () => {
    if (!snapshot) return;
    void runAction(async () => {
      const message = await appPrompt({
        title: t("changes.commit"),
        message: t("changes.commitConfirm", { count: staged.length }),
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
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-bd-subtle px-3 py-1.5 text-[11px] text-tx-muted">
        <span>{showPullRequest ? t("pr.remoteReview") : t("changes.gitHeader", { count: gitDiff?.files.length ?? 0 })}</span>
        <div className="flex items-center gap-1">
          <button type="button" aria-pressed={showPullRequest} onClick={() => setShowPullRequest((previous) => !previous)}
            className={`inline-flex min-h-8 items-center gap-1.5 rounded px-2 focus-visible:ring-1 focus-visible:ring-accent ${showPullRequest ? "bg-active text-accent" : "text-tx-secondary hover:bg-hover"}`}>
            <GitPullRequest aria-hidden="true" className="size-3.5" />{t("pr.title")}
          </button>
          {!showPullRequest && (
            <Tooltip content={t("changes.refresh")}>
              <button type="button" disabled={busy} onClick={refreshGitDiff} aria-label={t("changes.refresh")}
                className="rounded p-1 hover:bg-hover hover:text-tx-primary disabled:opacity-40">
                <RefreshCw className="size-3" />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      {showPullRequest ? <PullRequestPanel key={cwd} cwd={cwd} /> : <>

      <div className="flex shrink-0 items-center gap-1 border-b border-bd-subtle px-2 py-1 text-[11px]" role="tablist">
        {(["staged", "unstaged"] as const).map((key, idx) => (
          <button
            key={key}
            id={`changes-tab-${key}`}
            type="button"
            role="tab"
            aria-selected={effectiveGroup === key}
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
            className={`rounded px-2 py-0.5 ${
              effectiveGroup === key ? "bg-active text-accent font-medium" : "text-tx-secondary hover:bg-hover"
            }`}
          >
            {t(key === "staged" ? "changes.staged" : "changes.unstaged", { count: (key === "staged" ? staged : unstaged).length })}
          </button>
        ))}
      </div>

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
        <div className="flex flex-1 min-h-0 flex-col">
          <div className="max-h-44 overflow-y-auto border-b border-bd-subtle p-1.5 space-y-0.5">
            {files.map((f) => (
              <button
                key={f.path}
                type="button"
                onClick={() => setSelectedFile(f.path)}
                className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left text-xs ${
                  activeDiff?.path === f.path
                    ? "bg-active text-accent font-medium"
                    : "text-tx-secondary hover:bg-hover"
                }`}
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  <FileDiff className="w-3.5 h-3.5 shrink-0" />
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
            <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
              <div className="flex items-center gap-2 px-3 py-1 bg-surface border-b border-bd-subtle font-mono text-[11px] text-tx-primary">
                <span className="truncate flex-1">{activeDiff.path} ({activeDiff.status})</span>
                {effectiveGroup === "unstaged" && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void runAction(() => api.workspaceGitStage(cwd, activeDiff.path))}
                    className="shrink-0 rounded border border-bd-strong px-2 py-0.5 font-sans hover:bg-hover disabled:opacity-50"
                  >
                    {t("changes.stageFile")}
                  </button>
                )}
                {effectiveGroup === "staged" && activeDiff.status !== "U" && (
                  <button type="button" disabled={busy}
                    onClick={() => void runAction(() => api.workspaceGitUnstage(cwd, activeDiff.path))}
                    className="shrink-0 rounded border border-bd-strong px-2 py-0.5 font-sans hover:bg-hover disabled:opacity-50">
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
        <div className="shrink-0 border-t border-bd-subtle p-2">
          <button
            type="button"
            disabled={busy || !snapshot}
            onClick={commit}
            className="w-full rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
          >
            {t("changes.commit")}
          </button>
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
    const draft = session.composerDraft;
    session.setComposerDraft(draft ? `${draft}\n\n${reference}` : reference);
    setNotice(t("changes.hunkQuoted"));
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 border-b border-bd-subtle px-3 py-1.5 text-xs">
        <label className="flex min-w-0 flex-1 items-center gap-2 text-tx-secondary">
          <span className="shrink-0">{t("changes.hunk")}</span>
          <select value={index} onChange={(event) => { setSelected(Number(event.currentTarget.value)); setNotice(""); }}
            aria-label={t("changes.hunk")}
            className="min-h-8 min-w-0 flex-1 rounded border border-bd-subtle bg-surface px-1 font-mono focus-visible:ring-1 focus-visible:ring-accent">
            {file.hunks.map((item, position) => <option key={position} value={position}>{position + 1}/{file.hunks.length} · @@ {hunkRange(item)} @@</option>)}
          </select>
        </label>
        <button type="button" disabled={!canQuote} onClick={quote}
          className="min-h-8 rounded border border-bd-subtle px-2 text-tx-secondary hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-50">
          {t("changes.hunkQuote")}
        </button>
        {notice && <p role="status" className="basis-full text-tx-muted">{notice}</p>}
      </div>
      <DiffView key={index} hunks={hunkList} maxHeightClass="max-h-none" />
    </>
  );
}
