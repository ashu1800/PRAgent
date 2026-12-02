import { useState } from "react";
import { ChevronRight, FileDiff, RotateCcw } from "lucide-react";
import { DiffView } from "@/components/tools/DiffView";
import { appConfirm } from "@/components/ui/AppDialog";
import { toRelativeDisplayPath } from "@/lib/agentHelpers";
import type { TurnDiffSummary } from "@/lib/chatTurns";
import { useI18n } from "@/lib/i18n";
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
    <section aria-label={t("turn.receipt")} className="my-2 min-w-0 rounded-xl border border-bd-subtle bg-surface/65">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
          className="inline-flex min-h-8 items-center gap-1.5 rounded-md px-1 text-left text-xs font-medium text-tx-secondary hover:bg-hover hover:text-tx-primary focus-visible:ring-1 focus-visible:ring-accent">
          <ChevronRight aria-hidden="true" className={`size-3.5 ${expanded ? "rotate-90" : ""}`} />
          <span>{t("turn.receipt")}</span>
          <span className="font-normal text-tx-muted">{t("turn.receiptCounts", { files: summary.fileCount, commands: summary.commands.length })}</span>
          {summary.fileCount > 0 && <span className="shrink-0 font-mono tabular-nums"><span className="text-success">+{summary.addedLines}</span> <span className="text-danger">−{summary.removedLines}</span></span>}
        </button>
        <div className="flex flex-wrap items-center gap-1">
          {summary.canRewind && sessionId && turnId && rewound === null && (
            <button type="button" disabled={busy || runActive || planMode} onClick={() => void rewind()}
              className="inline-flex min-h-8 items-center gap-1.5 rounded-md px-2 text-xs text-tx-secondary hover:bg-hover hover:text-tx-primary focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-50">
              <RotateCcw aria-hidden="true" className="size-3.5" />{t(busy ? "turn.rewindPending" : "turn.previewRewind")}
            </button>
          )}
          <button type="button" onClick={() => {
            useAppStore.getState().setActiveWorkbenchTab("changes");
            void useWorkspaceStore.getState().refreshGitDiff();
          }} className="inline-flex min-h-8 items-center gap-1.5 rounded-md px-2 text-xs text-tx-secondary hover:bg-hover hover:text-tx-primary focus-visible:ring-1 focus-visible:ring-accent">
            <FileDiff aria-hidden="true" className="size-3.5" />{t("turn.repositoryChanges")}
          </button>
        </div>
      </div>
      {rewound !== null && <p role="status" className="px-3 pb-2 text-xs text-success">{t("turn.rewindDone", { count: rewound })}</p>}
      {error && <p role="alert" className="break-words px-3 pb-2 text-xs text-danger">{error}</p>}
      {expanded && (
        <div className="space-y-2 border-t border-bd-subtle px-3 py-2">
          <p className="text-xs leading-relaxed text-tx-muted">{t("turn.receiptScope")}</p>
          {summary.files.map((file) => (
            <div key={file.path} className="overflow-hidden rounded-md border border-bd-subtle">
              <button type="button" aria-expanded={selectedFile === file.path}
                onClick={() => setSelectedFile(selectedFile === file.path ? null : file.path)}
                className="flex min-h-8 w-full items-center justify-between gap-2 px-2 text-left text-xs hover:bg-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent">
                <span className="flex min-w-0 items-center gap-1.5 font-mono"><ChevronRight aria-hidden="true" className={`size-3.5 shrink-0 ${selectedFile === file.path ? "rotate-90" : ""}`} /><span className="break-all">{toRelativeDisplayPath(file.path, cwd) || file.path}</span></span>
                <span className="shrink-0 font-mono tabular-nums"><span className="text-success">+{file.addedLines}</span> <span className="text-danger">−{file.removedLines}</span></span>
              </button>
              {selectedFile === file.path && file.edits.map((edit, index) => (
                <div key={edit.id} className="border-t border-bd-subtle">
                  <p className="px-2 py-1 font-mono text-[11px] text-tx-muted">{index + 1}. {edit.tool}</p>
                  <DiffView hunks={edit.hunks} />
                </div>
              ))}
            </div>
          ))}
          <div className="space-y-1">
            <p className="text-xs font-medium text-tx-secondary">{t("turn.commands")}</p>
            {summary.commands.length === 0 && <p className="text-xs text-tx-muted">{t("turn.noCommands")}</p>}
            {summary.commands.map((command) => (
              <div key={command.id} className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 rounded-md bg-elevated/65 px-2 py-1 text-xs">
                <code className="min-w-0 break-all">{command.command ?? "bash"}</code>
                <span className={command.failed ? "text-danger" : "text-tx-muted"}>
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
