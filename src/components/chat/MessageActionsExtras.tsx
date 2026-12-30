import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BarChart2, GitBranch, Loader2, RotateCcw, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { computeAnchoredMenuStyle, type AnchoredMenuStyle } from "@/lib/floatingMenu";
import { api } from "@/lib/tauri";
import { computeCacheHitRatePct } from "@/lib/agentHelpers";
import { formatContextTokens } from "@/lib/contextStats";
import { getRevisionChain, recordRevision, type RevisionRecord } from "@/lib/revisionHistory";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { appToast } from "@/lib/toast";
import type { FileRewindPreview, ImageAttachment } from "@/types/ipc";

export interface TurnUsageSummary {
  model: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface RewindRequest {
  mode: "edit" | "retract" | "rerun" | "delete";
  sessionId: string;
  sessionPath: string;
  entryId: string;
  title: string;
  draftText?: string;
  draftImages?: ImageAttachment[];
}

/**
 * Compact DSH TurnUsage pill (`用量 X tok · Y%`) that opens an anchored breakdown popover.
 */
export const TurnUsageBadge: React.FC<{ usage: TurnUsageSummary }> = ({ usage }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<AnchoredMenuStyle | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        (!rootRef.current || !rootRef.current.contains(target)) &&
        (!popoverRef.current || !popoverRef.current.contains(target))
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    const onScrollOrResize = () => {
      if (triggerRef.current) {
        setMenuStyle(
          computeAnchoredMenuStyle(triggerRef.current.getBoundingClientRect(), {
            menuWidth: 252,
            estimatedHeight: 190,
            align: "right",
            preferAbove: true,
            gap: 6,
          })
        );
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
    };
  }, [open]);

  const totalTokens = usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
  if (totalTokens <= 0) return null;
  const cachePct = computeCacheHitRatePct(usage.cacheRead, usage.input + usage.cacheRead);

  return (
    <div ref={rootRef} className="relative inline-flex items-center">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          if (!open && triggerRef.current) {
            setMenuStyle(
              computeAnchoredMenuStyle(triggerRef.current.getBoundingClientRect(), {
                menuWidth: 252,
                estimatedHeight: 190,
                align: "right",
                preferAbove: true,
                gap: 6,
              })
            );
          }
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        className="pragent-usage-badge group/ub inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] px-2 py-0.5 text-[11px] font-mono text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer tabular-nums"
      >
        <BarChart2 className="h-3 w-3 text-tx-muted/75 group-hover/ub:text-tx-secondary" />
        <span>{formatContextTokens(totalTokens)}</span>
        {cachePct > 0 && (
          <span className="text-tx-secondary group-hover/ub:text-success transition-colors">
            · {cachePct}%
          </span>
        )}
      </button>

      {open &&
        menuStyle &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={t("chat.usage.title")}
            style={{
              top: menuStyle.top,
              bottom: menuStyle.bottom,
              left: menuStyle.left,
              maxHeight: menuStyle.maxHeight,
            }}
            className="pragent-usage-popover pragent-animate-popover fixed z-50 w-[252px] overflow-y-auto rounded-[var(--ui-radius-popover)] border border-bd-subtle bg-elevated p-3 text-[11.5px] dsw-shadow-popover"
          >
            <div className="mb-2 flex items-center justify-between text-[12px] font-medium text-tx-primary">
              <span>{t("chat.usage.title")}</span>
              <span className="font-mono text-success tabular-nums">
                {t("chat.usage.cacheHit")} {cachePct}%
              </span>
            </div>
            <div className="space-y-1 text-tx-secondary">
              <div className="flex items-center justify-between gap-2">
                <span className="text-tx-muted">{t("chat.usage.route")}</span>
                <span className="truncate font-mono text-tx-primary max-w-[140px]" title={usage.model}>
                  {usage.model}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 font-mono tabular-nums">
                <span className="font-sans text-tx-muted">{t("chat.usage.uncached")}</span>
                <span>{formatContextTokens(usage.input)}</span>
              </div>
              <div className="flex items-center justify-between gap-2 font-mono tabular-nums">
                <span className="font-sans text-tx-muted">{t("chat.usage.cacheRead")}</span>
                <span>{formatContextTokens(usage.cacheRead)}</span>
              </div>
              <div className="flex items-center justify-between gap-2 font-mono tabular-nums">
                <span className="font-sans text-tx-muted">{t("chat.usage.cacheWrite")}</span>
                <span>{formatContextTokens(usage.cacheWrite)}</span>
              </div>
              <div className="flex items-center justify-between gap-2 font-mono tabular-nums">
                <span className="font-sans text-tx-muted">{t("chat.usage.output")}</span>
                <span>{formatContextTokens(usage.output)}</span>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};

/**
 * Unified confirmation modal integrating workspace file rewind preview (`sessionPreviewFileRewind`)
 * with conversation fork/retract/edit/rerun (`forkFrom` + revision lineage recording).
 */
export const RewindConfirmModal: React.FC<{
  request: RewindRequest | null;
  onClose: () => void;
}> = ({ request, onClose }) => {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{
    request: RewindRequest;
    attempt: number;
    preview: FileRewindPreview | null;
  }>();
  const preview = result && result.request === request && result.attempt === attempt ? result.preview : undefined;
  const hasFiles = Boolean(preview?.files.length);
  const dialogRef = useFocusTrap<HTMLDivElement>(Boolean(request));

  useEffect(() => {
    if (!request) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!submitting) onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [request, submitting, onClose]);

  useEffect(() => {
    setSubmitting(false);
    setError(null);
  }, [request]);

  useEffect(() => {
    if (!request) {
      setResult(undefined);
      return;
    }
    let cancelled = false;
    api
      .sessionPreviewFileRewind(request.sessionId, request.entryId)
      .then((res) => {
        if (!cancelled) setResult({ request, attempt, preview: res });
      })
      .catch(() => {
        if (!cancelled) setResult({ request, attempt, preview: null });
      });
    return () => {
      cancelled = true;
    };
  }, [request, attempt]);

  if (!request) return null;

  const execute = async (revertFiles: boolean) => {
    if (submitting || (revertFiles && (!hasFiles || !preview?.token))) return;
    setSubmitting(true);
    setError(null);
    try {
      if (revertFiles && preview?.token) {
        await api.sessionApplyFileRewind(request.sessionId, request.entryId, preview.token);
        const ws = useWorkspaceStore.getState();
        void ws.refreshGitDiff();
        void ws.refreshTree();
      }

      const oldPath = request.sessionPath;
      const store = useSessionStore.getState();
      if (request.mode === "retract") {
        await store.forkFrom(request.entryId, {
          text: request.draftText ?? "",
          images: request.draftImages ?? [],
        });
      } else {
        await store.forkFrom(request.entryId);
      }

      const nextSession = useSessionStore.getState().current;
      if (nextSession && nextSession.sessionPath !== oldPath) {
        recordRevision({
          sessionId: nextSession.sessionId,
          sessionPath: nextSession.sessionPath,
          title: request.title,
          parentSessionPath: oldPath,
          parentEntryId: request.entryId,
          kind: request.mode,
          createdAt: Date.now(),
        });
      }

      const hasImages = (request.draftImages?.length ?? 0) > 0;
      const shouldSend =
        (request.mode === "edit" || request.mode === "rerun") &&
        Boolean(request.draftText?.trim() || hasImages);

      setSubmitting(false);
      onClose();

      if (shouldSend) {
        const ws = useWorkspaceStore.getState();
        void useSessionStore
          .getState()
          .sendPrompt(request.draftText ?? "", request.draftImages ?? [], "normal", () => {
            void ws.refreshTree();
            void ws.refreshGitDiff();
          })
          .catch((err) => {
            appToast.error(err instanceof Error ? err.message : String(err));
          });
      }
    } catch (err) {
      setError(String(err));
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("chat.rewind.confirmTitle")}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 pragent-animate-backdrop"
      onClick={() => !submitting && onClose()}
    >
      <div
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[440px] rounded-2xl border border-bd-strong bg-elevated p-5 dsw-shadow-popover pragent-animate-modal"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[14.5px] font-semibold text-tx-primary">
            <RotateCcw className="h-4 w-4 text-accent" />
            <span>{t("chat.rewind.confirmTitle")}</span>
          </div>
          <button
            type="button"
            disabled={submitting}
            aria-label={t("chat.dismiss")}
            onClick={onClose}
            className="rounded-lg p-1 text-tx-muted hover:bg-hover hover:text-tx-primary cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {preview && (
          <p className="mt-2.5 text-[13px] leading-relaxed text-tx-secondary">
            {t(hasFiles ? "chat.rewind.withFiles" : "chat.rewind.noFiles")}
          </p>
        )}

        {preview === undefined ? (
          <div className="mt-3 flex items-center gap-2 text-[12px] text-tx-muted">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
            <span>{t("turn.rewindPending")}</span>
          </div>
        ) : preview === null ? (
          <div className="mt-3 text-[12px]">
            <p role="alert" className="text-danger">{t("chat.rewind.previewFailed")}</p>
            <button type="button" disabled={submitting} onClick={() => setAttempt(value => value + 1)}
              className="mt-1 rounded px-2 py-1 text-accent hover:bg-hover">
              {t("app.retry")}
            </button>
          </div>
        ) : (
          hasFiles && (
            <div className="mt-3 max-h-40 overflow-y-auto rounded-xl border border-bd-subtle bg-surface p-2.5 text-[11.5px] font-mono space-y-1">
              {preview.files.map((f) => (
                <div key={f.path} className="flex items-center justify-between gap-2">
                  <span className="truncate text-tx-primary">{f.path}</span>
                  <span className={f.action === "delete" ? "text-danger shrink-0" : "text-warning shrink-0"}>
                    {f.action}
                  </span>
                </div>
              ))}
            </div>
          )
        )}

        {error && <p className="mt-2 text-[12px] text-danger break-words">{error}</p>}

        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="h-8 rounded-lg border border-bd-strong px-3 text-[12px] font-medium text-tx-secondary hover:bg-hover cursor-pointer"
          >
            {t("chat.action.cancelEdit")}
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void execute(false)}
            className="h-8 rounded-lg border border-bd-strong bg-surface px-3 text-[12px] font-medium text-tx-primary hover:bg-hover cursor-pointer"
          >
            {t("chat.rewind.applyChatOnly")}
          </button>
          {hasFiles && (
            <button
              type="button"
              disabled={submitting}
              onClick={() => void execute(true)}
              className="h-8 rounded-lg bg-danger px-3 text-[12px] font-medium text-elevated hover:opacity-90 cursor-pointer"
            >
              {t("chat.rewind.applyWithFiles")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

/**
 * Revision History modal showing logical edit/retract/rerun lineage across branches.
 */
export const RevisionHistoryModal: React.FC<{
  open: boolean;
  sessionPath: string;
  onClose: () => void;
}> = ({ open, sessionPath, onClose }) => {
  const { t, locale } = useI18n();
  const [chain, setChain] = useState<RevisionRecord[]>([]);
  const dialogRef = useFocusTrap<HTMLDivElement>(open);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !sessionPath) return;
    setChain(getRevisionChain(sessionPath));
  }, [open, sessionPath]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("chat.revisions.title")}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 pragent-animate-backdrop"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[420px] rounded-2xl border border-bd-strong bg-elevated p-5 dsw-shadow-popover pragent-animate-modal"
      >
        <div className="flex items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-2 text-[14.5px] font-semibold text-tx-primary">
            <GitBranch className="h-4 w-4 text-accent" />
            <span>{t("chat.revisions.title")}</span>
          </div>
          <button
            type="button"
            aria-label={t("chat.dismiss")}
            onClick={onClose}
            className="rounded-lg p-1 text-tx-muted hover:bg-hover hover:text-tx-primary cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {chain.length === 0 ? (
          <div className="rounded-xl border border-bd-subtle bg-surface px-4 py-6 text-center text-[12.5px] text-tx-muted">
            {t("chat.revisions.empty")}
          </div>
        ) : (
          <div className="max-h-72 overflow-y-auto space-y-2">
            {chain.map((rev, idx) => {
              const isCurrent = rev.sessionPath === sessionPath;
              const timeStr = new Intl.DateTimeFormat(locale, {
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              }).format(new Date(rev.createdAt));
              return (
                <div
                  key={`${rev.sessionPath}-${idx}`}
                  className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-[12px] ${
                    isCurrent
                      ? "border-accent/50 bg-accent-subtle/40"
                      : "border-bd-subtle bg-surface"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="rounded bg-elevated px-1.5 py-0 font-mono text-[11px] text-tx-muted">
                        #{idx + 1} · {rev.kind}
                      </span>
                      <span className="text-[11px] text-tx-muted">{timeStr}</span>
                    </div>
                    <div className="mt-0.5 truncate font-medium text-tx-primary">
                      {rev.title}
                    </div>
                  </div>
                  {isCurrent ? (
                    <span className="rounded-full bg-brand px-2 py-0.5 text-[11px] font-medium text-brand-fg shrink-0">
                      {t("chat.revisions.current")}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        void useSessionStore
                          .getState()
                          .openSession(rev.sessionPath)
                          .catch((err) => appToast.error(err instanceof Error ? err.message : String(err)));
                        onClose();
                      }}
                      className="rounded-lg border border-bd-strong bg-canvas px-2.5 py-1 text-[11px] text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer shrink-0"
                    >
                      {t("chat.revisions.switch")}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
