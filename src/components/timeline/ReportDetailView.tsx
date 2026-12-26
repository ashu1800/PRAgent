import React, { useEffect, useState } from "react";
import { ArrowLeft, ChevronRight, MessageSquarePlus } from "lucide-react";
import { Collapse } from "@/components/ui/Collapse";
import { useI18n } from "@/lib/i18n";
import { Tooltip } from "@/components/ui/Tooltip";
import { formatTimelineDuration, formatTimelinePeriod, savedPeriod } from "@/lib/timeline";
import type { TimelineAnnotationTarget, TimelineView } from "@/types/ipc";
import {
  AnnotationEditor,
  AnnotationsList,
  EMPTY_ANNOTATION_DRAFT,
  type AnnotationDraft,
} from "./AnnotationsSection";

interface ReportDetailViewProps {
  view: TimelineView;
  reportId: string;
  draft: AnnotationDraft;
  onUpdateDraft: (patch: Partial<AnnotationDraft>) => void;
  onBack: () => void;
  onOpenReport: (reportId: string) => void;
  onAnnotate: (
    id: string,
    target: TimelineAnnotationTarget,
    text: string
  ) => Promise<{ notified: boolean }>;
}

export const ReportDetailView: React.FC<ReportDetailViewProps> = ({
  view,
  reportId,
  draft,
  onUpdateDraft,
  onBack,
  onOpenReport,
  onAnnotate,
}) => {
  const { locale, t } = useI18n();
  const [childrenOpen, setChildrenOpen] = useState(false);

  useEffect(() => {
    setChildrenOpen(false);
  }, [reportId]);

  const report = view.reports.find((r) => r.id === reportId);
  if (!report) {
    return (
      <div className="space-y-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>{t("tl.back")}</span>
        </button>
        <p className="text-[11.5px] text-tx-muted">{t("tl.selectReport")}</p>
      </div>
    );
  }

  const period = savedPeriod(report);
  const reportAnnotations = view.annotations.filter(
    (a) => a.target.kind === "report" && a.target.report === report.id
  );

  return (
    <article className="flex h-full flex-col space-y-3">
      <header className="flex items-center gap-2 border-b border-bd-subtle pb-2">
        <Tooltip content={t("tl.back")} side="bottom">
          <button
            type="button"
            onClick={onBack}
            aria-label={t("tl.back")}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
        <h3 className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-tx-primary">
          {t("tl.rollup")} · {t("tl.level")} {report.level + 1}
        </h3>
        <span className="shrink-0 font-mono text-[11px] text-tx-muted">
          {formatTimelineDuration(report.end - report.start)}
        </span>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto space-y-3 pr-0.5">
        <div className="text-[11px] text-tx-muted">
          {new Date(report.start).toLocaleString(locale)} –{" "}
          {new Date(report.end).toLocaleString(locale)}
        </div>

        <div className="text-[11px] text-tx-secondary">
          {report.toolCount} {t("tl.toolCalls")}
          {period !== undefined && ` · ${t("tl.savedPeriod")}: ${formatTimelinePeriod(period)}`}
          {report.workMs !== undefined &&
            report.workMs !== period &&
            ` · ${t("tl.coveredWork")}: ${formatTimelineDuration(report.workMs)}`}
        </div>

        {(
          [
            { key: "progress", titleKey: "tl.reportProgress" },
            { key: "uncertainties", titleKey: "tl.uncertainties" },
            { key: "userActions", titleKey: "tl.userActions" },
          ] as const
        ).map(({ key, titleKey }) =>
          report.summary[key].length === 0 ? null : (
            <section
              key={key}
              className="rounded-xl border border-bd-subtle bg-surface/50 p-2.5 space-y-1.5"
            >
              <h4 className="text-[11.5px] font-semibold text-tx-primary">{t(titleKey)}</h4>
              <ul className="list-disc pl-4 space-y-1 text-[11.5px] text-tx-secondary">
                {report.summary[key].map((line, idx) => (
                  <li key={idx}>{line}</li>
                ))}
              </ul>
            </section>
          )
        )}

        {report.children.length > 0 && (
          <div className="rounded-xl border border-bd-subtle bg-surface/40 px-2.5 py-2">
            <button
              type="button"
              aria-expanded={childrenOpen}
              onClick={() => setChildrenOpen((v) => !v)}
              className="flex w-full items-center justify-between text-[11.5px] font-medium text-tx-primary cursor-pointer"
            >
              <span className="flex items-center gap-1.5">
                <ChevronRight
                  className={`h-3.5 w-3.5 text-tx-muted transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${
                    childrenOpen ? "rotate-90" : ""
                  }`}
                />
                <span>
                  {t("tl.children")} · {report.children.length}
                </span>
              </span>
            </button>

            <Collapse open={childrenOpen}>
              <div className="mt-2 space-y-1">
                {report.children.map((cid) => {
                  const child = view.reports.find((r) => r.id === cid);
                  if (!child) return null;
                  return (
                    <button
                      key={cid}
                      type="button"
                      onClick={() => onOpenReport(cid)}
                      className="flex w-full items-center gap-2 rounded-lg bg-elevated/60 px-2 py-1.5 text-left text-[11px] text-tx-primary transition-colors hover:bg-hover cursor-pointer"
                    >
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                      <span className="truncate">{child.summary.progress[0] || t("tl.reports")}</span>
                    </button>
                  );
                })}
              </div>
            </Collapse>
          </div>
        )}

        <AnnotationsList annotations={reportAnnotations} />
      </div>

      <footer className="border-t border-bd-subtle pt-2 space-y-2">
        <AnnotationEditor
          target={{ kind: "report", report: report.id }}
          draft={draft ?? EMPTY_ANNOTATION_DRAFT}
          onUpdateDraft={onUpdateDraft}
          onSave={onAnnotate}
        />
        <button
          type="button"
          aria-pressed={draft?.open ?? false}
          onClick={() => onUpdateDraft({ open: !(draft?.open ?? false) })}
          className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
            draft?.open
              ? "border-accent bg-accent-subtle text-accent"
              : "border-bd-subtle bg-surface text-tx-primary hover:bg-hover"
          }`}
        >
          <MessageSquarePlus className="h-3.5 w-3.5" />
          <span>{t("tl.addAnnotation")}</span>
        </button>
      </footer>
    </article>
  );
};
