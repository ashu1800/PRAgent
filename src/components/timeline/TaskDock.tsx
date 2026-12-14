import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, GitBranch, X } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useTimelineUiStore } from "@/stores/useTimelineUiStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useAppStore } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";
import { BUILTIN_TIMELINE_PLUGIN_ID } from "@/lib/plugins";
import { usePluginStore } from "@/stores/usePluginStore";
import { Tooltip } from "@/components/ui/Tooltip";
import { formatProgress, measureAll } from "@/lib/timeline";
import { SegmentedProgress } from "./SegmentedProgress";

export interface TaskDockProps {
  docked?: boolean;
}

export const TaskDock: React.FC<TaskDockProps> = ({ docked = false }) => {
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const view = useSessionStore((s) => s.current?.timelineView);
  const linearEntries = useSessionStore((s) => s.current?.linearEntries);
  const isRunning = useSessionStore((s) => s.isRunning);
  const timelineUi = useTimelineUiStore((s) => s.timelineUi);
  const setTimelineUi = useTimelineUiStore((s) => s.setTimelineUi);
  const removeTimelineTree = useSessionStore((s) => s.removeTimelineTree);

  const workbenchOpen = useAppStore((s) => s.workbenchOpen);
  const setWorkbenchOpen = useAppStore((s) => s.setWorkbenchOpen);
  const activeWorkbenchTab = useAppStore((s) => s.activeWorkbenchTab);
  const setActiveWorkbenchTab = useAppStore((s) => s.setActiveWorkbenchTab);
  const tlSettings = useConfigStore((s) => s.bundle?.effectiveSettings.timeline);
  const timelinePluginEnabled = usePluginStore((s) =>
    s.plugins.some(
      (plugin) =>
        plugin.id === BUILTIN_TIMELINE_PLUGIN_ID &&
        plugin.isBuiltin &&
        plugin.enabled
    )
  );
  const { t } = useI18n();

  const activeTree = view?.trees.find((tr) => tr.id === view.activeTreeId);

  const decimals = (tlSettings?.progressDecimals ?? 2) as 0 | 1 | 2 | 3;
  const segmented = tlSettings?.segmentedProgress ?? true;

  const overall = useMemo(
    () => (activeTree ? measureAll(activeTree.tasks, segmented).get(null) : undefined),
    [activeTree, segmented]
  );

  const [removing, setRemoving] = useState(false);
  const [removeFailedTree, setRemoveFailedTree] = useState<string | null>(null);
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;
  const sawIncompleteTreeIdRef = useRef<string | null>(null);
  const [fadingOut, setFadingOut] = useState(false);
  const [hiddenTreeId, setHiddenTreeId] = useState<string | null>(null);

  useEffect(() => {
    sawIncompleteTreeIdRef.current = null;
    setRemoving(false);
    setRemoveFailedTree(null);
    setFadingOut(false);
    setHiddenTreeId(null);
  }, [sessionId]);

  const activeTreeId = activeTree?.id ?? null;
  const progress = overall?.progress ?? 0;
  const status = overall?.status ?? "pending";
  const hasTasks = Boolean(activeTree && activeTree.tasks.some((task) => task.status !== "retired"));
  const isCompleted = hasTasks && (status === "done" || progress >= 1);

  useEffect(() => {
    if (!activeTreeId) {
      setFadingOut(false);
      return;
    }
    if (!isCompleted) {
      sawIncompleteTreeIdRef.current = activeTreeId;
      setFadingOut(false);
      setHiddenTreeId((prev) => (prev === activeTreeId ? null : prev));
      return;
    }
    // If opened directly onto an already-100% tree, hide without flashing.
    if (sawIncompleteTreeIdRef.current !== activeTreeId) {
      setFadingOut(false);
      setHiddenTreeId(activeTreeId);
      return;
    }
    const fadeTimer = window.setTimeout(() => setFadingOut(true), 900);
    const hideTimer = window.setTimeout(() => {
      setHiddenTreeId(activeTreeId);
      setFadingOut(false);
    }, 1250);
    return () => {
      window.clearTimeout(fadeTimer);
      window.clearTimeout(hideTimer);
    };
  }, [activeTreeId, isCompleted]);

  if (
    tlSettings?.enabled === false ||
    !timelinePluginEnabled ||
    !view ||
    !activeTree ||
    (isCompleted && (hiddenTreeId === activeTree.id || sawIncompleteTreeIdRef.current !== activeTree.id))
  ) {
    return null;
  }

  const isBlankDraft =
    !isRunning &&
    !(linearEntries ?? []).some(
      (e) => e.kind === "message" && e.message.role === "user"
    );

  const showingTree =
    workbenchOpen &&
    activeWorkbenchTab === "tasks" &&
    (timelineUi.treeId ?? view.activeTreeId) === activeTree.id &&
    timelineUi.tab === "tasks" &&
    timelineUi.detail === null;

  const handleToggle = () => {
    if (showingTree) {
      setWorkbenchOpen(false);
    } else {
      setTimelineUi({ treeId: activeTree.id, tab: "tasks", detail: null });
      setActiveWorkbenchTab("tasks");
      setWorkbenchOpen(true);
    }
  };

  return (
    <section
      data-fading={fadingOut ? "true" : undefined}
      className={`${docked ? "" : "mb-2 "}transition-opacity duration-300 ${fadingOut ? "opacity-0 pointer-events-none" : "opacity-100"}`}
      aria-label={t("tl.tasks")}
    >
      <div
        className={
          docked
            ? "flex items-center gap-2 px-3 py-1.5 text-xs hover:bg-hover/40 transition-colors"
            : "flex items-center gap-2 rounded-2xl border-[0.5px] border-bd-strong bg-elevated px-3.5 py-2 text-xs dsw-shadow-card hover:border-bd-focus transition-colors"
        }
        data-status={status}
        data-current-tree={showingTree}
      >
        <button
          type="button"
          onClick={handleToggle}
          className="group flex min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer focus-visible:outline-none"
        >
          <GitBranch className="h-3.5 w-3.5 shrink-0 text-accent" strokeWidth={1.75} />
          <span
            className="max-w-[200px] min-w-0 truncate font-medium text-tx-primary"
            title={activeTree.title}
          >
            {activeTree.title}
          </span>

          <div className="min-w-[60px] flex-1">
            <SegmentedProgress
              value={progress}
              status={status}
              label={t("tl.progress")}
              decimals={decimals}
              parts={overall?.parts}
            />
          </div>

          <span className="shrink-0 font-mono text-[11px] font-medium text-tx-secondary tabular-nums">
            {formatProgress(progress, decimals)}%
          </span>

          {docked ? (
            <Tooltip content={t(showingTree ? "tl.closeTaskTree" : "tl.openTaskTree")} wrapperClassName="inline-flex shrink-0">
              <span
                aria-label={t(showingTree ? "tl.closeTaskTree" : "tl.openTaskTree")}
                className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md transition-colors ${
                  showingTree
                    ? "bg-accent-subtle text-accent"
                    : "text-tx-muted group-hover:bg-hover group-hover:text-tx-primary"
                }`}
              >
                <ArrowUpRight className="h-3.5 w-3.5" />
              </span>
            </Tooltip>
          ) : (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-[var(--ui-radius-pill)] bg-surface px-2 py-0.5 text-[11px] text-tx-secondary group-hover:bg-hover group-hover:text-tx-primary transition-colors">
              <span>{t(showingTree ? "tl.closeTaskTree" : "tl.openTaskTree")}</span>
              <ArrowUpRight className="h-3 w-3" />
            </span>
          )}
        </button>

        {isBlankDraft && (
          <Tooltip
            content={t(
              removeFailedTree === activeTree.id ? "tl.draftRemoveFailed" : "tl.removeDraftTree"
            )}
            wrapperClassName="inline-flex shrink-0"
          >
            <button
              type="button"
              disabled={removing}
              aria-label={t(
                removeFailedTree === activeTree.id ? "tl.draftRemoveFailed" : "tl.removeDraftTree"
              )}
              onClick={() => {
                const originSessionId = sessionId;
                const originTreeId = activeTree.id;
                setRemoving(true);
                setRemoveFailedTree(null);
                void removeTimelineTree(originTreeId)
                  .catch(() => {
                    if (activeSessionRef.current === originSessionId) {
                      setRemoveFailedTree(originTreeId);
                    }
                  })
                  .finally(() => {
                    if (activeSessionRef.current === originSessionId) {
                      setRemoving(false);
                    }
                  });
              }}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-tx-muted hover:bg-hover hover:text-danger disabled:opacity-50 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        )}
      </div>
    </section>
  );
};
