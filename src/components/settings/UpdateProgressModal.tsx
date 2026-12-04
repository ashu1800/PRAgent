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

function formatMb(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const UpdateProgressModal: React.FC = () => {
  const { t } = useI18n();
  const modalOpen = useUpdateStore((s) => s.modalOpen);
  const status = useUpdateStore((s) => s.status);
  const currentVersion = useUpdateStore((s) => s.currentVersion);
  const availableUpdate = useUpdateStore((s) => s.availableUpdate);
  const downloadedBytes = useUpdateStore((s) => s.downloadedBytes);
  const totalBytes = useUpdateStore((s) => s.totalBytes);
  const progressPct = useUpdateStore((s) => s.progressPct);
  const error = useUpdateStore((s) => s.error);
  const releaseUrl = useUpdateStore((s) => s.releaseUrl);
  const closeUpdateModal = useUpdateStore((s) => s.closeUpdateModal);
  const startUpdateFlow = useUpdateStore((s) => s.startUpdateFlow);
  const relaunchApp = useUpdateStore((s) => s.relaunchApp);

  const dialogRef = useFocusTrap<HTMLDivElement>(modalOpen);
  const relaunchBtnRef = useRef<HTMLButtonElement>(null);
  const overlayPressRef = useRef(false);

  useEffect(() => {
    if (!modalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (status !== "installed") {
          closeUpdateModal();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [modalOpen, status, closeUpdateModal]);

  useEffect(() => {
    if (modalOpen && status === "installed") {
      requestAnimationFrame(() => {
        relaunchBtnRef.current?.focus();
      });
    }
  }, [modalOpen, status]);

  if (!modalOpen) return null;

  const targetVersion = availableUpdate?.version ?? "";
  const isDownloading = status === "downloading";
  const isInstalled = status === "installed";
  const isError = status === "error";

  const handleOpenRelease = () => {
    const url = availableUpdate?.releaseUrl || releaseUrl;
    void openUrl(url).catch(() => window.open(url, "_blank", "noopener"));
  };

  return (
    <div
      className="fixed inset-0 z-[95] flex items-center justify-center bg-black/45 backdrop-blur-[2px] p-4"
      onMouseDown={(e) => {
        overlayPressRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const startedOnBackdrop = overlayPressRef.current;
        overlayPressRef.current = false;
        if (!isInstalled && e.target === e.currentTarget && startedOnBackdrop) {
          closeUpdateModal();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("updater.modal.title")}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[440px] rounded-[var(--ui-radius-dialog)] border border-bd-subtle bg-elevated dsw-shadow-popover overflow-hidden"
      >
        <div className="flex items-center justify-between gap-3 border-b border-bd-subtle px-5 py-3.5">
          <div className="flex items-center gap-2.5 min-w-0">
            {isInstalled ? (
              <CheckCircle2 className="h-4.5 w-4.5 shrink-0 text-success" />
            ) : isError ? (
              <AlertTriangle className="h-4.5 w-4.5 shrink-0 text-danger" />
            ) : (
              <Download
                className={`h-4.5 w-4.5 shrink-0 text-accent ${isDownloading ? "animate-pulse" : ""}`}
              />
            )}
            <div className="min-w-0">
              <div className="text-[13.5px] font-semibold text-tx-primary truncate">
                {isInstalled
                  ? t("updater.modal.relaunchingTitle")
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

          {!isInstalled && (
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
                  {(isDownloading || isInstalled) && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-accent shrink-0" />
                  )}
                  <span>
                    {isInstalled
                      ? t("updater.modal.relaunchingHint")
                      : isDownloading
                        ? t("updater.modal.downloadingHint")
                        : t("updater.modal.readyHint")}
                  </span>
                </span>
                <span className="font-mono font-semibold text-tx-primary tabular-nums">
                  {progressPct}%
                </span>
              </div>

              <div className="h-2 w-full overflow-hidden rounded-full bg-surface">
                <div
                  className={`h-full transition-all duration-200 ${
                    isInstalled ? "bg-success" : "bg-accent"
                  }`}
                  style={{ width: `${Math.max(0, Math.min(100, progressPct))}%` }}
                />
              </div>

              {downloadedBytes > 0 && (
                <div className="text-right font-mono text-[11px] text-tx-muted tabular-nums">
                  {totalBytes
                    ? `${formatMb(downloadedBytes)} / ${formatMb(totalBytes)}`
                    : formatMb(downloadedBytes)}
                </div>
              )}
            </div>
          )}

          {/* Error state */}
          {isError && error && (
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
            {isError && (
              <button
                type="button"
                onClick={() => void startUpdateFlow()}
                className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] bg-accent px-3 py-1.5 text-[11.5px] font-medium text-white hover:opacity-90 cursor-pointer"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{t("app.retry")}</span>
              </button>
            )}
            {isInstalled ? (
              <button
                ref={relaunchBtnRef}
                type="button"
                onClick={() => void relaunchApp()}
                className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] bg-brand px-3 py-1.5 text-[11.5px] font-medium text-brand-fg hover:opacity-90 cursor-pointer"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{t("settings.updates.relaunch")}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={closeUpdateModal}
                className="rounded-[var(--ui-radius-pill)] border border-bd-subtle px-3 py-1.5 text-[11.5px] text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer"
              >
                {isDownloading ? t("updater.modal.backgroundBtn") : t("common.cancel")}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
