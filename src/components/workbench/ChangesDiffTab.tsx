import React, { useState } from "react";
import { RefreshCw, FileDiff } from "lucide-react";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import { Tooltip } from "@/components/ui/Tooltip";
import { DiffView } from "@/components/tools/DiffView";

export const ChangesDiffTab: React.FC = () => {
  const cwd = useWorkspaceStore((s) => s.cwd);
  const gitDiff = useWorkspaceStore((s) => s.gitDiff);
  const refreshGitDiff = useWorkspaceStore((s) => s.refreshGitDiff);
  const sessionModifiedFiles = useSessionStore((s) => s.sessionModifiedFiles);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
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

  const files = gitDiff?.files || [];
  const activeDiff = files.find((f) => f.path === selectedFile) || files[0] || null;

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-bd-subtle px-3 py-1.5 text-[11px] text-tx-muted">
        <span>{t("changes.gitHeader", { count: files.length })}</span>
        <Tooltip content={t("changes.refresh")}>
          <button
            type="button"
            onClick={refreshGitDiff}
            className="p-1 rounded hover:bg-hover hover:text-tx-primary"
            aria-label={t("changes.refresh")}
          >
            <RefreshCw className="w-3 h-3" />
          </button>
        </Tooltip>
      </div>

      {files.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-xs text-tx-muted">
          {t("changes.clean")}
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
              <div className="px-3 py-1 bg-surface border-b border-bd-subtle font-mono text-[11px] text-tx-primary truncate">
                {activeDiff.path} ({activeDiff.status})
              </div>
              <div className="flex-1 overflow-auto">
                <DiffView hunks={activeDiff.hunks} maxHeightClass="max-h-none" />
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
