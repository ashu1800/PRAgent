import { useEffect, useId, useState } from "react";
import { ChevronRight, FileDiff, ReceiptText, ShieldCheck, Terminal } from "lucide-react";
import { DiffView } from "@/components/tools/DiffView";
import { Collapse } from "@/components/ui/Collapse";
import { useI18n, type I18nKey } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import type { TaskEvidence, TaskEvidenceEdit, TaskEvidenceTarget, TaskEvidenceVerification } from "@/types/ipc";
import { TaskArtifacts } from "./TaskArtifacts";

export function TaskEvidenceSection({ sessionId, target }: {
  sessionId: string;
  target: TaskEvidenceTarget;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();

  return (
    <section aria-label={t("taskEvidence.title")} className="min-w-0 rounded-lg border border-bd-subtle bg-surface/65">
      <button type="button" aria-expanded={expanded} aria-controls={panelId}
        onClick={() => setExpanded((previous) => !previous)}
        className="flex min-h-8 w-full items-center gap-1.5 rounded-lg px-2 text-left text-xs font-medium text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent cursor-pointer">
        <ChevronRight aria-hidden="true" className={`size-3.5 shrink-0 transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${expanded ? "rotate-90" : ""}`} />
        <ReceiptText aria-hidden="true" className="size-3.5 shrink-0" />
        {t("taskEvidence.title")}
      </button>
      <Collapse open={expanded}>
        <div id={panelId}>
          <TaskEvidenceContent sessionId={sessionId} target={target} />
        </div>
      </Collapse>
    </section>
  );
}

function TaskEvidenceContent({ sessionId, target }: { sessionId: string; target: TaskEvidenceTarget }) {
  const { t } = useI18n();
  const [evidence, setEvidence] = useState<TaskEvidence | null>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState<string>();
  const kind = target.kind;
  const taskId = target.taskId;
  const treeId = kind === "timeline" ? target.treeId : undefined;

  useEffect(() => {
    let stale = false;
    setEvidence(undefined);
    setError(false);
    setSelected(undefined);
    void api.taskGetEvidence(sessionId, kind === "timeline" && treeId !== undefined
      ? { kind, treeId, taskId }
      : { kind: "team", taskId }).then(
      (result) => { if (!stale) setEvidence(result); },
      () => { if (!stale) setError(true); },
    );
    return () => { stale = true; };
  }, [sessionId, kind, taskId, treeId, attempt]);

  const rowClass = "flex min-h-8 w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent cursor-pointer";
  const renderDiffs = (kind: "diffs" | "net" | "observed", edits?: TaskEvidenceEdit[]) => !edits?.length ? null : (
    <section aria-label={t(`taskEvidence.${kind}`)} className="space-y-1">
      <h4 className="flex items-center gap-1.5 font-medium text-tx-secondary"><FileDiff aria-hidden="true" className="size-3.5" />{t(`taskEvidence.${kind}`)}</h4>
      {kind === "observed" && <p className="leading-relaxed text-tx-muted">{t("taskEvidence.observedScope")}</p>}
      {edits.map((edit) => {
        const rowKey = `${kind}:${edit.id}`;
        return (
          <div key={rowKey} className="min-w-0 overflow-hidden rounded-md border border-bd-subtle">
            <button type="button" aria-expanded={selected === rowKey} className={rowClass} onClick={() => setSelected(selected === rowKey ? undefined : rowKey)}>
              <ChevronRight aria-hidden="true" className={`size-3.5 shrink-0 transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${selected === rowKey ? "rotate-90" : ""}`} />
              <code className="min-w-0 flex-1 break-all">{edit.path}</code>
              <span className="shrink-0 font-mono tabular-nums"><span className="text-success">+{edit.addedLines}</span> <span className="text-danger">−{edit.removedLines}</span></span>
            </button>
            <Collapse open={selected === rowKey}>
              <div className="border-t border-bd-subtle">
                {kind === "diffs" && <p className="px-2 py-1 font-mono text-[11px] text-tx-muted">{edit.tool}{edit.truncated ? ` · ${t("taskEvidence.partial")}` : ""}</p>}
                {kind !== "diffs" && edit.truncated && <p className="px-2 py-1 text-tx-muted">{t("taskEvidence.partial")}</p>}
                {edit.tool === "removed" ? (
                  <p className="px-2 py-1 text-tx-muted">{t("taskEvidence.observedRemoved")}</p>
                ) : kind !== "diffs" && edit.hunks.length === 0 ? (
                  <p className="px-2 py-1 text-tx-muted">{t("taskEvidence.netNoText")}</p>
                ) : (
                  <DiffView hunks={edit.hunks} maxHeightClass="max-h-52" />
                )}
              </div>
            </Collapse>
          </div>
        );
      })}
    </section>
  );

  const renderVerifications = (items?: TaskEvidenceVerification[]) => !items?.length ? null : (
    <section aria-label={t("taskEvidence.verification")} className="space-y-1">
      <h4 className="flex items-center gap-1.5 font-medium text-tx-secondary"><ShieldCheck aria-hidden="true" className="size-3.5" />{t("taskEvidence.verification")}</h4>
      {items.map((verification) => {
        const rowKey = `verification:${verification.id}`;
        const status = verification.status === "passed" ? "taskEvidence.verificationPassed"
          : verification.status === "failed" ? "taskEvidence.verificationFailed" : "taskEvidence.verificationUnverified";
        const tone = verification.status === "passed" ? "text-success" : verification.status === "failed" ? "text-danger" : "text-tx-muted";
        const measured = verification.source === "command";
        const sourceLabel = measured
          ? (verification.exitCode === undefined
            ? t("taskEvidence.verificationCommandNoExit")
            : t("taskEvidence.verificationCommandExit", { code: verification.exitCode }))
          : t("taskEvidence.verificationSourceModel");
        const pane = (label: I18nKey, text?: string) => (
          <div className="space-y-0.5">
            <div className="text-tx-muted">{t(label)}</div>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-code px-2 py-1 font-mono text-[11px] leading-5">{text || t("taskEvidence.notRun")}</pre>
          </div>
        );
        return (
          <div key={rowKey} className="min-w-0 overflow-hidden rounded-md border border-bd-subtle">
            <button type="button" aria-expanded={selected === rowKey} className={rowClass} onClick={() => setSelected(selected === rowKey ? undefined : rowKey)}>
              <ChevronRight aria-hidden="true" className={`size-3.5 shrink-0 transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${selected === rowKey ? "rotate-90" : ""}`} />
              <span className={`${tone} shrink-0 font-medium`}>{t(status)}</span>
              <span className="shrink-0 text-tx-secondary">{sourceLabel}</span>
              <span className="min-w-0 flex-1 break-words">{verification.summary}</span>
            </button>
            <Collapse open={selected === rowKey}>
              <div className="space-y-1.5 border-t border-bd-subtle px-2 py-1.5">
                <p className="leading-relaxed text-tx-muted">{t(measured ? "taskEvidence.verificationCommandNote" : "taskEvidence.verificationModelNote")}</p>
                {pane("taskEvidence.reproduce", verification.reproduce)}
                {pane("taskEvidence.before", verification.before)}
                {pane("taskEvidence.after", verification.after)}
                {verification.truncated && <p className="text-tx-muted">{t("taskEvidence.partial")}</p>}
              </div>
            </Collapse>
          </div>
        );
      })}
    </section>
  );

  return (
    <div className="space-y-2 border-t border-bd-subtle px-2 py-2 text-xs">
      <TaskArtifacts sessionId={sessionId} target={target} />
      {error ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-danger">{t("taskEvidence.loadError")}</p>
          <button type="button" onClick={() => { setError(false); setAttempt(attempt + 1); }} className="rounded px-2 py-1 text-accent hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent">{t("taskEvidence.retry")}</button>
        </div>
      ) : evidence === undefined ? (
        <div role="status" aria-busy="true" className="space-y-1.5 py-1">
          <span className="sr-only">{t("taskEvidence.loading")}</span>
          <div className="pragent-skeleton h-4 w-2/3" />
          <div className="pragent-skeleton h-7 w-full" />
          <div className="pragent-skeleton h-7 w-5/6" />
        </div>
      ) : evidence === null ? (
        <>
          <p className="text-tx-muted">{t("taskEvidence.noLink")}</p>
          <p className="text-tx-secondary">{t("taskEvidence.noTests")}</p>
        </>
      ) : (
        <>
          <p className="leading-relaxed text-tx-muted">{t("taskEvidence.scope")}</p>
          {evidence.sourceAgent && <p className="break-words text-tx-secondary">{t("taskEvidence.source", { agent: evidence.sourceAgent })}</p>}
          {evidence.truncated && <p className="text-tx-muted">{t("taskEvidence.limited")}</p>}
          {!evidence.commands.some((command) => command.isTest) && !evidence.truncated && !evidence.verifications?.length && <p className="text-tx-secondary">{t("taskEvidence.noTests")}</p>}
          {renderVerifications(evidence.verifications)}
          {renderDiffs("net", evidence.netChanges)}
          {evidence.unverifiedEdits && <p className="leading-relaxed text-tx-muted">{t("taskEvidence.unverified")}</p>}
          {renderDiffs("diffs", evidence.edits)}
          {renderDiffs("observed", evidence.observedChanges)}
          {evidence.limitedObservations && <p className="leading-relaxed text-tx-muted">{t("taskEvidence.observedLimited")}</p>}
          {evidence.commands.length > 0 && (
            <div className="space-y-1">
              <h4 className="flex items-center gap-1.5 font-medium text-tx-secondary"><Terminal aria-hidden="true" className="size-3.5" />{t("turn.commands")}</h4>
              {evidence.commands.map((command) => {
                const rowKey = `shell:${command.id}`;
                const outcome = command.outcome === "notRecorded" ? "taskEvidence.notRecorded"
                  : command.isTest ? (command.outcome === "succeeded" ? "taskEvidence.testPassed" : "taskEvidence.testFailed")
                  : (command.outcome === "succeeded" ? "taskEvidence.commandSucceeded" : "taskEvidence.commandFailed");
                const tone = command.outcome === "succeeded" ? "text-success" : command.outcome === "failed" ? "text-danger" : "text-tx-muted";
                const run = command.verificationRun;
                const runStatusLabel = run && (run.status === "passed" ? t("taskEvidence.verificationRun.status.passed")
                  : run.status === "failed" ? t("taskEvidence.verificationRun.status.failed")
                  : t("taskEvidence.verificationRun.status.unverified"));
                const runActionLabel = run && (run.action === "repair" ? t("taskEvidence.verificationRun.action.repair")
                  : run.action === "stop" ? t("taskEvidence.verificationRun.action.stop")
                  : run.action === "verified" ? t("taskEvidence.verificationRun.action.verified")
                  : t("taskEvidence.verificationRun.action.unverified"));
                const runTone = run?.status === "passed" ? "text-success" : run?.status === "failed" ? "text-danger" : "text-tx-muted";
                return (
                  <div key={rowKey} className="min-w-0 overflow-hidden rounded-md border border-bd-subtle">
                    <button type="button" aria-expanded={selected === rowKey} className={rowClass} onClick={() => setSelected(selected === rowKey ? undefined : rowKey)}>
                      <ChevronRight aria-hidden="true" className={`size-3.5 shrink-0 transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${selected === rowKey ? "rotate-90" : ""}`} />
                      <code className="min-w-0 flex-1 break-all">{command.command}</code>
                      <span className={`${tone}${command.isTest ? " font-medium" : ""}`}>{t(outcome)}{command.exitCode === null ? "" : ` · ${t("turn.exitCode", { code: command.exitCode })}`}</span>
                      {run && (
                        <span className="flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 pl-5 text-[11px] text-tx-secondary">
                          <span>{t("taskEvidence.verificationRunAttempt", { attempt: run.attempt })}</span>
                          <span className={runTone}>{runStatusLabel}</span>
                          <span>{runActionLabel}</span>
                        </span>
                      )}
                    </button>
                    <Collapse open={selected === rowKey}>
                      <div className="border-t border-bd-subtle bg-code px-2 py-1.5">
                        {run && (
                          <div className="mb-1 space-y-0.5 text-tx-secondary">
                            <p>{t("taskEvidence.verificationRunDetail", { attempt: run.attempt, status: runStatusLabel ?? "", action: runActionLabel ?? "" })}</p>
                            {run.action === "stop" && <p className="text-tx-muted">{t("taskEvidence.verificationRunStopNote")}</p>}
                          </div>
                        )}
                        <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-5">{command.output || t("taskEvidence.noOutput")}</pre>
                        {command.truncated && <p className="text-tx-muted">{t("taskEvidence.partial")}</p>}
                      </div>
                    </Collapse>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
