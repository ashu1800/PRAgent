import React, { useState } from "react";
import { ArrowLeft, ChevronRight, HelpCircle } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { Collapse } from "@/components/ui/Collapse";
import { taskReminderKey } from "@/lib/taskReminders";
import { Tooltip } from "@/components/ui/Tooltip";
import { MarkdownRenderer } from "@/components/chat/MarkdownRenderer";
import { TaskEvidenceSection } from "@/components/workbench/TaskEvidenceSection";
import { useSessionStore } from "@/stores/useSessionStore";
import { formatProgress, formatWeight, measureAll } from "@/lib/timeline";
import type {
  TimelineAnnotationTarget,
  TimelineControlAction,
  TimelinePriority,
  TimelineView,
} from "@/types/ipc";
import {
  AnnotationEditor,
  AnnotationsList,
  EMPTY_ANNOTATION_DRAFT,
  type AnnotationDraft,
} from "./AnnotationsSection";
import { TaskActionsBar, type PlaybackState } from "./TaskActionsBar";
import { STATUS_TAG_CLASS } from "./TaskTreeView";

interface TaskDetailViewProps {
  view: TimelineView;
  treeId: string;
  taskId: string;
  decimals: 0 | 1 | 2 | 3;
  playback: PlaybackState;
  draft: AnnotationDraft;
  onUpdateDraft: (patch: Partial<AnnotationDraft>) => void;
  onBack: () => void;
  onControl: (action: TimelineControlAction, treeId: string, taskId?: string) => Promise<void>;
  onSetPriority: (treeId: string, taskId: string, priority: TimelinePriority | null) => Promise<void>;
  onAnnotate: (
    id: string,
    target: TimelineAnnotationTarget,
    text: string
  ) => Promise<{ notified: boolean }>;
}

export const TaskDetailView: React.FC<TaskDetailViewProps> = ({
  view,
  treeId,
  taskId,
  decimals,
  playback,
  draft,
  onUpdateDraft,
  onBack,
  onControl,
  onSetPriority,
  onAnnotate,
}) => {
  const { locale, t } = useI18n();
  const [historyOpen, setHistoryOpen] = useState(false);
  const sessionId = useSessionStore((state) => state.current?.sessionId);
  const branchLeaf = useSessionStore((state) => state.current?.activeLeafId);

  const tree = view.trees.find((tr) => tr.id === treeId);
  const task = tree?.tasks.find((tk) => tk.id === taskId);

  if (!tree || !task) {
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
        <p className="text-[11.5px] text-tx-muted">{t("tl.detailUnavailable")}</p>
      </div>
    );
  }

  const measure = measureAll(tree.tasks).get(task.id);
  const status = measure?.status ?? task.status;
  const progress = measure?.progress ?? 0;
  const isGroup = tree.tasks.some((c) => c.parent === task.id && c.status !== "retired");
  const taskAnnotations = view.annotations.filter(
    (ann) =>
      ann.target.kind === "task" && ann.target.tree === tree.id && ann.target.task === task.id
  );

  return (
    <article
      tabIndex={-1}
      data-task-reminder={taskReminderKey({ kind: "timeline", treeId, taskId, createdAt: task.createdAt })}
      className="flex min-w-0 flex-col gap-3 @min-[760px]:rounded-[var(--ui-radius-card)] @min-[760px]:border @min-[760px]:border-[var(--ui-border-card)] @min-[760px]:bg-[var(--ui-bg-card)] @min-[760px]:p-5"
    >
      <header className="flex items-center gap-2 border-b border-bd-subtle pb-2">
        <Tooltip content={t("tl.back")} side="bottom">
          <button
            type="button"
            onClick={onBack}
            aria-label={t("tl.back")}
            className="flex h-6 shrink-0 items-center gap-1 rounded-lg px-1.5 text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer @min-[760px]:w-6 @min-[760px]:justify-center @min-[760px]:px-0"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span className="text-[11.5px] @min-[760px]:hidden">{t("tl.back")}</span>
          </button>
        </Tooltip>
        <h3 className="min-w-0 flex-1 truncate text-[13px] font-semibold text-tx-primary @min-[760px]:text-[15px]">
          {task.title}
        </h3>
        <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_TAG_CLASS[status]}`}>
          {t(`tl.status.${status}` as const)}
        </span>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto space-y-3 pr-0.5">
        <div className="text-[11px] font-medium text-tx-muted">{tree.title}</div>

        {task.description && (
          <div className="text-[11.5px] text-tx-secondary">
            <MarkdownRenderer content={task.description} />
          </div>
        )}
        {task.note && (
          <div className="rounded-xl border border-bd-subtle bg-surface/60 px-2.5 py-2 text-[11.5px] text-tx-primary">
            <MarkdownRenderer content={task.note} />
          </div>
        )}

        <dl className="grid grid-cols-2 gap-2 rounded-xl border border-bd-subtle bg-surface/50 p-2.5 text-[11px]">
          <div>
            <dt className="text-tx-muted">{t("tl.progress")}</dt>
            <dd className="mt-0.5 font-mono font-semibold text-tx-primary tabular-nums">
              {formatProgress(progress, decimals)}%
            </dd>
          </div>
          <div>
            <dt className="inline-flex items-center gap-1 text-tx-muted">
              <span>{t("tl.durationWeight")}</span>
              <Tooltip content={t("tl.weightHint")}>
                <span tabIndex={0} aria-label={t("tl.weightHint")} className="inline-flex cursor-help rounded focus-visible:outline-2 focus-visible:outline-accent">
                  <HelpCircle className="h-3 w-3" />
                </span>
              </Tooltip>
            </dt>
            <dd className="mt-0.5 font-mono font-semibold text-tx-primary tabular-nums">
              {formatWeight(task.timeShare)}
            </dd>
          </div>
          {!isGroup && (
            <div className="col-span-2">
              <dt className="text-tx-muted">{t("tl.completedUnits")}</dt>
              <dd className="mt-0.5 font-mono font-semibold text-tx-primary tabular-nums">
                {task.done[0]} / {task.done[1]}
              </dd>
            </div>
          )}
        </dl>

        {task.details && (
          <div className="rounded-xl border border-bd-subtle bg-elevated/40 p-2.5 text-[11.5px] text-tx-primary">
            <MarkdownRenderer content={task.details} />
          </div>
        )}

        <AnnotationsList annotations={taskAnnotations} />

        {sessionId && (
          <TaskEvidenceSection key={JSON.stringify([sessionId, branchLeaf, tree.id, task.id])}
            sessionId={sessionId} target={{ kind: "timeline", treeId: tree.id, taskId: task.id }} />
        )}

        {/* Change history */}
        <div className="rounded-xl border border-bd-subtle bg-surface/40 px-2.5 py-2">
          <button
            type="button"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen((v) => !v)}
            className="flex w-full items-center justify-between text-[11.5px] font-medium text-tx-primary cursor-pointer"
          >
            <span className="flex items-center gap-1.5">
              <ChevronRight className={`h-3.5 w-3.5 text-tx-muted transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${historyOpen ? "rotate-90" : ""}`} />
              <span>{t("tl.taskHistory")}</span>
            </span>
            <span className="rounded-full bg-surface px-1.5 py-0.5 font-mono text-[11px] text-tx-muted">
              {task.history.length}
            </span>
          </button>

          <Collapse open={historyOpen}>
            <div className="mt-2 pt-2 border-t border-bd-subtle">
              {task.history.length === 0 ? (
                <p className="text-[11px] text-tx-muted">{t("tl.emptyTaskHistory")}</p>
              ) : (
                <ol className="space-y-2">
                  {[...task.history].reverse().map((rev, idx) => (
                    <li
                      key={`${rev.at}-${idx}`}
                      className="rounded-lg border border-bd-subtle bg-elevated/50 p-2 space-y-1 text-[11px]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <time
                          dateTime={new Date(rev.at).toISOString()}
                          className="text-[11px] text-tx-muted"
                        >
                          {new Date(rev.at).toLocaleString(locale)}
                        </time>
                        <span
                          className={`rounded-full px-1.5 py-0.5 text-[11px] ${STATUS_TAG_CLASS[rev.status]}`}
                        >
                          {t(`tl.status.${rev.status}` as const)}
                        </span>
                      </div>
                      {rev.title !== task.title && (
                        <div className="font-medium text-tx-primary">{rev.title}</div>
                      )}
                      <div className="flex items-center gap-3 font-mono text-[11px] text-tx-secondary tabular-nums">
                        <span>
                          {rev.previousProgress !== null &&
                          formatProgress(rev.previousProgress, decimals) !==
                            formatProgress(rev.progress, decimals)
                            ? `${formatProgress(rev.previousProgress, decimals)}% → `
                            : ""}
                          {formatProgress(rev.progress, decimals)}%
                        </span>
                        <span className="text-tx-muted">
                          {t("tl.durationWeight")}: {formatWeight(rev.weight)}
                        </span>
                      </div>
                      {rev.note && (
                        <div className="text-tx-secondary">
                          <MarkdownRenderer content={rev.note} />
                        </div>
                      )}
                      {rev.details && (
                        <div className="text-tx-muted">
                          <MarkdownRenderer content={rev.details} />
                        </div>
                      )}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </Collapse>
        </div>
      </div>

      <footer className="border-t border-bd-subtle pt-2 space-y-2">
        <AnnotationEditor
          target={{ kind: "task", tree: tree.id, task: task.id }}
          draft={draft ?? EMPTY_ANNOTATION_DRAFT}
          onUpdateDraft={onUpdateDraft}
          onSave={onAnnotate}
        />
        <TaskActionsBar
          tree={tree}
          task={task}
          status={status}
          playback={playback}
          onControl={onControl}
          onSetPriority={(p) => onSetPriority(tree.id, task.id, p)}
          annotationOpen={draft?.open ?? false}
          onToggleAnnotate={() => onUpdateDraft({ open: !(draft?.open ?? false) })}
        />
      </footer>
    </article>
  );
};
