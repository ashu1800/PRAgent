import { useEffect, useRef, useState, type FormEvent } from "react";
import { ExternalLink, FileDiff, GitPullRequest, RefreshCw } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import type { PullRequestCheckState, PullRequestLookup, PullRequestReview } from "@/types/ipc";

const statusTone: Record<PullRequestCheckState, string> = {
  passed: "bg-success-bg text-[color:color-mix(in_srgb,var(--ui-success)_88%,var(--ui-text-primary))]",
  failed: "bg-danger-bg text-danger",
  pending: "bg-warning-bg text-warning",
  cancelled: "bg-code text-tx-secondary",
  skipped: "bg-code text-tx-secondary",
  unreported: "bg-code text-tx-secondary",
};

const buttonClass = "inline-flex min-h-8 items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-50";

export function PullRequestPanel({ cwd }: { cwd: string }) {
  const { t } = useI18n();
  const [input, setInput] = useState("");
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<PullRequestLookup>();
  const reqSeqRef = useRef(0);

  useEffect(() => {
    reqSeqRef.current += 1;
    setResult(undefined);
    setPending(false);
  }, [cwd]);

  const lookup = async (value = input) => {
    if (pending) return;
    const text = value.trim();
    const number = text ? Number(text) : undefined;
    if (number !== undefined && (!/^\d{1,10}$/.test(text) || number < 1 || number > 2147483647)) {
      setResult({ status: "invalidNumber" });
      return;
    }
    const seq = ++reqSeqRef.current;
    setPending(true);
    try {
      const next = await api.workspacePullRequest(cwd, number);
      if (seq === reqSeqRef.current) setResult(next);
    } catch {
      if (seq === reqSeqRef.current) setResult({ status: "unavailable" });
    } finally {
      if (seq === reqSeqRef.current) setPending(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void lookup();
  };

  return (
    <section aria-label={t("pr.title")} className="min-h-0 flex-1 space-y-3 overflow-auto p-3 text-xs">
      <p className="leading-relaxed text-tx-secondary">{t("pr.scope")}</p>
      <form onSubmit={submit} className="space-y-1.5">
        <label htmlFor="workspace-pr-number" className="block font-medium text-tx-primary">{t("pr.number")}</label>
        <div className="flex flex-wrap gap-2">
          <input id="workspace-pr-number" value={input} onChange={(event) => { setInput(event.target.value); setResult(undefined); }}
            disabled={pending} inputMode="numeric" autoComplete="off" placeholder={t("pr.placeholder")}
            className="min-h-8 min-w-24 flex-1 rounded-md border border-bd-subtle bg-surface px-2 text-tx-primary placeholder:text-tx-muted focus-visible:ring-1 focus-visible:ring-accent" />
          <button type="submit" disabled={pending} className={`${buttonClass} border border-bd-strong bg-surface text-tx-primary hover:bg-hover`}>
            <RefreshCw aria-hidden="true" className={`size-3.5 ${pending ? "motion-safe:animate-spin" : ""}`} />{t(result?.status === "found" ? "pr.refresh" : "pr.lookup")}
          </button>
        </div>
      </form>
      {pending && !result && (
        <div role="status" aria-label={t("pr.loading")} className="space-y-2 py-1">
          <div className="pragent-skeleton h-4 w-2/3" />
          <div className="pragent-skeleton h-3 w-full" />
          <div className="pragent-skeleton h-3 w-4/5" />
        </div>
      )}
      {result?.status === "found" && (
        <div className={`transition-opacity duration-[var(--ui-dur-base)] ease-[var(--ui-ease-out)] ${pending ? "opacity-60" : "opacity-100"}`}>
          <Review review={result.review} />
        </div>
      )}
      {result?.status === "notFound" && (
        <p role="status" className="break-words text-tx-secondary">{result.branch
          ? t("pr.noBranchMatch", { branch: result.branch, repo: result.repository })
          : t("pr.noNumberMatch", { repo: result.repository })}</p>
      )}
      {result?.status === "ambiguous" && (
        <div className="space-y-1">
          <p role="status" className="break-words text-tx-secondary">{t("pr.ambiguous", { repo: result.repository })}</p>
          <div className="flex flex-wrap gap-1">
            {result.numbers.map((number) => (
              <button type="button" key={number} className={`${buttonClass} border border-bd-subtle font-mono text-tx-primary hover:bg-hover`}
                onClick={() => { setInput(String(number)); void lookup(String(number)); }}>#{number}</button>
            ))}
          </div>
        </div>
      )}
      {result && result.status !== "found" && result.status !== "notFound" && result.status !== "ambiguous" && (
        <p role="alert" className="break-words text-warning">{t(`pr.${result.status}`)}</p>
      )}
    </section>
  );
}

function Review({ review }: { review: PullRequestReview }) {
  const { t } = useI18n();
  const [linkError, setLinkError] = useState(false);
  const url = `https://github.com/${review.repository}/pull/${review.number}`;
  const open = async (suffix: "" | "/checks" | "/files") => {
    setLinkError(false);
    try { await openUrl(`${url}${suffix}`); } catch { setLinkError(true); }
  };
  const state = review.state === "MERGED" ? "pr.merged" : review.state === "CLOSED" ? "pr.closed"
    : review.state === "OPEN" ? (review.isDraft ? "pr.draft" : "pr.open") : "pr.unknownState";

  return (
    <div className="space-y-3">
      <div className="space-y-2 rounded-lg border border-bd-subtle bg-surface/60 p-2.5">
        <div className="flex flex-wrap items-center gap-2 text-tx-secondary">
          <GitPullRequest aria-hidden="true" className="size-4 shrink-0" />
          <span className="min-w-0 break-all font-mono">{review.repository} #{review.number}</span>
          <span className="rounded bg-elevated px-1.5 py-0.5 text-tx-primary">{t(state)}</span>
        </div>
        <h3 className="break-words text-sm font-medium text-tx-primary">{review.title}</h3>
        <p className="break-all text-tx-secondary" title={`${review.headRef} → ${review.baseRef}`}>
          <code>{review.headRef}</code> → <code>{review.baseRef}</code>
        </p>
        <p className="text-tx-secondary">{t("pr.head", { sha: review.headSha.slice(0, 12) })}</p>
        {review.localSha && review.localSha !== review.headSha && (
          <p className="leading-relaxed text-warning">{t("pr.differentHead", { sha: review.localSha.slice(0, 12) })}</p>
        )}
        <button type="button" className={`${buttonClass} border border-bd-subtle text-tx-primary hover:bg-hover`} onClick={() => void open("")}>
          <ExternalLink aria-hidden="true" className="size-3.5" />{t("pr.openOnGitHub")}
        </button>
      </div>

      <div className="space-y-2 rounded-lg border border-bd-subtle p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-medium text-tx-primary">{t("pr.checks")}</h4>
          <CheckBadge state={review.checksState} />
        </div>
        {review.checks.length > 0 && (
          <ul className="divide-y divide-bd-subtle">
            {review.checks.map((check, index) => (
              <li key={`${check.name}:${index}`} className="flex items-start justify-between gap-2 py-1.5">
                <span className="min-w-0 break-words text-tx-secondary">{check.name}</span>
                <CheckBadge state={check.state} detail={check.detail} />
              </li>
            ))}
          </ul>
        )}
        {review.moreChecks && <p className="text-tx-muted">{t("pr.moreChecks")}</p>}
        <button type="button" className={`${buttonClass} text-accent hover:bg-hover`} onClick={() => void open("/checks")}>
          <ExternalLink aria-hidden="true" className="size-3.5" />{t("pr.openChecks")}
        </button>
      </div>

      <div className="space-y-2 rounded-lg border border-bd-subtle p-2.5">
        <h4 className="flex items-center gap-1.5 font-medium text-tx-primary"><FileDiff aria-hidden="true" className="size-3.5" />{t("pr.files", { count: review.changedFiles })}</h4>
        {review.files.length > 0 && (
          <ul className="divide-y divide-bd-subtle">
            {review.files.map((file) => (
              <li key={file.path} className="flex items-start justify-between gap-2 py-1.5 font-mono" title={file.changeType}>
                <span className="min-w-0 break-all text-tx-secondary">{file.path}</span>
                <span className="shrink-0 tabular-nums"><span className="text-success">+{file.additions}</span> <span className="text-danger">−{file.deletions}</span></span>
              </li>
            ))}
          </ul>
        )}
        {review.moreFiles && <p className="text-tx-muted">{t("pr.moreFiles")}</p>}
        <button type="button" className={`${buttonClass} text-accent hover:bg-hover`} onClick={() => void open("/files")}>
          <ExternalLink aria-hidden="true" className="size-3.5" />{t("pr.openDiff")}
        </button>
      </div>
      {linkError && <p role="alert" className="text-warning">{t("pr.linkError")}</p>}
    </div>
  );
}

function CheckBadge({ state, detail }: { state: PullRequestCheckState; detail?: string }) {
  const { t } = useI18n();
  return <span title={detail} className={`shrink-0 rounded px-1.5 py-0.5 font-medium ${statusTone[state]}`}>{t(`pr.check.${state}`)}</span>;
}
