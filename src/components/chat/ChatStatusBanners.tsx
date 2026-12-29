import React, { memo, useMemo, useState } from "react";
import { AlertTriangle, RefreshCw, RotateCcw } from "lucide-react";
import { useSessionLive, useSessionStore } from "@/stores/useSessionStore";
import { useAppStore } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";
import { sessionRecovery } from "@/lib/sessionRecovery";
import { focusComposer } from "@/lib/composerDraft";
import { taskReminderKey } from "@/lib/taskReminders";
import type { DisplayEntry } from "@/types/ipc";
import { CompactionStatusCard } from "./CompactionStatusCard";

const PlanReviewCard = React.lazy(() => import("./PlanReviewCard").then((m) => ({ default: m.PlanReviewCard })));
const ToolApprovalCard = React.lazy(() => import("./ToolApprovalCard").then((m) => ({ default: m.ToolApprovalCard })));

export const ChatStatusBanners: React.FC = memo(() => {
  const { t } = useI18n();
  const liveInlineBash = useSessionLive((s) => s.liveInlineBash);
  const isCompacting = useSessionStore((s) => s.isCompacting);
  const compactionStartedAt = useSessionStore((s) => s.compactionStartedAt);
  const compactionProgress = useSessionStore((s) => s.compactionProgress);
  const retryInfo = useSessionStore((s) => s.retryInfo);
  const compactionNotice = useSessionStore((s) => s.compactionNotice);
  const clearCompactionNotice = useSessionStore((s) => s.clearCompactionNotice);
  const cacheWarning = useSessionStore((s) => s.cacheWarning);
  const dismissCacheWarning = useSessionStore((s) => s.dismissCacheWarning);
  const reviewing = useSessionStore((s) => Boolean(s.pendingPlanReview));
  const approving = useSessionStore((s) => Boolean(s.pendingToolApproval));
  const lastRunId = useSessionStore((s) =>
    s.current ? s.runStates[s.current.sessionId]?.runId : null
  );
  const lastError = useSessionStore((s) => s.lastError);
  const session = useSessionStore((s) => s.current);
  const status = useSessionStore((s) => s.lastRunStatus);
  const busy = useSessionStore((s) => s.isRunning || !!(s.current && s.activeRunSessionIds[s.current.sessionId]));
  const errorKind = useSessionStore((s) => s.current && s.runStates[s.current.sessionId]?.lastErrorKind);
  const clearError = useSessionStore((s) => s.clearError);
  const [dismissed, setDismissed] = useState<DisplayEntry>();
  const tail = session?.linearEntries[session.linearEntries.length - 1];
  const blocked = busy || isCompacting || !!retryInfo;
  const recovery = useMemo(() => session && !blocked && (!dismissed || dismissed !== tail || lastError || status === "error")
    ? sessionRecovery(session, status) : null, [session, blocked, dismissed, tail, lastError, status]);
  const retryablePromptId = recovery && "retryId" in recovery ? recovery.retryId : undefined;
  const failed = !!lastError || recovery?.reason === "error";
  const warnings = session?.loadWarnings;
  const unknown = session?.hasUnknownToolOutcomes;
  const detail = lastError || (recovery && "detail" in recovery && recovery.detail);
  const handleRetryLastPrompt = () => {
    const state = useSessionStore.getState();
    if (!retryablePromptId || !state.current || state.current !== session || state.isRunning ||
        state.activeRunSessionIds[state.current.sessionId] || state.isCompacting || state.retryInfo) return;
    const latest = sessionRecovery(state.current, state.lastRunStatus);
    if (!latest || !("retryId" in latest) || latest.retryId !== retryablePromptId) return;
    if (failed) clearError();
    void state.retryPrompt(retryablePromptId).catch((err) => {
      console.error("Failed to retry prompt:", err);
    });
  };

  return (
    <>
      {liveInlineBash && (
        <div className="my-4 rounded-2xl border border-bd-subtle bg-surface overflow-hidden">
          <div className="flex items-center justify-between gap-2 px-3.5 py-2 border-b border-bd-divider bg-sidebar/60">
            <div className="flex items-center gap-2 min-w-0">
              <RefreshCw className="w-3.5 h-3.5 animate-spin text-accent shrink-0" />
              <span className="rounded-md bg-accent-subtle px-1.5 py-0.5 font-mono text-[11px] font-semibold text-accent shrink-0">
                {liveInlineBash.excludeFromContext ? "!!" : "!"}
              </span>
              <code className="text-xs font-mono text-tx-primary truncate">
                {liveInlineBash.command}
              </code>
            </div>
            <span className="text-[11px] text-tx-muted shrink-0">{t("bash.running")}</span>
          </div>
          {liveInlineBash.output && (
            <pre className="max-h-72 overflow-auto p-3 font-mono text-[11.5px] leading-relaxed text-tx-secondary whitespace-pre-wrap break-words">
              {liveInlineBash.output}
            </pre>
          )}
        </div>
      )}

      <React.Suspense fallback={null}>
        {reviewing && <PlanReviewCard />}
        {approving && <ToolApprovalCard />}
      </React.Suspense>

      {isCompacting && (
        <CompactionStatusCard
          startedAt={compactionStartedAt}
          progress={compactionProgress}
        />
      )}

      {retryInfo && (
        <div role="status" data-tone="warning" className="pragent-run-notice my-2 flex items-center gap-2 text-xs">
          <RefreshCw aria-hidden="true" className="size-3.5 shrink-0 animate-spin" />
          <span>{t("chat.retrying", retryInfo)}</span>
        </div>
      )}

      {compactionNotice && !isCompacting && (
        <div
          role="status"
          data-tone="warning"
          data-compaction-notice="true"
          className="pragent-run-notice my-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs"
        >
          <div className="flex min-w-0 flex-[1_1_18rem] items-start gap-2">
            <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <span className="min-w-0 whitespace-pre-wrap wrap-anywhere">
              {t("chat.compaction.failedNotice", { reason: compactionNotice })}
            </span>
          </div>
          <button
            type="button"
            onClick={clearCompactionNotice}
            className="ml-auto shrink-0 rounded-md px-2 text-xs text-tx-secondary hover:bg-hover hover:text-tx-primary"
          >
            {t("chat.dismiss")}
          </button>
        </div>
      )}

      {cacheWarning && (
        <div
          role="status"
          data-tone="warning"
          data-cache-warning={cacheWarning.kind}
          className="pragent-run-notice my-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs"
        >
          <div className="flex min-w-0 flex-[1_1_18rem] items-start gap-2">
            <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <div className="min-w-0 whitespace-pre-wrap wrap-anywhere">
              <p className="font-medium">{t("chat.cacheWarning.title")}</p>
              <p className="text-tx-secondary">
                {cacheWarning.kind === "tokenizer_ratio_shift"
                  ? t("chat.cacheWarning.tokenizer_ratio_shift", { detail: cacheWarning.message })
                  : t("chat.cacheWarning.zero_cache_unchanged_prefix", { detail: cacheWarning.message })}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={dismissCacheWarning}
            className="ml-auto shrink-0 rounded-md px-2 text-xs text-tx-secondary hover:bg-hover hover:text-tx-primary"
          >
            {t("chat.dismiss")}
          </button>
        </div>
      )}

      {(unknown || !!warnings?.length) && (
        <div className="pragent-run-notice my-2 space-y-1 text-xs" data-tone="warning" data-recovery="history">
          {unknown && <p role="status">{t("chat.unknownToolOutcomes")}</p>}
          {!!warnings?.length && (
            <details>
              <summary className="cursor-pointer font-medium">{t("chat.loadWarning", { count: warnings.length })}</summary>
              <ul className="mt-1 max-h-32 overflow-auto break-all text-tx-secondary">
                {warnings.map((warning, i) => <li key={i}>{warning}</li>)}
              </ul>
            </details>
          )}
          {unknown && !session?.worktreeUnavailable && session?.cwd && (
            <button type="button" className="font-medium underline" onClick={() => useAppStore.getState().setActiveMainView("changes")}>
              {t("chat.recovery.review")}
            </button>
          )}
        </div>
      )}
      {(failed || recovery) && (
        <div
          key={`${lastRunId ?? ""}:${recovery?.reason ?? ""}:${errorKind ?? ""}`}
          tabIndex={-1}
          data-task-reminder={failed && lastRunId ? taskReminderKey({ kind: "failure", id: lastRunId }) : undefined}
          data-recovery={recovery?.reason}
          data-tone={failed ? "error" : "warning"}
          className={`pragent-run-notice pragent-animate-popover${failed ? " pragent-error-shake" : ""} my-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs`}
        >
          <div role={failed ? "alert" : "status"} className="flex min-w-0 flex-[1_1_18rem] items-start gap-2">
            <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <div className="min-w-0 whitespace-pre-wrap wrap-anywhere">
              {failed && errorKind && <p className="font-medium">{t(`chat.failure.${errorKind}`)}</p>}
              {detail || (recovery ? t(`chat.recovery.${recovery.reason}`) : t("chat.runFailed"))}
            </div>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {retryablePromptId && (
              <button
                type="button"
                onClick={handleRetryLastPrompt}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md bg-current/10 px-2.5 text-xs font-medium hover:bg-current/15"
              >
                <RotateCcw aria-hidden="true" className="size-3" />
                <span>{t("app.retry")}</span>
              </button>
            )}
            {!failed && !retryablePromptId && !session?.worktreeUnavailable && (
              <button type="button" onClick={focusComposer} className="px-2 font-medium hover:underline">{t("chat.recovery.write")}</button>
            )}
            <button
              type="button"
              onClick={() => {
                setDismissed(tail);
                if (failed) clearError();
              }}
              className="rounded-md px-2 text-xs text-tx-secondary hover:bg-hover hover:text-tx-primary"
            >
              {t("chat.dismiss")}
            </button>
          </div>
        </div>
      )}
    </>
  );
});
ChatStatusBanners.displayName = "ChatStatusBanners";
