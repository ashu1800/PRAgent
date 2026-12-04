import React, { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { MarkdownRenderer } from "@/components/chat/MarkdownRenderer";
import { formatTimelinePeriod, newTimelineId, savedPeriod } from "@/lib/timeline";
import type {
  TimelineAnnotation,
  TimelineAnnotationTarget,
  TimelineView,
} from "@/types/ipc";

export interface AnnotationDraft {
  open: boolean;
  text: string;
  id: string | null;
  busy: boolean;
  messageKey: "tl.annotationSaved" | "tl.annotationNotifyFailed" | "tl.annotationSaveFailed" | null;
}

export const EMPTY_ANNOTATION_DRAFT: AnnotationDraft = {
  open: false,
  text: "",
  id: null,
  busy: false,
  messageKey: null,
};

const CONTROL_STATUS_STYLE: Record<
  string,
  {
    labelKey:
      | "tl.controlApplied"
      | "tl.taskCompleted"
      | "tl.controlUnavailable"
      | "tl.controlAnswered"
      | "tl.controlSuperseded"
      | "tl.controlWaiting"
      | "tl.controlDeliveryUnknown";
    cls: string;
  }
> = {
  applied: { labelKey: "tl.controlApplied", cls: "bg-success-bg text-success" },
  completed: { labelKey: "tl.taskCompleted", cls: "bg-success-bg text-success" },
  unavailable: { labelKey: "tl.controlUnavailable", cls: "bg-warning-bg text-warning" },
  answered: { labelKey: "tl.controlAnswered", cls: "bg-warning-bg text-warning" },
  superseded: { labelKey: "tl.controlSuperseded", cls: "bg-surface text-tx-muted" },
  waiting: { labelKey: "tl.controlWaiting", cls: "bg-accent-subtle text-accent" },
  unknown: { labelKey: "tl.controlDeliveryUnknown", cls: "bg-warning-bg text-warning" },
};

function resolveBadge(ann: TimelineAnnotation) {
  if (ann.control) {
    const key =
      ann.control.outcome?.status ??
      (ann.control.delivery === "unknown" ? "unknown" : "waiting");
    return CONTROL_STATUS_STYLE[key] ?? CONTROL_STATUS_STYLE.waiting;
  }
  return ann.reply === null
    ? { labelKey: "tl.annotationOpen" as const, cls: "bg-accent-subtle text-accent" }
    : { labelKey: "tl.annotationResolved" as const, cls: "bg-success-bg text-success" };
}

export const AnnotationsList: React.FC<{
  annotations: readonly TimelineAnnotation[];
  targetTitle?: (target: TimelineAnnotationTarget) => React.ReactNode;
}> = ({ annotations, targetTitle }) => {
  const { locale, t } = useI18n();

  return (
    <section className="space-y-2">
      <h4 className="text-[11.5px] font-semibold text-tx-primary">
        {t("tl.annotations")}{" "}
        <span className="font-mono text-[11px] font-normal text-tx-muted">
          {annotations.length}
        </span>
      </h4>

      {annotations.length === 0 ? (
        <p className="text-[11px] text-tx-muted">{t("tl.emptyAnnotations")}</p>
      ) : (
        <ol className="space-y-2">
          {annotations.map((ann) => {
            const badge = resolveBadge(ann);
            return (
              <li
                key={ann.id}
                className="rounded-xl border border-bd-subtle bg-surface/60 p-2.5 space-y-1.5"
              >
                {targetTitle && (
                  <div className="text-[10.5px] font-medium text-tx-muted">
                    {targetTitle(ann.target)}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="font-semibold text-tx-primary">
                    {t(ann.control ? "tl.controlRequest" : "tl.annotationUser")}
                  </span>
                  <time
                    dateTime={new Date(ann.createdAt).toISOString()}
                    className="text-[10px] text-tx-muted"
                  >
                    {new Date(ann.createdAt).toLocaleString(locale)}
                  </time>
                  <span className={`ml-auto rounded-full px-1.5 py-0.5 text-[10px] ${badge.cls}`}>
                    {t(badge.labelKey)}
                  </span>
                </div>
                <div className="text-[11.5px] text-tx-primary">
                  <MarkdownRenderer content={ann.text} />
                </div>
                {ann.reply && (
                  <div className="mt-1.5 rounded-lg border-l-2 border-accent/50 bg-elevated/70 px-2.5 py-1.5 space-y-1">
                    <div className="flex items-center gap-1.5 text-[10.5px]">
                      <span className="font-semibold text-accent">{t("tl.annotationAgent")}</span>
                      <time
                        dateTime={new Date(ann.reply.createdAt).toISOString()}
                        className="text-[10px] text-tx-muted"
                      >
                        {new Date(ann.reply.createdAt).toLocaleString(locale)}
                      </time>
                    </div>
                    <div className="text-[11.5px] text-tx-secondary">
                      <MarkdownRenderer content={ann.reply.text} />
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
};

export const AnnotationEditor: React.FC<{
  target: TimelineAnnotationTarget;
  draft: AnnotationDraft;
  onUpdateDraft: (patch: Partial<AnnotationDraft>) => void;
  onSave: (id: string, target: TimelineAnnotationTarget, text: string) => Promise<{ notified: boolean }>;
}> = ({ target, draft, onUpdateDraft, onSave }) => {
  const { t } = useI18n();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const sendingRef = useRef(false);
  const targetKey =
    target.kind === "report"
      ? `report:${target.report}`
      : target.kind === "tree"
        ? `tree:${target.tree}`
        : `task:${target.tree}:${target.task}`;

  useEffect(() => {
    sendingRef.current = false;
  }, [targetKey]);

  useEffect(() => {
    if (draft.open) inputRef.current?.focus();
  }, [draft.open]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (sendingRef.current || draft.busy || !draft.text.trim()) return;
    sendingRef.current = true;
    const id = draft.id ?? newTimelineId("note");
    onUpdateDraft({ id, busy: true, messageKey: null });
    try {
      const res = await onSave(id, target, draft.text.trim());
      onUpdateDraft({
        ...EMPTY_ANNOTATION_DRAFT,
        messageKey: res.notified ? "tl.annotationSaved" : "tl.annotationNotifyFailed",
      });
    } catch {
      onUpdateDraft({ busy: false, messageKey: "tl.annotationSaveFailed" });
    } finally {
      sendingRef.current = false;
    }
  };

  return (
    <div className="space-y-1.5">
      {draft.open && (
        <form onSubmit={(e) => void submit(e)} className="space-y-2 rounded-xl border border-bd-strong bg-elevated p-2.5">
          <div className="text-[11px] font-medium text-tx-secondary">{t("tl.addAnnotation")}</div>
          <textarea
            ref={inputRef}
            aria-label={t("tl.addAnnotation")}
            value={draft.text}
            maxLength={4000}
            rows={3}
            disabled={draft.busy}
            placeholder={t("tl.annotationPlaceholder")}
            onChange={(e) =>
              onUpdateDraft({ text: e.target.value, id: null, messageKey: null })
            }
            className="w-full resize-y rounded-lg border border-bd-subtle bg-composer px-2.5 py-1.5 text-[11.5px] text-tx-primary placeholder:text-tx-muted focus:border-accent focus-visible:outline-none"
          />
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-[10px] text-tx-muted tabular-nums">
              {draft.text.length} / 4,000
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={draft.busy}
                onClick={() => onUpdateDraft(EMPTY_ANNOTATION_DRAFT)}
                className="rounded-lg px-2.5 py-1 text-[11px] text-tx-secondary hover:bg-hover cursor-pointer"
              >
                {t("tl.cancelAnnotation")}
              </button>
              <button
                type="submit"
                disabled={draft.busy || !draft.text.trim()}
                className="rounded-lg bg-accent px-2.5 py-1 text-[11px] font-medium text-accent-fg hover:opacity-90 disabled:opacity-45 cursor-pointer"
              >
                {t("tl.saveAnnotation")}
              </button>
            </div>
          </div>
        </form>
      )}
      {draft.messageKey && (
        <p
          role={draft.messageKey === "tl.annotationSaveFailed" ? "alert" : "status"}
          className={`text-[11px] ${
            draft.messageKey === "tl.annotationSaveFailed" ? "text-danger" : "text-tx-muted"
          }`}
        >
          {t(draft.messageKey)}
        </p>
      )}
    </div>
  );
};

export const DiscussionHistory: React.FC<{
  view: TimelineView;
  open: boolean;
  onToggle: (open: boolean) => void;
}> = ({ view, open, onToggle }) => {
  const { locale, t } = useI18n();
  const [localOpen, setLocalOpen] = useState(open);
  useEffect(() => setLocalOpen(open), [open]);

  if (view.annotations.length === 0) return null;

  const sorted = [...view.annotations].sort((a, b) => b.createdAt - a.createdAt);

  return (
    <div className="mt-3 rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] px-3 py-2">
      <button
        type="button"
        aria-expanded={localOpen}
        onClick={() => {
          const next = !localOpen;
          setLocalOpen(next);
          onToggle(next);
        }}
        className="flex w-full items-center justify-between gap-2 text-[11.5px] font-medium text-tx-primary cursor-pointer"
      >
        <span className="flex items-center gap-1.5">
          {localOpen ? (
            <ChevronDown className="h-3.5 w-3.5 text-tx-muted" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-tx-muted" />
          )}
          <span>{t("tl.discussionHistory")}</span>
        </span>
        <span className="rounded-full bg-surface px-1.5 py-0.5 font-mono text-[10px] text-tx-muted">
          {view.annotations.length}
        </span>
      </button>

      {localOpen && (
        <div className="mt-2.5 pt-2 border-t border-bd-subtle">
          <AnnotationsList
            annotations={sorted}
            targetTitle={(target) => {
              if (target.kind === "report") {
                const rep = view.reports.find((r) => r.id === target.report);
                if (!rep) return t("tl.detailUnavailable");
                return `${t("tl.levelSummary", {
                  level: rep.level + 1,
                  period: formatTimelinePeriod(savedPeriod(rep) ?? rep.end - rep.start),
                })}: ${new Date(rep.start).toLocaleString(locale)} – ${new Date(rep.end).toLocaleString(locale)}`;
              }
              const tr = view.trees.find((item) => item.id === target.tree);
              if (target.kind === "tree") {
                return `${t("tl.tasks")}: ${tr?.title ?? t("tl.detailUnavailable")}`;
              }
              const tk = tr?.tasks.find((item) => item.id === target.task);
              const taskLabel = tk?.title ?? t("tl.detailUnavailable");
              return tr?.title ? `${tr.title} · ${taskLabel}` : taskLabel;
            }}
          />
        </div>
      )}
    </div>
  );
};
