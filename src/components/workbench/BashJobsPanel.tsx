import { useCallback, useEffect, useId, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import type { BashJobRecovered } from "@/types/ipc";

function usePoll<T>(load: () => Promise<T>) {
  const [value, setValue] = useState<T>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let stale = false;
    void load().then(
      (result) => {
        if (!stale) {
          setValue(result);
          setError(undefined);
        }
      },
      (cause: unknown) => {
        if (!stale) setError(String(cause));
      }
    );
    return () => {
      stale = true;
    };
  }, [load]);
  return { value, error };
}

export function RecoveredBashJobsPanel({ sessionId }: { sessionId: string }) {
  const { locale, t } = useI18n();
  const load = useCallback(() => api.jobsRecovered(sessionId), [sessionId]);
  const { value: recovered, error } = usePoll(load);
  const [selected, setSelected] = useState<string | null>(null);

  if (error) return <p role="alert" className="text-danger">{t("jobs.recoveredFailed")}</p>;
  if (!recovered?.length) return null;

  return (
    <section aria-label={t("jobs.recoveredTitle")} className="space-y-1 rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] px-3 py-2.5">
      <h3 className="font-medium text-tx-primary">{t("jobs.recoveredTitle")}</h3>
      <p className="leading-relaxed text-tx-muted">{t("jobs.recoveredScope")}</p>
      <ul className="space-y-1">
        {recovered.map((job) => (
          <RecoveredJobRow
            key={job.jobId}
            job={job}
            locale={locale}
            expanded={selected === job.jobId}
            onToggle={() => setSelected(selected === job.jobId ? null : job.jobId)}
          />
        ))}
      </ul>
    </section>
  );
}

function RecoveredJobRow({ job, locale, expanded, onToggle }: {
  job: BashJobRecovered;
  locale: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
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
