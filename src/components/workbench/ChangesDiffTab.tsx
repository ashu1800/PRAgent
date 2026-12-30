import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, GitPullRequest, Sparkles, FolderOpen, FolderTree } from "lucide-react";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import { appendComposerReference } from "@/lib/composerDraft";
import { useAppStore } from "@/stores/useAppStore";
import { Tooltip } from "@/components/ui/Tooltip";
import { Select } from "@/components/ui/Select";
import { FileTypeIcon } from "@/components/ui/FileTypeIcon";
import { DiffView, type DiffReadingPosition } from "@/components/tools/DiffView";
import { appPrompt } from "@/components/ui/AppDialog";
import { appToast } from "@/lib/toast";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import { api } from "@/lib/tauri";
import type { DiffHunk, GitFileDiff } from "@/types/ipc";
import { PullRequestPanel } from "./PullRequestPanel";
import { WorkbenchPath } from "./WorkbenchPath";
import { FileTerminalButton } from "./FileTerminalButton";
import { WorkbenchState } from "./WorkbenchState";

const DIFF_GROUPS = ["staged", "unstaged"] as const;
type DiffGroup = (typeof DIFF_GROUPS)[number];
type ReviewBookmark = { hunk: DiffHunk; position: DiffReadingPosition };

function focusFileRow(row: HTMLButtonElement | undefined | null) {
  row?.focus({ preventScroll: true });
  row?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function unavailableDiffLabel(file: GitFileDiff, t: ReturnType<typeof useI18n>["t"]): string | null {
  switch (file.unavailableReason) {
    case "binaryOrTooLarge": return t("changes.diffUnavailableBinary");
    case "conflict": return t("changes.diffUnavailableConflict");
    case "metadataOnly": return t("changes.diffUnavailableMetadata");
    case "unavailable": return t("changes.diffUnavailable");
    default: return null;
  }
}

export function ChangesDiffTab({ visible }: { visible: boolean }) {
  const cwd = useWorkspaceStore((s) => s.cwd);
  return <WorkspaceChanges key={cwd} cwd={cwd} visible={visible} />;
}

function WorkspaceChanges({ cwd, visible }: { cwd: string; visible: boolean }) {
  const gitDiff = useWorkspaceStore((s) => s.gitDiff);
  const loadingGitDiff = useWorkspaceStore((s) => s.loadingGitDiff);
  const gitDiffError = useWorkspaceStore((s) => s.gitDiffError);
  const refreshGitDiff = useWorkspaceStore((s) => s.refreshGitDiff);
  const sessionModifiedFiles = useSessionStore((s) => s.sessionModifiedFiles);
  const openFilePreview = useWorkspaceStore((s) => s.openFilePreview);
  const setActiveMainView = useAppStore((s) => s.setActiveMainView);
  const requestedChangeFile = useWorkspaceStore((s) => s.selectedChangeFile);
  const setSelectedChangeFile = useWorkspaceStore((s) => s.setSelectedChangeFile);
  const [selectedFiles, setSelectedFiles] = useState<Partial<Record<DiffGroup, string>>>({});
  const [group, setGroup] = useState<DiffGroup | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [committed, setCommitted] = useState<string | null>(null);
  const [showPullRequest, setShowPullRequest] = useState(false);
  const [fileListOpen, setFileListOpen] = useState(false);
  const [focusedFile, setFocusedFile] = useState<string | null>(null);
  const listId = useId();
  const fileList = useRef<HTMLDivElement>(null);
  const listToggle = useRef<HTMLButtonElement>(null);
  const diffPane = useRef<HTMLDivElement>(null);
  const focusDiffOnClose = useRef(false);
  const commitPromptOpen = useRef(false);
  const { t } = useI18n();

  useEffect(() => {
    if (visible && cwd) void refreshGitDiff();
  }, [visible, cwd, refreshGitDiff]);

  const staged = gitDiff?.staged ?? [];
  const unstaged = gitDiff?.unstaged ?? [];
  const effectiveGroup = group ?? (unstaged.length > 0 ? "unstaged" : "staged");
  const files = effectiveGroup === "staged" ? staged : unstaged;
  const hasChanges = staged.length + unstaged.length > 0;
  const activeDiff = files.find((f) => f.path === selectedFiles[effectiveGroup]) ?? files[0] ?? null;
  const activePath = activeDiff?.path;
  const tabbablePath = files.some((f) => f.path === focusedFile) ? focusedFile : activePath;
  const bookmarks = useMemo(() => ({
    staged: new Map<string, ReviewBookmark>(),
    unstaged: new Map<string, ReviewBookmark>(),
  }), [gitDiff?.branch, gitDiff?.headSha]);

  useEffect(() => {
    if (!gitDiff) return;
    for (const key of DIFF_GROUPS) {
      const paths = new Set(gitDiff[key].map((file) => file.path));
      for (const path of bookmarks[key].keys()) {
        if (!paths.has(path)) bookmarks[key].delete(path);
      }
    }
  }, [gitDiff, bookmarks]);

  useLayoutEffect(() => {
    if (!fileListOpen && focusDiffOnClose.current) {
      focusDiffOnClose.current = false;
      const pane = diffPane.current;
      (pane?.querySelector<HTMLElement>(".pragent-diff-shell") ?? pane)?.focus({ preventScroll: true });
    }
    const row = fileList.current?.querySelector<HTMLButtonElement>('[aria-current="true"]');
    if (fileListOpen && listToggle.current?.getClientRects().length) focusFileRow(row);
    else row?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [fileListOpen, activePath, effectiveGroup]);

  useEffect(() => {
    if (!activePath) {
      setFileListOpen(false);
      return;
    }
    setSelectedFiles((prev) => prev[effectiveGroup] === activePath ? prev : { ...prev, [effectiveGroup]: activePath });
  }, [activePath, effectiveGroup]);

  useEffect(() => {
    if (!requestedChangeFile || !gitDiff) return;
    const norm = (p: string) => normalizeWorkspacePathKey(p).replace(/\\/g, "/");
    const target = norm(requestedChangeFile);
    const pick = (list: GitFileDiff[]) => {
      const exact = list.find((f) => norm(f.path) === target);
      if (exact) return exact;
      const suffixMatches = list.filter((f) => norm(f.path).endsWith(`/${target}`));
      return suffixMatches.length === 1 ? suffixMatches[0] : undefined;
    };
    const inUnstaged = pick(gitDiff.unstaged);
    const inStaged = inUnstaged ? undefined : pick(gitDiff.staged);
    const path = inUnstaged?.path ?? inStaged?.path;
    if (path) {
      const next = inUnstaged ? "unstaged" : "staged";
      setGroup(next);
      setSelectedFiles((prev) => ({ ...prev, [next]: path }));
      setFileListOpen(false);
    }
    setSelectedChangeFile(null);
  }, [requestedChangeFile, gitDiff, setSelectedChangeFile]);

  if (!cwd) {
    return <WorkbenchState className="h-full p-4">{t("changes.openWs")}</WorkbenchState>;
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

  const snapshot = gitDiff?.commitSnapshot;
  const commitIssue = gitDiff?.commitIssue ?? "unavailable";

  const switchGroup = (next: DiffGroup) => {
    setGroup(next);
    setFileListOpen(false);
  };
  const closeFileList = () => {
    setFileListOpen(false);
    listToggle.current?.focus({ preventScroll: true });
  };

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
    if (!snapshot || commitPromptOpen.current || busy) return;
    commitPromptOpen.current = true;
    void (async () => {
      try {
        const message = await appPrompt({
          title: t("changes.commit"),
          message: t("changes.commitConfirm", { count: staged.length }),
          defaultValue,
          required: true,
          placeholder: t("changes.commitMessage"),
          confirmLabel: t("changes.commit"),
        });
        if (!message?.trim() || useWorkspaceStore.getState().cwd !== cwd) return;
        const trimmed = message.trim();
        await runAction(async () => {
          const result = await api.workspaceGitCommit(cwd, trimmed, snapshot);
          if (result.status === "committed") {
            setCommitted(result.id);
          } else {
            setError(t(`changes.reviewIssue.${result.issue}`));
          }
        });
      } finally {
        commitPromptOpen.current = false;
      }
    })();
  };

  return (
    <div
      className="pragent-changes relative flex h-full flex-col"
      data-has-selection={Boolean(activeDiff)}
      data-file-list-open={fileListOpen}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || !fileListOpen || !listToggle.current?.getClientRects().length) return;
        event.preventDefault();
        event.stopPropagation();
        closeFileList();
      }}
    >
      <div className="pragent-wb-bar pragent-changes-bar flex-wrap justify-between">
        <div className="flex min-w-0 items-center gap-4">
          <span className="shrink-0 text-[13px] font-semibold tabular-nums">
            {showPullRequest ? t("pr.remoteReview") : t("changes.gitHeader", { count: gitDiff?.files.length ?? 0 })}
          </span>
          {!showPullRequest && (
            <div role="tablist" aria-label={t("wb.tab.changes")} className="dsw-settings-segmented">
              {DIFF_GROUPS.map((key, idx) => (
                <button
                  key={key}
                  id={`changes-tab-${key}`}
                  type="button"
                  role="tab"
                  aria-selected={effectiveGroup === key}
                  data-active={effectiveGroup === key || undefined}
                  tabIndex={effectiveGroup === key ? 0 : -1}
                  disabled={busy}
                  onClick={() => switchGroup(key)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    const nextKey = e.key === "Home" ? DIFF_GROUPS[0]
                      : e.key === "End" ? DIFF_GROUPS[1]
                      : e.key === "ArrowRight" || e.key === "ArrowLeft" ? DIFF_GROUPS[1 - idx]
                      : undefined;
                    if (!nextKey) return;
                    e.preventDefault();
                    switchGroup(nextKey);
                    document.getElementById(`changes-tab-${nextKey}`)?.focus({ preventScroll: true });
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
            <button
              ref={listToggle}
              type="button"
              className="pragent-changes-list-toggle pragent-wb-icon"
              aria-label={t("changes.list")}
              aria-controls={listId}
              aria-expanded={fileListOpen}
              onClick={() => fileListOpen ? closeFileList() : setFileListOpen(true)}
            >
              <FolderTree aria-hidden="true" className="size-3.5" />
            </button>
          )}
          <button type="button" aria-pressed={showPullRequest} onClick={() => { setFileListOpen(false); setShowPullRequest((previous) => !previous); }}
            className={`inline-flex h-[28px] items-center gap-[6px] rounded-md px-2 text-[12px] focus-visible:ring-1 focus-visible:ring-accent cursor-pointer ${showPullRequest ? "bg-accent-subtle text-accent-ink font-medium" : "text-tx-secondary hover:bg-hover hover:text-tx-primary"}`}>
            <GitPullRequest aria-hidden="true" className="size-3.5" />{t("pr.title")}
          </button>
          {!showPullRequest && (
            <Tooltip content={t("changes.refresh")}>
              <button type="button" disabled={busy || loadingGitDiff} onClick={refreshGitDiff} aria-label={t("changes.refresh")} aria-busy={loadingGitDiff}
                className="pragent-wb-icon disabled:opacity-50">
                <RefreshCw className={loadingGitDiff ? "motion-safe:animate-spin" : ""} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      {showPullRequest ? <PullRequestPanel key={cwd} cwd={cwd} /> : <>

      {error && <p role="alert" className="pragent-wb-notice">{t("changes.actionFailed")}: {error}</p>}
      {committed && <p role="status" className="pragent-wb-notice">{t("changes.commitSucceeded", { id: committed })}</p>}
      {gitDiff !== null && gitDiffError && (
        <div role="alert" data-tone="error" className="pragent-wb-notice flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 break-words">{gitDiffError}</span>
          <button type="button" disabled={loadingGitDiff} onClick={() => void refreshGitDiff()} className="pragent-wb-action shrink-0">
            {t("app.retry")}
          </button>
        </div>
      )}

      {gitDiff === null ? (
        gitDiffError ? (
          <WorkbenchState
            tone="error"
            className="min-h-0 flex-1 gap-3 p-4"
            action={{ label: t("app.retry"), onClick: () => void refreshGitDiff() }}
          >
            {gitDiffError}
          </WorkbenchState>
        ) : loadingGitDiff ? (
          <div role="status" aria-label={t("files.loading")} className="flex min-h-0 flex-1 flex-col gap-3 p-4">
            <div className="pragent-skeleton h-5 w-48" />
            <div className="pragent-skeleton h-4 w-full max-w-[360px]" />
            <div className="pragent-skeleton h-4 w-full max-w-[280px]" />
            <div className="pragent-skeleton mt-2 h-40 w-full" />
          </div>
        ) : (
          <WorkbenchState tone="neutral" className="flex-1">
            {t("changes.clean")}
          </WorkbenchState>
        )
      ) : !hasChanges ? (
        <WorkbenchState className="flex-1">{t("changes.clean")}</WorkbenchState>
      ) : files.length === 0 ? (
        <WorkbenchState className="flex-1">{t("changes.noChangesInView")}</WorkbenchState>
      ) : (
        <div className="pragent-changes-panes relative flex flex-1 min-h-0 flex-row">
          <div
            ref={fileList}
            id={listId}
            role="group"
            aria-label={t("changes.list")}
            data-testid="changes-file-list"
            className="pragent-changes-list h-full min-h-0 shrink-0 overflow-y-auto overscroll-contain p-[8px] space-y-[2px]"
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setFocusedFile(null);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
              const rows = Array.from(event.currentTarget.querySelectorAll("button"));
              const index = rows.indexOf(event.target as HTMLButtonElement);
              if (index < 0) return;
              const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
                : Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
              event.preventDefault();
              focusFileRow(rows[next]);
            }}
          >
            {files.map((f) => (
              <button
                key={f.path}
                type="button"
                aria-label={`${f.path} +${f.addedLines} -${f.removedLines}`}
                aria-current={activePath === f.path ? "true" : undefined}
                tabIndex={f.path === tabbablePath ? 0 : -1}
                onFocus={() => setFocusedFile(f.path)}
                onClick={() => {
                  focusDiffOnClose.current = fileListOpen && Boolean(listToggle.current?.getClientRects().length);
                  setSelectedFiles((prev) => ({ ...prev, [effectiveGroup]: f.path }));
                  setFileListOpen(false);
                }}
                className="pragent-wb-row flex items-center gap-[8px] px-[10px] py-[7px]"
              >
                <FileTypeIcon filename={f.path} size={16} />
                <WorkbenchPath path={f.path} stacked />
                <span className="pragent-diff-stat">
                  {unavailableDiffLabel(f, t) ? (
                    <span className="text-tx-muted" title={unavailableDiffLabel(f, t) ?? undefined}>
                      {unavailableDiffLabel(f, t)}
                    </span>
                  ) : (
                    <>
                      <span className="text-[var(--diff-add-ink)]">+{f.addedLines}</span>
                      <span className="text-[var(--diff-del-ink)]">-{f.removedLines}</span>
                    </>
                  )}
                </span>
              </button>
            ))}
          </div>

          {activeDiff && (
            <div ref={diffPane} role="group" aria-label={activeDiff.path} tabIndex={-1}
              data-testid="changes-diff-pane" className="pragent-changes-diff flex-1 min-w-0 min-h-0 overflow-hidden flex flex-col bg-code">
              <div className="pragent-wb-bar">
                <WorkbenchPath path={activeDiff.path} status={activeDiff.status} />
                {activeDiff.status !== "D" && <FileTerminalButton path={activeDiff.path} />}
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
                <GitHunkReview key={`${effectiveGroup}:${activeDiff.path}`} cwd={cwd} group={effectiveGroup}
                  file={activeDiff} bookmarks={bookmarks[effectiveGroup]} busy={busy} runAction={runAction} />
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

function sameHunk(a: DiffHunk, b: DiffHunk) {
  return a === b || (hunkRange(a) === hunkRange(b) && a.lines.length === b.lines.length && a.lines.every((line, i) => {
    const next = b.lines[i];
    return line.kind === next.kind && line.oldLine === next.oldLine && line.newLine === next.newLine && line.content === next.content;
  }));
}

function GitHunkReview({ cwd, group, file, bookmarks, busy, runAction }: {
  cwd: string; group: DiffGroup; file: GitFileDiff; bookmarks: Map<string, ReviewBookmark>;
  busy: boolean; runAction: (action: () => Promise<void>) => Promise<void>;
}) {
  const { t } = useI18n();
  const [selectedRange, setSelectedRange] = useState(() => {
    const previous = bookmarks.get(file.path);
    return previous && hunkRange(previous.hunk);
  });
  const [notice, setNotice] = useState("");
  const sessionId = useSessionStore((state) => state.current?.sessionId);
  const sessionCwd = useSessionStore((state) => state.current?.cwd);
  const canQuote = Boolean(sessionId && normalizeWorkspacePathKey(sessionCwd ?? "") === normalizeWorkspacePathKey(cwd));
  const index = Math.max(0, file.hunks.findIndex((item) => hunkRange(item) === selectedRange));
  const hunk = file.hunks[index];
  const bookmark = useMemo(() => {
    if (!hunk) return null;
    const previous = bookmarks.get(file.path);
    // 相同行号不代表内容一致。刷新只恢复没有变化的差异块。
    return previous && sameHunk(previous.hunk, hunk) ? previous : { hunk, position: { top: 0, left: 0 } };
  }, [bookmarks, file.path, hunk]);
  useLayoutEffect(() => {
    if (bookmark) bookmarks.set(file.path, bookmark);
    else bookmarks.delete(file.path);
    setSelectedRange(bookmark ? hunkRange(bookmark.hunk) : undefined);
  }, [bookmarks, file.path, bookmark]);
  const hunkList = useMemo(() => (hunk ? [hunk] : []), [hunk]);
  if (!hunk) return <WorkbenchState className="flex-1 p-3">{unavailableDiffLabel(file, t) ?? t("changes.diffUnavailable")}</WorkbenchState>;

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
      <div className="pragent-changes-hunk flex shrink-0 flex-wrap items-center justify-between gap-[8px] border-b px-[10px] py-[6px] text-[12px]">
        <label className="flex min-w-0 max-w-[440px] flex-[1_1_224px] items-center gap-[8px]">
          <span className="shrink-0">{t("changes.hunk")}</span>
          <Select value={String(index)} onChange={(value) => { setSelectedRange(hunkRange(file.hunks[Number(value)])); setNotice(""); }}
            ariaLabel={t("changes.hunk")}
            optionClassName="font-mono"
            className="min-h-[28px] min-w-0 flex-1 rounded-md border border-bd-subtle bg-canvas px-2 font-mono text-[12px] text-tx-primary hover:border-bd-strong focus-visible:ring-1 focus-visible:ring-accent">
            {file.hunks.map((item, position) => <option key={position} value={position}>{position + 1}/{file.hunks.length} · @@ {hunkRange(item)} @@</option>)}
          </Select>
        </label>
        <div className="ml-auto flex items-center gap-1">
          {group === "unstaged" && file.status === "M" && (
            <button type="button" disabled={busy}
              onClick={() => void runAction(() => api.workspaceGitStageHunk(cwd, file.path, hunk))}
              className="pragent-wb-action">
              {t("changes.stageHunk")}
            </button>
          )}
          {group === "staged" && file.status === "M" && (
            <button type="button" disabled={busy}
              onClick={() => void runAction(() => api.workspaceGitUnstageHunk(cwd, file.path, hunk))}
              className="pragent-wb-action">
              {t("changes.unstageHunk")}
            </button>
          )}
          <button type="button" disabled={!canQuote} onClick={quote}
            className="pragent-wb-action">
            {t("changes.hunkQuote")}
          </button>
        </div>
        {notice && <p role="status" className="basis-full text-tx-muted">{notice}</p>}
      </div>
      <DiffView hunks={hunkList} maxHeightClass="min-h-[76px] flex-1" hideSingleHunkHeader readingPosition={bookmark?.position} />
    </>
  );
}
