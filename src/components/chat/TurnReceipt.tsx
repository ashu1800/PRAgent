import { useState } from "react";
import { ChevronRight, ExternalLink, FileDiff, RotateCcw } from "lucide-react";
import { DiffView } from "@/components/tools/DiffView";
import { appConfirm } from "@/components/ui/AppDialog";
import { FileTypeIcon } from "@/components/ui/FileTypeIcon";
import { toRelativeDisplayPath } from "@/lib/agentHelpers";
import type { TurnDiffSummary } from "@/lib/chatTurns";
import { useI18n } from "@/lib/i18n";
import { markUserLayoutIntent } from "@/lib/layoutIntent";
import { api } from "@/lib/tauri";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";

export function TurnReceipt({ summary, turnId }: { summary: TurnDiffSummary; turnId?: string }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [rewound, setRewound] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cwd = useWorkspaceStore((state) => state.cwd);
  const sessionId = useSessionStore((state) => state.current?.sessionId);
  const runActive = useSessionStore((state) => state.isRunning);
  const planMode = useSessionStore((state) => state.current?.planMode ?? false);

  if (summary.fileCount <= 0) return null;

  const rewind = async () => {
    if (!sessionId || !turnId || busy || rewound !== null) return;
    setBusy(true);
    setError(null);
    try {
      const preview = await api.sessionPreviewFileRewind(sessionId, turnId);
      const lines = preview.files.map((file) => t(file.action === "restore" ? "turn.restorePath" : "turn.deletePath", { path: file.path }));
      const confirmed = await appConfirm({
        title: t("turn.rewindTitle"),
        message: [...lines, "", t("turn.rewindWarning")].join("\n"),
        confirmLabel: t("turn.applyRewind"),
        destructive: true,
      });
      if (!confirmed || useSessionStore.getState().current?.sessionId !== sessionId) return;
      setRewound(await api.sessionApplyFileRewind(sessionId, turnId, preview.token));
      const workspace = useWorkspaceStore.getState();
      if (workspace.cwd !== cwd) return;
      void workspace.refreshGitDiff();
      void workspace.refreshTree();
      if (workspace.selectedFile) {
        const { relPath } = workspace.selectedFile;
        const normalized = relPath.replaceAll("\\", "/");
        if (preview.files.some((file) => file.action === "delete" && file.path.replaceAll("\\", "/") === normalized)) {
          useWorkspaceStore.setState({ selectedFile: null, selectedFileRange: undefined });
        } else {
          void workspace.openFilePreview(relPath, workspace.selectedFileRange);
        }
      }
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label={t("turn.receipt")} className="pragent-turn-receipt @container my-3 min-w-0 rounded-[var(--ui-radius-card)] border border-bd-subtle bg-surface">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 p-2">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => {
            markUserLayoutIntent();
            setExpanded(!expanded);
          }}
          className="grid min-h-[32px] max-w-full grid-cols-[14px_auto_auto_auto] items-center gap-x-2 rounded-md px-1 py-1 text-left text-[13px] font-medium text-tx-primary transition-colors hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent cursor-pointer @max-[380px]:grid-cols-[14px_auto_auto]"
        >
          <ChevronRight aria-hidden="true" className="pragent-process-chevron" />
          <span>{t("turn.receipt")}</span>
          <span className="text-[12px] font-normal tabular-nums text-tx-secondary @max-[380px]:col-start-2 @max-[380px]:col-span-2 @max-[380px]:row-start-2">
            {t("turn.receiptCounts", { files: summary.fileCount, commands: summary.commands.length })}
          </span>
          <span className="pragent-diff-stat @max-[380px]:col-start-3 @max-[380px]:row-start-1">
            <span className="text-[var(--diff-add-ink)]">+{summary.addedLines}</span>
            <span className="text-[var(--diff-del-ink)]">−{summary.removedLines}</span>
          </span>
        </button>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
          {summary.canRewind && sessionId && turnId && rewound === null && (
            <button type="button" disabled={busy || runActive || planMode} onClick={() => void rewind()}
              className="inline-flex min-h-[32px] items-center gap-1.5 rounded-md px-2 text-[12px] text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary focus-visible:ring-1 focus-visible:ring-accent cursor-pointer disabled:cursor-default disabled:opacity-50">
              <RotateCcw aria-hidden="true" className="size-3.5" />{t(busy ? "turn.rewindPending" : "turn.previewRewind")}
            </button>
          )}
          <button type="button" onClick={() => {
            useAppStore.getState().setActiveMainView("changes");
            void useWorkspaceStore.getState().refreshGitDiff();
          }} className="inline-flex min-h-[32px] items-center gap-1.5 rounded-md px-2 text-[12px] text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary focus-visible:ring-1 focus-visible:ring-accent cursor-pointer">
            <FileDiff aria-hidden="true" className="size-3.5" />{t("turn.repositoryChanges")}
          </button>
        </div>
      </div>
      {rewound !== null && <p role="status" className="px-3 pb-2 text-sm text-success">{t("turn.rewindDone", { count: rewound })}</p>}
      {error && <p role="alert" className="break-words px-3 pb-2 text-sm text-danger">{error}</p>}
      {expanded && (
        <div className="space-y-3 border-t border-bd-subtle px-3 py-3 @max-[380px]:px-2">
          <p className="text-[12px] leading-relaxed text-tx-secondary">{t("turn.receiptScope")}</p>
          {summary.files.map((file) => {
            const relPath = toRelativeDisplayPath(file.path, cwd) || file.path;
            return (
            <div key={file.path} className="overflow-hidden rounded-lg border border-bd-subtle bg-elevated">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-expanded={selectedFile === file.path}
                  onClick={() => {
                    markUserLayoutIntent();
                    setSelectedFile(selectedFile === file.path ? null : file.path);
                  }}
                  className="flex min-h-[36px] min-w-0 flex-1 items-center justify-between gap-2 px-2 py-1 text-left text-[13px] text-tx-primary hover:bg-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent cursor-pointer"
                >
                  <span className="flex min-w-0 items-center gap-1.5 font-mono">
                    <ChevronRight aria-hidden="true" className="pragent-process-chevron" />
                    <FileTypeIcon filename={file.path} size={15} />
                    <span className="[overflow-wrap:anywhere]">{relPath}</span>
                  </span>
                  <span className="pragent-diff-stat font-medium">
                    <span className="text-[var(--diff-add-ink)]">+{file.addedLines}</span>
                    <span className="text-[var(--diff-del-ink)]">−{file.removedLines}</span>
                  </span>
                </button>
                <button
                  type="button"
                  title={t("turn.openFile")}
                  aria-label={`${t("turn.openFile")}: ${relPath}`}
                  onClick={() => {
                    void useWorkspaceStore.getState().openFilePreview(relPath).then((result) => {
                      if (result === "file") useAppStore.getState().setActiveMainView("files");
                    });
                  }}
                  className="mr-1 grid size-[28px] shrink-0 place-items-center rounded-md text-tx-tertiary hover:bg-hover hover:text-accent-ink cursor-pointer"
                >
                  <ExternalLink className="size-[14px]" />
                </button>
              </div>
              {selectedFile === file.path && file.edits.map((edit, index) => (
                <div key={edit.id} className="border-t border-bd-subtle">
                  <p className="bg-code px-3 py-1 font-mono text-[12px] text-tx-secondary">{index + 1}. {edit.tool}</p>
                  <DiffView hunks={edit.hunks} />
                </div>
              ))}
            </div>
            );
          })}
          <div className="space-y-1.5">
            <p className="text-[13px] font-medium text-tx-primary">{t("turn.commands")}</p>
            {summary.commands.length === 0 && <p className="text-[12px] text-tx-secondary">{t("turn.noCommands")}</p>}
            {summary.commands.map((command) => (
              <div key={command.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-lg border border-bd-subtle bg-code px-3 py-2">
                <code className="pragent-tool-io min-w-0 whitespace-pre-wrap text-tx-primary [overflow-wrap:anywhere]">{command.command ?? "bash"}</code>
                <span className={`ml-auto text-[12px] tabular-nums ${command.failed ? "font-medium text-[var(--diff-del-ink)]" : command.exitCode === 0 ? "text-[var(--diff-add-ink)]" : "text-tx-secondary"}`}>
                  {command.exitCode != null ? t("turn.exitCode", { code: command.exitCode }) : command.failed ? t("turn.commandFailed") : t("turn.noExitCode", { state: command.status ?? "—" })}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
