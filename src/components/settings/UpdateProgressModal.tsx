import React, { useEffect, useRef } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  X,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { useUpdateStore } from "@/stores/useUpdateStore";
import { ReleaseNotes } from "@/components/ui/ReleaseNotes";
import { ModalBackdrop } from "@/components/ui/ModalShell";
import { useDelayedPresence } from "@/hooks/useDelayedPresence";

function formatMb(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const UpdateProgressModal: React.FC<{ onClosed?: () => void }> = ({ onClosed }) => {
  const { t } = useI18n();
  const modalOpen = useUpdateStore((s) => s.modalOpen);
  const { mounted, state } = useDelayedPresence(modalOpen);
  const status = useUpdateStore((s) => s.status);
  const currentVersion = useUpdateStore((s) => s.currentVersion);
  const availableUpdate = useUpdateStore((s) => s.availableUpdate);
  const downloadedVersion = useUpdateStore((s) => s.downloadedVersion);
  const downloadedBytes = useUpdateStore((s) => s.downloadedBytes);
  const totalBytes = useUpdateStore((s) => s.totalBytes);
  const progressPct = useUpdateStore((s) => s.progressPct);
  const error = useUpdateStore((s) => s.error);
  const releaseUrl = useUpdateStore((s) => s.releaseUrl);
  const closeUpdateModal = useUpdateStore((s) => s.closeUpdateModal);
  const downloadUpdate = useUpdateStore((s) => s.downloadUpdate);
  const confirmUpdate = useUpdateStore((s) => s.confirmUpdate);

  const dialogRef = useFocusTrap<HTMLDivElement>(modalOpen);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const overlayPressRef = useRef(false);

  const isDownloading = status === "downloading";
  const isReady = status === "ready";
  const isInstalling = status === "installing";
  const isError = status === "error";
  const canClose = !isInstalling;

  useEffect(() => {
    if (!modalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (canClose) {
          closeUpdateModal();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [modalOpen, canClose, closeUpdateModal]);

  useEffect(() => {
    if (modalOpen && isReady) {
      requestAnimationFrame(() => {
        confirmBtnRef.current?.focus();
      });
    }
  }, [modalOpen, isReady]);

  useEffect(() => {
    if (!modalOpen && !mounted) onClosed?.();
  }, [modalOpen, mounted, onClosed]);

  if (!mounted) return null;

  const targetVersion =
    (isReady || isInstalling ? downloadedVersion ?? availableUpdate?.version : availableUpdate?.version) ?? "";

  const handleOpenRelease = () => {
    const url = availableUpdate?.releaseUrl || releaseUrl;
    void openUrl(url).catch(() => window.open(url, "_blank", "noopener"));
  };

  return (
    <ModalBackdrop
      state={state}
      inert={!modalOpen || undefined}
      aria-hidden={!modalOpen || undefined}
      className="z-[95] p-4"
      onMouseDown={(e) => {
        overlayPressRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const startedOnBackdrop = overlayPressRef.current;
        overlayPressRef.current = false;
        if (canClose && e.target === e.currentTarget && startedOnBackdrop) {
          closeUpdateModal();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal={modalOpen ? "true" : undefined}
        aria-label={t("updater.modal.title")}
        data-state={state}
        onClick={(e) => e.stopPropagation()}
        className="pragent-animate-modal relative z-10 w-full max-w-[440px] rounded-[var(--ui-radius-dialog)] border border-bd-subtle bg-elevated dsw-shadow-popover overflow-hidden"
      >
        <div className="flex items-center justify-between gap-3 border-b border-bd-subtle px-5 py-3.5">
          <div className="flex items-center gap-2.5 min-w-0">
            {isReady || isInstalling ? (
              <CheckCircle2 className="h-4.5 w-4.5 shrink-0 text-success" />
            ) : isError ? (
              <AlertTriangle className="h-4.5 w-4.5 shrink-0 text-danger" />
            ) : (
              <Download
                className="h-4.5 w-4.5 shrink-0 text-accent"
              />
            )}
            <div className="min-w-0">
              <div className="text-[13.5px] font-semibold text-tx-primary truncate">
                {isInstalling
                  ? t("updater.modal.installingTitle")
                  : isReady
                    ? t("updater.modal.readyTitle")
                    : isError
                      ? t("updater.modal.errorTitle")
                      : targetVersion
                        ? t("updater.modal.downloadingTitle", { version: targetVersion })
                        : t("updater.modal.title")}
              </div>
              {targetVersion && (
                <div className="mt-0.5 font-mono text-[11px] text-tx-muted">
                  v{currentVersion} → v{targetVersion}
                </div>
              )}
            </div>
          </div>

          {canClose && (
            <button
              type="button"
              onClick={closeUpdateModal}
              aria-label={t("common.cancel")}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-tx-muted hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        <div className="space-y-4 px-5 py-4 text-xs">
          {/* Progress indicator */}
          {!isError && (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2 text-[12px]">
                <span className="flex items-center gap-1.5 text-tx-secondary">
                  {(isDownloading || isInstalling) && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-accent shrink-0" />
                  )}
                  <span>
                    {isInstalling
                      ? t("updater.modal.installingHint")
                      : isReady
                        ? t("updater.modal.readyHint")
                        : isDownloading
                          ? t("updater.modal.downloadingHint")
                          : t("updater.modal.preparingHint")}
                  </span>
                </span>
                <span className="font-mono font-semibold text-tx-primary tabular-nums">
                  {isReady || isInstalling ? 100 : progressPct}%
                </span>
              </div>

              <div className="h-2 w-full overflow-hidden rounded-full bg-surface">
                <div
                  className={`h-full w-full origin-left transition-[transform,background-color] duration-200 ease-out ${
                    isReady || isInstalling ? "bg-success" : "bg-accent"
                  }`}
                  style={{ transform: `scaleX(${(isReady || isInstalling ? 100 : Math.max(0, Math.min(100, progressPct))) / 100})` }}
                />
              </div>

              {isDownloading && downloadedBytes > 0 && (
                <div className="text-right font-mono text-[11px] text-tx-muted tabular-nums">
                  {totalBytes
                    ? `${formatMb(downloadedBytes)} / ${formatMb(totalBytes)}`
                    : formatMb(downloadedBytes)}
                </div>
              )}
            </div>
          )}

          {/* Download or install failure */}
          {error && (
            <div className="rounded-xl border border-danger/30 bg-danger-bg px-3.5 py-2.5 text-[12px] leading-relaxed text-danger break-words">
              {error}
            </div>
          )}

          {/* Optional release notes */}
          {availableUpdate?.notes && (
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-tx-muted">
                {t("settings.updates.notesLabel")}
              </div>
              <ReleaseNotes
                notes={availableUpdate.notes}
                className="max-h-40 overflow-y-auto rounded-xl border border-bd-subtle bg-surface/70 px-3 py-2.5 text-[11.5px] text-tx-secondary"
              />
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-bd-subtle bg-surface/40 px-5 py-3">
          <button
            type="button"
            onClick={handleOpenRelease}
            className="inline-flex items-center gap-1 text-[11.5px] text-tx-muted hover:text-tx-primary transition-colors cursor-pointer"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            <span>{t("settings.updates.githubReleases")}</span>
          </button>

          <div className="flex items-center gap-2">
            {isError && availableUpdate && (
              <button
                type="button"
                onClick={() => void downloadUpdate()}
                className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] bg-brand px-3 py-1.5 text-[11.5px] font-medium text-brand-fg transition-[opacity,transform] hover:opacity-90 active:scale-[0.98] cursor-pointer"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{t("updater.modal.retryDownload")}</span>
              </button>
            )}
            {isError && downloadedVersion && (
              <button
                type="button"
                onClick={() => void confirmUpdate()}
                className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] border border-bd-subtle px-3 py-1.5 text-[11.5px] text-tx-secondary transition-[background-color,color,transform] hover:bg-hover hover:text-tx-primary active:scale-[0.98] cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" />
                <span>{t("updater.modal.installCached", { version: downloadedVersion })}</span>
              </button>
            )}
            {isReady && (
              <>
                <button
                  type="button"
                  onClick={closeUpdateModal}
                  className="rounded-[var(--ui-radius-pill)] border border-bd-subtle px-3 py-1.5 text-[11.5px] text-tx-secondary transition-[background-color,color,transform] hover:bg-hover hover:text-tx-primary active:scale-[0.98] cursor-pointer"
                >
                  {t("updater.modal.later")}
                </button>
                <button
                  ref={confirmBtnRef}
                  type="button"
                  onClick={() => void confirmUpdate()}
                  className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] bg-brand px-3 py-1.5 text-[11.5px] font-medium text-brand-fg transition-[opacity,transform] hover:opacity-90 active:scale-[0.98] cursor-pointer"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>{t("updater.modal.restartNow")}</span>
                </button>
              </>
            )}
            {isInstalling && (
              <button
                type="button"
                disabled
                className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] bg-brand px-3 py-1.5 text-[11.5px] font-medium text-brand-fg opacity-80"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>{t("updater.modal.installingBtn")}</span>
              </button>
            )}
            {!isError && !isReady && !isInstalling && (
              <button
                type="button"
                onClick={closeUpdateModal}
                className="rounded-[var(--ui-radius-pill)] border border-bd-subtle px-3 py-1.5 text-[11.5px] text-tx-secondary transition-[background-color,color,transform] hover:bg-hover hover:text-tx-primary active:scale-[0.98] cursor-pointer"
              >
                {isDownloading ? t("updater.modal.backgroundBtn") : t("common.cancel")}
              </button>
            )}
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
};
