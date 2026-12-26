import React, { useEffect, useRef, useState } from "react";
import { Download, FileUp, Trash2, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { Checkbox } from "@/components/ui/FormControls";
import { ModalBackdrop } from "@/components/ui/ModalShell";
import { useDelayedPresence } from "@/hooks/useDelayedPresence";
import {
  CHECKPOINT_BYTES,
  buildCheckpointExport,
  formatProgress,
  newTimelineId,
  parseCheckpointPreview,
} from "@/lib/timeline";
import type { TimelineAnnotation, TimelineTree } from "@/types/ipc";

export function exportTimelineTree(
  tree: TimelineTree,
  annotations: readonly TimelineAnnotation[],
  sessionId: string
): void {
  const text = buildCheckpointExport(tree, annotations, sessionId);
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${tree.title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").slice(0, 80)}.timeline.json`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

interface TreeTransferModalProps {
  mode: "import" | "remove" | null;
  sessionId: string;
  tree?: TimelineTree;
  annotations: readonly TimelineAnnotation[];
  running: boolean;
  decimals: 0 | 1 | 2 | 3;
  onClose: () => void;
  onImport: (
    callId: string,
    content: string,
    copy: boolean,
    shouldContinue: boolean
  ) => Promise<{ treeId?: string | null; notified: boolean }>;
  onRemove: (treeId: string) => Promise<{ notified: boolean }>;
  onImported: (treeId: string, warnUnnotified: boolean) => void;
  onRemoved: (warnUnnotified: boolean) => void;
}

export const TreeTransferModal: React.FC<TreeTransferModalProps> = ({
  mode,
  sessionId,
  tree,
  annotations,
  running,
  decimals,
  onClose,
  onImport,
  onRemove,
  onImported,
  onRemoved,
}) => {
  const { t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const requestIdRef = useRef(newTimelineId("tree"));
  const [fileInfo, setFileInfo] = useState<{
    name: string;
    content: string;
    title: string;
    taskCount: number;
    progress: number;
  } | null>(null);
  const [proceed, setProceed] = useState(false);
  const [copy, setCopy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Hooks must run before the `!mounted` early return; the trap only activates while open.
  const open = mode !== null;
  const { mounted, state } = useDelayedPresence(open);
  const lastModeRef = useRef<"import" | "remove" | null>(mode);
  if (mode !== null) lastModeRef.current = mode;
  const activeMode = mode ?? lastModeRef.current;
  const dialogRef = useFocusTrap<HTMLDivElement>(open);
  useEffect(() => {
    if (!mode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      e.stopPropagation();
      if (!busy) onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [mode, busy, onClose]);

  // The component stays mounted between openings; drop stale import state on every close so a
  // reopened dialog does not show the previously picked file with an expired request id.
  const activeEpochRef = useRef(0);
  useEffect(() => {
    activeEpochRef.current += 1;
    if (mode) return;
    setFileInfo(null);
    setProceed(false);
    setCopy(false);
    setBusy(false);
    setError(null);
  }, [mode]);

  if (!mounted || !activeMode) return null;

  const isRemove = activeMode === "remove" && tree !== undefined;

  const handleFile = async (selected: File) => {
    const epoch = activeEpochRef.current;
    setBusy(true);
    setError(null);
    setFileInfo(null);
    try {
      if (selected.size > CHECKPOINT_BYTES) {
        throw new Error(t("tl.checkpointTooLarge"));
      }
      const content = await selected.text();
      if (activeEpochRef.current !== epoch) return;
      const preview = parseCheckpointPreview(content);
      setFileInfo({ name: selected.name, content, ...preview });
      requestIdRef.current = newTimelineId("tree");
    } catch (err) {
      if (activeEpochRef.current !== epoch) return;
      const rawMsg = err instanceof Error ? err.message : "";
      if (rawMsg === "Timeline checkpoint exceeds 2 MiB") {
        setError(t("tl.checkpointTooLarge"));
      } else if (rawMsg === "Invalid Timeline checkpoint format") {
        setError(t("tl.checkpointInvalid"));
      } else {
        setError(rawMsg || t("tl.treeTransferFailed"));
      }
    } finally {
      if (activeEpochRef.current === epoch) {
        setBusy(false);
      }
    }
  };

  const handleConfirm = async () => {
    if (busy || running) return;
    setBusy(true);
    setError(null);
    try {
      if (isRemove && tree) {
        const res = await onRemove(tree.id);
        onRemoved(!res.notified);
        onClose();
      } else if (mode === "import" && fileInfo) {
        const res = await onImport(requestIdRef.current, fileInfo.content, copy, proceed);
        if (res.treeId) onImported(res.treeId, proceed && !res.notified);
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t("tl.treeTransferFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalBackdrop
      state={state}
      inert={!open || undefined}
      aria-hidden={!open || undefined}
      className="z-50 p-4"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal={open ? "true" : undefined}
        tabIndex={-1}
        aria-label={t(isRemove ? "tl.deleteTree" : "tl.importTree")}
        data-state={state}
        onClick={(e) => e.stopPropagation()}
        className="pragent-animate-modal relative z-10 w-full max-w-md rounded-[var(--ui-radius-dialog)] border border-bd-strong bg-elevated p-5 text-xs dsw-shadow-popover space-y-4"
      >
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-tx-primary">
              {t(isRemove ? "tl.deleteTree" : "tl.importTree")}
            </h3>
            <p className="mt-1 text-[11.5px] leading-relaxed text-tx-muted">
              {isRemove && tree
                ? t("tl.deleteTreeHint", { title: tree.title })
                : t("tl.checkpointHint")}
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label={t("chat.dismiss")}
            className="rounded-lg p-1 text-tx-muted transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {activeMode === "import" && (
          <div className="space-y-3">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void handleFile(f);
              }}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-bd-strong bg-surface px-3 py-1.5 text-[12px] font-medium text-tx-primary transition-[background-color,color,transform] hover:bg-hover active:scale-[0.98] cursor-pointer"
            >
              <FileUp className="h-3.5 w-3.5 text-accent" />
              <span>{t("tl.chooseCheckpoint")}</span>
            </button>

            {fileInfo && (
              <div className="rounded-xl border border-bd-subtle bg-surface/60 p-3 space-y-1">
                <div className="break-words font-semibold text-tx-primary">{fileInfo.title}</div>
                <div className="break-all text-[11px] text-tx-muted">{fileInfo.name}</div>
                <div className="font-mono text-[11px] text-tx-secondary">
                  {t("tl.taskCount", { count: fileInfo.taskCount })} ·{" "}
                  {formatProgress(fileInfo.progress, decimals)}%
                </div>
              </div>
            )}

            <label className="flex items-start gap-2 text-[11.5px] text-tx-secondary cursor-pointer">
              <span className="mt-0.5 shrink-0">
                <Checkbox
                  checked={proceed}
                  disabled={busy}
                  onChange={(checked) => {
                    setProceed(checked);
                    requestIdRef.current = newTimelineId("tree");
                  }}
                  ariaLabel={t("tl.continueCheckpoint")}
                />
              </span>
              <span>{t("tl.continueCheckpoint")}</span>
            </label>

            <label className="flex items-start gap-2 text-[11.5px] text-tx-secondary cursor-pointer">
              <span className="mt-0.5 shrink-0">
                <Checkbox
                  checked={copy}
                  disabled={busy}
                  onChange={(checked) => {
                    setCopy(checked);
                    requestIdRef.current = newTimelineId("tree");
                  }}
                  ariaLabel={t("tl.copyCheckpoint")}
                />
              </span>
              <span>{t("tl.copyCheckpoint")}</span>
            </label>
          </div>
        )}

        {running && (
          <p role="status" className="rounded-lg bg-warning-bg px-2.5 py-1.5 text-[11px] text-warning">
            {t("tl.treeIdleRequired")}
          </p>
        )}

        {error && (
          <p role="alert" className="rounded-lg bg-danger-bg px-2.5 py-1.5 text-[11px] text-danger">
            {error}
          </p>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          {isRemove && tree && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                try {
                  exportTimelineTree(tree, annotations, sessionId);
                } catch (err) {
                  setError(err instanceof Error ? err.message : t("tl.treeTransferFailed"));
                }
              }}
              className="mr-auto inline-flex items-center gap-1.5 rounded-xl border border-bd-subtle bg-surface px-3 py-1.5 text-[11.5px] text-tx-primary transition-[background-color,color,transform] hover:bg-hover active:scale-[0.98] cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" />
              <span>{t("tl.exportTree")}</span>
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="rounded-xl px-3 py-1.5 text-[11.5px] text-tx-secondary transition-colors hover:bg-hover cursor-pointer"
          >
            {t("tl.cancel")}
          </button>
          <button
            type="button"
            disabled={busy || running || (activeMode === "import" && !fileInfo)}
            onClick={() => void handleConfirm()}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-[11.5px] font-medium transition-[opacity,transform] active:scale-[0.98] disabled:opacity-45 cursor-pointer ${
              isRemove
                ? "bg-danger text-elevated hover:opacity-90"
                : "bg-brand text-brand-fg hover:opacity-90"
            }`}
          >
            {isRemove && <Trash2 className="h-3.5 w-3.5" />}
            <span>{t(busy ? "tl.saving" : isRemove ? "tl.deleteTree" : "tl.importTree")}</span>
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
};
