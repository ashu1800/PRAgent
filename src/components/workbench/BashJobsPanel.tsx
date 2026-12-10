import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronRight, Square, Terminal } from "lucide-react";
import { appConfirm } from "@/components/ui/AppDialog";
import { formatElapsedDuration } from "@/lib/agentHelpers";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import { useSessionStore } from "@/stores/useSessionStore";
import type { BashJobRecovered, BashJobSnapshot, BashJobStatus, BashJobSummary } from "@/types/ipc";

const statusTone: Record<BashJobStatus, string> = {
  running: "bg-accent-subtle text-accent",
  stopping: "bg-warning-bg text-warning",
  succeeded: "bg-success-bg text-success",
  failed: "bg-danger-bg text-danger",
  timed_out: "bg-warning-bg text-warning",
  cancelled: "bg-code text-tx-secondary",
};

function usePoll<T>(load: () => Promise<T>, delay?: number) {
  const [value, setValue] = useState<T>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let stale = false;
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const result = await load();
        if (stale) return;
        setValue(result);
        setError(undefined);
      } catch (cause) {
        if (!stale) setError(String(cause));
      } finally {
        if (!stale && delay !== undefined) timer = window.setTimeout(refresh, delay);
      }
    };
    void refresh();
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [load, delay]);
  return { value, error };
}

export function BashJobsPanel({ sessionId }: { sessionId: string }) {
  const { locale, t } = useI18n();
  const load = useCallback(() => api.jobsList(sessionId), [sessionId]);
  const { value: jobs, error } = usePoll(load, 1000);
  const loadReceipts = useCallback(() => api.jobsReceipts(sessionId), [sessionId]);
  const { value: receipts, error: receiptError } = usePoll(loadReceipts, 5000);
  const loadRecovered = useCallback(() => api.jobsRecovered(sessionId), [sessionId]);
  const { value: recovered, error: recoveredError } = usePoll(loadRecovered);
  const previousReceipts = jobs && receipts?.filter((receipt) => !jobs.some((job) => job.jobId === receipt.jobId));
  const [selected, setSelected] = useState<string | null>(null);
  const panelId = useId();

  return (
    <section aria-labelledby={`${panelId}-title`} className="space-y-2 rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] px-3 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <h3 id={`${panelId}-title`} className="flex items-center gap-2 font-medium text-tx-primary">
          <Terminal aria-hidden="true" className="size-4 shrink-0 text-tx-secondary" />{t("jobs.title")}
        </h3>
        {jobs && <span className="font-mono tabular-nums text-tx-muted">{jobs.length}</span>}
      </div>
      <p className="leading-relaxed text-tx-secondary">{t("jobs.scope")}</p>
      {error && <p role="alert" className="break-words text-danger">{error}</p>}
      {!error && !jobs && <p role="status" className="text-tx-muted">{t("jobs.loading")}</p>}
      {!error && jobs?.length === 0 && <p className="py-1 text-tx-muted">{t("jobs.empty")}</p>}
      {selected && !selected.startsWith("recovered:") && jobs && !jobs.some((job) => job.jobId === selected) && <p role="status" className="text-tx-muted">{t("jobs.unavailable")}</p>}
      {jobs?.map((job) => (
        <BashJobRow key={job.jobId} job={job} sessionId={sessionId} expanded={selected === job.jobId}
          onToggle={() => setSelected(selected === job.jobId ? null : job.jobId)} />
      ))}
      {recoveredError && <p role="alert" className="text-danger">{t("jobs.recoveredFailed")}</p>}
      {recovered && recovered.length > 0 && (
        <section aria-label={t("jobs.recoveredTitle")} className="space-y-1 border-t border-bd-subtle pt-2">
          <h4 className="font-medium text-tx-primary">{t("jobs.recoveredTitle")}</h4>
          <p className="leading-relaxed text-tx-muted">{t("jobs.recoveredScope")}</p>
          <ul className="space-y-1">
            {recovered.map((job) => (
              <RecoveredJobRow key={job.jobId} job={job} expanded={selected === `recovered:${job.jobId}`}
                onToggle={() => setSelected(selected === `recovered:${job.jobId}` ? null : `recovered:${job.jobId}`)} />
            ))}
          </ul>
        </section>
      )}
      {receiptError && <p role="alert" className="text-danger">{t("jobs.receiptsFailed")}</p>}
      {previousReceipts && previousReceipts.length > 0 && (
        <section aria-label={t("jobs.receiptsTitle")} className="space-y-1 border-t border-bd-subtle pt-2">
          <h4 className="font-medium text-tx-primary">{t("jobs.receiptsTitle")}</h4>
          <p className="text-tx-muted">{t("jobs.receiptsScope")}</p>
          <ul className="space-y-1">
            {previousReceipts.map((receipt) => (
              <li key={receipt.jobId} className="space-y-1 rounded-md border border-bd-subtle p-2 text-tx-secondary">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className={`rounded-full px-1.5 ${statusTone[receipt.status]}`}>{t(`jobs.status.${receipt.status}`)}</span>
                  {receipt.exitCode !== null && <span>{t("jobs.exitCode", { code: receipt.exitCode })}</span>}
                  <span>{formatElapsedDuration(receipt.elapsedMs, locale)}</span>
                  <time dateTime={new Date(receipt.finishedAt).toISOString()}>{new Date(receipt.finishedAt).toLocaleString(locale)}</time>
                </div>
                <code className="block break-all text-[10px]">{receipt.jobId}</code>
                <p className="break-all text-[10px]">{t("jobs.runId")} <code>{receipt.runId}</code></p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

function RecoveredJobRow({ job, expanded, onToggle }: {
  job: BashJobRecovered;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { locale, t } = useI18n();
  const outputId = useId();
  return (
    <li className="min-w-0 rounded-lg border border-bd-subtle bg-surface/60">
      <button type="button" aria-expanded={expanded} aria-controls={expanded ? outputId : undefined} onClick={onToggle}
        className="flex min-h-9 w-full cursor-pointer items-center gap-1.5 rounded-md p-1.5 text-left hover:bg-hover focus-visible:outline-2 focus-visible:outline-bd-focus">
        <ChevronRight aria-hidden="true" className={`size-3.5 shrink-0 ${expanded ? "rotate-90" : ""}`} />
        <span className="min-w-0 flex-1">
          <code className="block truncate text-tx-primary" title={job.command}>{job.command}</code>
          <span className="block truncate text-tx-secondary">
            {t("jobs.recoveredStarted", { time: new Date(job.startedAt).toLocaleString(locale) })} · {job.cwd}
          </span>
        </span>
        <span className="shrink-0 rounded-full bg-warning-bg px-1.5 text-warning">{t("jobs.recoveredUnknown")}</span>
      </button>
      {expanded && (
        <div id={outputId} className="border-t border-bd-subtle px-2 py-1.5">
          <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-words rounded bg-code px-2 py-1 font-mono text-[11px] leading-5">{job.logTail || t("jobs.recoveredNoLog")}</pre>
          {job.logTruncated && <p className="text-tx-muted">{t("jobs.recoveredPartial")}</p>}
        </div>
      )}
    </li>
  );
}

function BashJobRow({ job, sessionId, expanded, onToggle }: {
  job: BashJobSummary;
  sessionId: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { locale, t } = useI18n();
  const [statusAfterStop, setStatusAfterStop] = useState<BashJobStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const jobId = job.jobId;
  const status = job.status === "running" && statusAfterStop ? statusAfterStop : job.status;
  const outputId = useId();

  async function stop() {
    setBusy(true);
    setError(undefined);
    try {
      const confirmed = await appConfirm({
        title: t("jobs.stopTitle"),
        message: `${jobId}\n${t("jobs.stopMessage")}`,
        confirmLabel: t("jobs.stop"),
        destructive: true,
      });
      if (!confirmed || useSessionStore.getState().current?.sessionId !== sessionId) return;
      setStatusAfterStop((await api.jobsStop(sessionId, jobId)).status);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-w-0 rounded-lg border border-bd-subtle bg-surface/60">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1.5">
        <button type="button" aria-expanded={expanded} aria-controls={expanded ? outputId : undefined} onClick={onToggle}
          className="flex min-h-9 min-w-[160px] flex-1 cursor-pointer items-center gap-1.5 rounded-md p-1 text-left hover:bg-hover focus-visible:outline-2 focus-visible:outline-bd-focus">
          <ChevronRight aria-hidden="true" className={`size-3.5 shrink-0 ${expanded ? "rotate-90" : ""}`} />
          <span className="min-w-0">
            <code className="block truncate text-tx-primary" title={job.command}>{job.command}</code>
            <span className="block truncate text-tx-secondary" title={jobId}>
              {job.agentName ? t("jobs.ownerChild", { name: job.agentName }) : t("jobs.ownerRoot")} · {jobId}
            </span>
          </span>
        </button>
        <div className="flex flex-wrap items-center gap-1.5 pl-1">
          <span className={`rounded-full px-1.5 py-0.5 ${statusTone[status]}`}>{t(`jobs.status.${status}`)}</span>
          <span className="font-mono tabular-nums text-tx-muted">{formatElapsedDuration(job.elapsedMs, locale)}</span>
          {job.exitCode !== null && <span className="font-mono text-tx-secondary">{t("jobs.exitCode", { code: job.exitCode })}</span>}
          {(status === "running" || status === "stopping") && (
            <button type="button" disabled={busy || status === "stopping"} onClick={() => void stop()}
              className="inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-md px-1.5 text-danger hover:bg-danger-bg focus-visible:outline-2 focus-visible:outline-bd-focus disabled:opacity-50">
              <Square aria-hidden="true" className="size-3" />{t("jobs.stop")}
            </button>
          )}
        </div>
      </div>
      {error && <p role="alert" className="break-words px-3 pb-2 text-danger">{error}</p>}
      {expanded && <JobOutput id={outputId} sessionId={sessionId} job={job} />}
    </div>
  );
}

function JobOutput({ id, sessionId, job }: { id: string; sessionId: string; job: BashJobSummary }) {
  const { t } = useI18n();
  const live = job.status === "running" || job.status === "stopping";
  const load = useCallback(() => api.jobsSnapshot(sessionId, job.jobId), [sessionId, job.jobId]);
  const { value, error } = usePoll<BashJobSnapshot>(load, live ? 500 : undefined);
  const outputRef = useRef<HTMLPreElement>(null);
  const followTail = useRef(true);
  useEffect(() => {
    const output = outputRef.current;
    if (followTail.current && output) output.scrollTop = output.scrollHeight;
  }, [value?.output]);
  return (
    <div id={id} className="space-y-2 border-t border-bd-subtle px-3 py-2">
      <code className="block whitespace-pre-wrap break-all text-tx-primary">{job.command}</code>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-tx-secondary">
        <dt>{t("jobs.workingDirectory")}</dt><dd className="break-all font-mono">{job.cwd}</dd>
        <dt>{t("jobs.runId")}</dt><dd className="break-all font-mono">{job.runId}</dd>
      </dl>
      {error && <p role="alert" className="break-words text-danger">{error}</p>}
      {value?.error && <p role="alert" className="break-words text-danger">{value.error}</p>}
      {(value || !error) && (
        <pre ref={outputRef} tabIndex={0} aria-label={t("jobs.output")}
          onScroll={(event) => {
            const output = event.currentTarget;
            followTail.current = output.scrollHeight - output.scrollTop - output.clientHeight < 12;
          }}
          className="max-h-56 overflow-auto overscroll-contain whitespace-pre-wrap break-all rounded-md bg-code p-2 text-tx-primary focus-visible:outline-2 focus-visible:outline-bd-focus">
          {value?.output || t(value ? "jobs.noOutput" : "jobs.loading")}
        </pre>
      )}
      {value?.outputTruncated && <p className="text-tx-secondary">{t("jobs.outputTruncated")}</p>}
    </div>
  );
}
