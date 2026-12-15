import React, { useEffect, useState } from "react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useTimelineUiStore } from "@/stores/useTimelineUiStore";
import { useConfigStore } from "@/stores/useConfigStore";
import type { TimelinePluginActions } from "@/stores/sessionTimelineActions";
import { useI18n } from "@/lib/i18n";
import { DEFAULT_REPORT_CADENCE } from "@/lib/timeline";
import {
  EMPTY_ANNOTATION_DRAFT,
  DiscussionHistory,
  type AnnotationDraft,
} from "./AnnotationsSection";
import { TaskTreeView } from "./TaskTreeView";
import { TaskDetailView } from "./TaskDetailView";
import { ReportsScheduleView, type ScheduleState } from "./ReportsScheduleView";
import { ReportDetailView } from "./ReportDetailView";

export const TimelinePanel: React.FC<{ hostApi: TimelinePluginActions }> = ({ hostApi }) => {
  const timelineView = useSessionStore((s) => s.current?.timelineView);
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const isRunning = useSessionStore((s) => s.isRunning);
  const timelineUi = useTimelineUiStore((s) => s.timelineUi);
  const setTimelineUi = useTimelineUiStore((s) => s.setTimelineUi);

  const tlSettings = useConfigStore((s) => s.bundle?.effectiveSettings.timeline);
  const { t } = useI18n();

  const [now, setNow] = useState(() => Date.now());
  const [drafts, setDrafts] = useState<Record<string, AnnotationDraft>>({});
  const [schedule, setSchedule] = useState<ScheduleState>({
    zoom: null,
    level: null,
    scrollMs: 0,
    anchor: null,
    historyReport: undefined,
  });

  useEffect(() => {
    setDrafts({});
    setSchedule({
      zoom: null,
      level: null,
      scrollMs: 0,
      anchor: null,
      historyReport: undefined,
    });
  }, [sessionId]);

  // The clock only matters while the panel is actually rendered; skip the idle timer otherwise.
  const timelineActive = Boolean(sessionId) && tlSettings?.enabled !== false;
  useEffect(() => {
    if (!timelineActive) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [timelineActive]);

  if (!timelineActive) return null;

  const view = timelineView ?? {
    trees: [],
    annotations: [],
    activeTreeId: null,
    reports: [],
    error: null,
  };

  const decimals = (tlSettings?.progressDecimals ?? 2) as 0 | 1 | 2 | 3;
  const segmented = tlSettings?.segmentedProgress ?? true;
  const cadence = {
    intervalMs: tlSettings?.intervalMs ?? DEFAULT_REPORT_CADENCE.intervalMs,
    rollupFactors: tlSettings?.rollupFactors ?? DEFAULT_REPORT_CADENCE.rollupFactors,
  };

  const playback = { annotations: view.annotations, trees: view.trees, now };
  const detail = timelineUi.detail;
  const draftKey = detail ? JSON.stringify(detail) : "";
  const activeDraft = drafts[draftKey] ?? EMPTY_ANNOTATION_DRAFT;
  const updateDraft = (patch: Partial<AnnotationDraft>) => {
    if (!draftKey) return;
    setDrafts((prev) => ({
      ...prev,
      [draftKey]: { ...EMPTY_ANNOTATION_DRAFT, ...prev[draftKey], ...patch },
    }));
  };

  const reportCount = view.reports.filter((r) => r.source !== "no-activity").length;
  const listWidth = timelineUi.tab === "reports"
    ? "@min-[760px]:w-[340px] @min-[1100px]:w-[400px]"
    : "@min-[760px]:w-[264px] @min-[1100px]:w-[312px]";

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {/* Sub-tabs: Task Tree | Reports */}
      <div
        role="tablist"
        aria-label={t("tl.title")}
        className="flex items-center gap-1 rounded-xl bg-surface/60 p-1"
      >
        {(["tasks", "reports"] as const).map((tab) => {
          const active = timelineUi.tab === tab;
          return (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTimelineUi({ tab, detail: null })}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2.5 py-1 text-[11.5px] transition-colors cursor-pointer ${
                active
                  ? "bg-active font-medium text-tx-primary"
                  : "text-tx-tertiary hover:text-tx-primary"
              }`}
            >
              <span>{t(tab === "tasks" ? "tl.tasks" : "tl.reports")}</span>
              {tab === "reports" && reportCount > 0 && (
                <span className="rounded-full bg-elevated px-1.5 py-px font-mono text-[10px] text-tx-muted">
                  {reportCount}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div className="flex min-w-0 flex-col gap-3 @min-[760px]:flex-row @min-[760px]:items-start @min-[760px]:gap-4">
        <div
          className={`min-w-0 ${
            detail
              ? `hidden @min-[760px]:sticky @min-[760px]:top-2 @min-[760px]:block @min-[760px]:shrink-0 @min-[760px]:rounded-[var(--ui-radius-card)] @min-[760px]:border @min-[760px]:border-[var(--ui-border-card)] @min-[760px]:bg-surface/40 @min-[760px]:p-3 ${listWidth}`
              : "flex-1"
          }`}
        >
          {timelineUi.tab === "tasks" ? (
            <TaskTreeView
              sessionId={sessionId!}
              view={view}
              selectedTreeId={timelineUi.treeId}
              collapsedMap={timelineUi.collapsed}
              now={now}
              decimals={decimals}
              segmented={segmented}
              running={isRunning}
              playback={playback}
              onSelectTree={(treeId) => setTimelineUi({ treeId, detail: null })}
              onToggleExpand={(treeId, taskId) => {
                const cur = timelineUi.collapsed[treeId] ?? [];
                const next = cur.includes(taskId)
                  ? cur.filter((id) => id !== taskId)
                  : [...cur, taskId];
                setTimelineUi({
                  collapsed: { ...timelineUi.collapsed, [treeId]: next },
                });
              }}
              onSetCollapsed={(treeId, ids) =>
                setTimelineUi({
                  collapsed: { ...timelineUi.collapsed, [treeId]: ids },
                })
              }
              onOpenTask={(tree, task) =>
                setTimelineUi({
                  treeId: tree,
                  tab: "tasks",
                  detail: { kind: "task", tree, task },
                })
              }
              onControl={hostApi.controlTimelineTask}
              onImport={hostApi.importTimelineTree}
              onRemove={hostApi.removeTimelineTree}
              onForgetTree={(tid) => {
                if (timelineUi.treeId === tid) setTimelineUi({ treeId: null });
              }}
            />
          ) : (
            <div className="space-y-2">
              {tlSettings?.reportsEnabled === false && (
                <p role="status" className="rounded-lg bg-surface px-2.5 py-1.5 text-[11px] text-tx-muted">
                  {t("tl.reportsDisabled")}
                </p>
              )}
              {view.error && (
                <p role="alert" className="rounded-lg bg-danger-bg px-2.5 py-1.5 text-[11px] text-danger">
                  {t("tl.failed")} {view.error}
                </p>
              )}
              <ReportsScheduleView
                view={view}
                cadence={cadence}
                schedule={schedule}
                now={now}
                onUpdateSchedule={(patch) => setSchedule((prev) => ({ ...prev, ...patch }))}
                onOpenReport={(reportId) =>
                  setTimelineUi({ tab: "reports", detail: { kind: "report", report: reportId } })
                }
              />
            </div>
          )}
        </div>

        {detail && (
          <div className="min-w-0 flex-1">
            {detail.kind === "task" ? (
              <TaskDetailView
                key={`${detail.tree}::${detail.task}`}
                view={view}
                treeId={detail.tree}
                taskId={detail.task}
                decimals={decimals}
                playback={playback}
                draft={activeDraft}
                onUpdateDraft={updateDraft}
                onBack={() => setTimelineUi({ detail: null })}
                onControl={hostApi.controlTimelineTask}
                onSetPriority={hostApi.setTimelinePriority}
                onAnnotate={hostApi.annotateTimeline}
              />
            ) : (
              <ReportDetailView
                key={detail.report}
                view={view}
                reportId={detail.report}
                draft={activeDraft}
                onUpdateDraft={updateDraft}
                onBack={() => setTimelineUi({ detail: null })}
                onOpenReport={(rid) => setTimelineUi({ tab: "reports", detail: { kind: "report", report: rid } })}
                onAnnotate={hostApi.annotateTimeline}
              />
            )}
          </div>
        )}
      </div>

      {!detail && (
        <DiscussionHistory
          view={view}
          open={timelineUi.historyOpen}
          onToggle={(historyOpen) => setTimelineUi({ historyOpen })}
        />
      )}
    </div>
  );
};
