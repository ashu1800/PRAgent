import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  HelpCircle,
  MoreHorizontal,
  Plus,
  Trash2,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { Collapse } from "@/components/ui/Collapse";
import { Tooltip } from "@/components/ui/Tooltip";
import { Select } from "@/components/ui/Select";
import { computeAnchoredMenuStyle, type AnchoredMenuStyle } from "@/lib/floatingMenu";
import {
  TIMELINE_MINUTE_MS,
  formatMinutesCompact,
  formatProgress,
  measureAll,
  prioritiesOf,
} from "@/lib/timeline";
import type {
  TimelineControlAction,
  TimelineTask,
  TimelineTaskStatus,
  TimelineTree,
  TimelineView,
} from "@/types/ipc";
import { SegmentedProgress } from "./SegmentedProgress";
import { PRIORITY_BADGE_CLASS, TaskActionsBar, type PlaybackState } from "./TaskActionsBar";
import { TreeTransferModal, exportTimelineTree } from "./TreeTransferModal";

export const STATUS_TAG_CLASS: Record<TimelineTaskStatus, string> = {
  done: "bg-success-bg text-success",
  active: "bg-accent-subtle text-accent",
  blocked: "bg-warning-bg text-warning",
  paused: "bg-surface text-tx-secondary border border-bd-subtle",
  pending: "bg-surface text-tx-muted",
  retired: "bg-surface text-tx-muted line-through",
};
const EMPTY_IDS: string[] = [];

interface TaskTreeViewProps {
  sessionId: string;
  view: TimelineView;
  selectedTreeId: string | null;
  collapsedMap: Record<string, string[]>;
  now: number;
  decimals: 0 | 1 | 2 | 3;
  segmented: boolean;
  running: boolean;
  playback: PlaybackState;
  onSelectTree: (treeId: string | null) => void;
  onToggleExpand: (treeId: string, taskId: string) => void;
  onSetCollapsed: (treeId: string, collapsedIds: string[]) => void;
  onOpenTask: (treeId: string, taskId: string) => void;
  onControl: (action: TimelineControlAction, treeId: string, taskId?: string) => Promise<void>;
  onImport: (
    callId: string,
    content: string,
    copy: boolean,
    shouldContinue: boolean
  ) => Promise<{ treeId?: string | null; notified: boolean }>;
  onRemove: (treeId: string) => Promise<{ notified: boolean }>;
  onForgetTree: (treeId: string) => void;
}

export const TaskTreeView: React.FC<TaskTreeViewProps> = ({
  sessionId,
  view,
  selectedTreeId,
  collapsedMap,
  now,
  decimals,
  segmented,
  running,
  playback,
  onSelectTree,
  onToggleExpand,
  onSetCollapsed,
  onOpenTask,
  onControl,
  onImport,
  onRemove,
  onForgetTree,
}) => {
  const { t } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<AnchoredMenuStyle | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const [transferMode, setTransferMode] = useState<"import" | "remove" | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TimelineTree | undefined>();
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [menuOpen]);

  const activeId = selectedTreeId ?? view.activeTreeId;
  const tree = view.trees.find((item) => item.id === activeId);
  const missing = selectedTreeId !== null && tree === undefined;
  const treeIndex = view.trees.findIndex((item) => item.id === tree?.id);
  const single = view.trees.length === 1 && tree !== undefined;
  const previous = treeIndex > 0 ? view.trees[treeIndex - 1] : undefined;
  const next = treeIndex >= 0 && treeIndex < view.trees.length - 1 ? view.trees[treeIndex + 1] : undefined;

  const measures = useMemo(() => measureAll(tree?.tasks ?? [], segmented), [tree, segmented]);
  const priorities = useMemo(() => prioritiesOf(tree?.tasks ?? []), [tree]);
  // One pass: the set of ids that are a parent, plus children grouped by parent (original order
  // preserved) so `renderRows` doesn't re-filter the whole task list at every nesting level.
  const { parents, childrenOf } = useMemo(() => {
    const parentSet = new Set<string>();
    const byParent = new Map<string | null, TimelineTask[]>();
    for (const task of tree?.tasks ?? []) {
      if (task.status === "retired") continue;
      if (task.parent !== null) {
        parentSet.add(task.parent);
        const siblings = byParent.get(task.parent);
        if (siblings) siblings.push(task);
        else byParent.set(task.parent, [task]);
      } else {
        const siblings = byParent.get(null);
        if (siblings) siblings.push(task);
        else byParent.set(null, [task]);
      }
    }
    return { parents: parentSet, childrenOf: byParent };
  }, [tree]);

  const overall = measures.get(null);
  const leaves = (tree?.tasks ?? []).filter(
    (item) => item.status !== "retired" && !parents.has(item.id)
  );
  const doneCount = leaves.filter((item) => item.status === "done").length;
  const working = overall?.status === "active" && running;
  const observedAt =
    !working && tree
      ? Math.max(tree.createdAt, ...tree.tasks.map((item) => item.updatedAt))
      : now;
  const elapsed = tree ? Math.max(0, observedAt - tree.createdAt) : 0;
  const remaining =
    overall && overall.progress > 0
      ? (elapsed * (1 - overall.progress)) / overall.progress
      : null;
  const remainingText =
    remaining === null
      ? t("tl.unknown")
      : `≈${formatMinutesCompact(Math.max(1, Math.round(remaining / TIMELINE_MINUTE_MS)))}`;
  const estimateHint = `${t("tl.estimateCalculated")}: ${remainingText}\n\n${t("tl.estimateHint")}`;
  const collapsedIds = tree ? (collapsedMap[tree.id] ?? EMPTY_IDS) : [];
  const collapsedSet = useMemo(() => new Set(collapsedIds), [collapsedIds]);

  const renderRows = (parent: string | null, depth = 0): React.ReactNode => {
    if (!tree) return null;
    const items = childrenOf.get(parent);
    if (!items || items.length === 0) return null;

    return (
      <ul className={depth > 0 ? "mt-1 ml-3.5 border-l border-bd-subtle pl-2 space-y-1" : "space-y-1"}>
        {items.map((item: TimelineTask) => {
          const m = measures.get(item.id);
          const status = m?.status ?? item.status;
          const progress = m?.progress ?? 0;
          const isGroup = parents.has(item.id);
          const expanded = !collapsedSet.has(item.id);
          const prio = priorities.get(item.id) ?? null;

          return (
            <li key={item.id}>
              <div className="group flex items-start gap-1.5 rounded-xl bg-surface/50 px-2 py-1.5 hover:bg-hover transition-colors">
                {isGroup ? (
                  <button
                    type="button"
                    aria-label={item.title}
                    aria-expanded={expanded}
                    onClick={() => onToggleExpand(tree.id, item.id)}
                    className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded text-tx-muted transition-colors hover:text-tx-primary cursor-pointer"
                  >
                    <ChevronRight className={`h-3.5 w-3.5 transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${expanded ? "rotate-90" : ""}`} />
                  </button>
                ) : (
                  <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                    {status === "done" ? (
                      <Check className="h-3.5 w-3.5 text-success" />
                    ) : (
                      <span
                        className={`h-2 w-2 rounded-full transition-colors duration-[var(--ui-dur-base)] ${
                          status === "active"
                            ? "bg-accent motion-safe:animate-pulse"
                            : status === "blocked"
                              ? "bg-warning"
                              : status === "paused"
                                ? "bg-tx-tertiary"
                                : "bg-tx-muted/45"
                        }`}
                      />
                    )}
                  </span>
                )}

                <div className="relative min-w-0 flex-1 space-y-1">
                  <button
                    type="button"
                    aria-label={item.title}
                    onClick={() => onOpenTask(tree.id, item.id)}
                    className="absolute inset-0 rounded-lg cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
                  />
                  <div className="relative z-10 pointer-events-none flex items-center justify-between gap-2">
                    <span className="truncate text-[11.5px] font-medium text-tx-primary">
                      {item.title}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-tx-muted tabular-nums">
                      {formatProgress(progress, decimals)}%
                    </span>
                  </div>

                  <div className="relative z-10 pointer-events-none">
                    <SegmentedProgress
                      value={progress}
                      status={status}
                      label={`${item.title} ${t("tl.progress")}`}
                      decimals={decimals}
                      parts={m?.parts}
                      compact
                    />
                  </div>

                  <div className="relative z-10 pointer-events-none flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className={`rounded-full px-1.5 py-px ${STATUS_TAG_CLASS[status]}`}>
                      {t(`tl.status.${status}` as const)}
                    </span>
                    {prio && (
                      <span className={`rounded px-1 py-px ${PRIORITY_BADGE_CLASS[prio]}`}>
                        {prio}
                      </span>
                    )}
                    {item.note && (
                      <span className="min-w-0 flex-1 truncate text-tx-muted" title={item.note}>
                        {item.note}
                      </span>
                    )}
                  </div>
                </div>
              </div>
              {isGroup && (
                <Collapse open={expanded}>
                  {renderRows(item.id, depth + 1)}
                </Collapse>
              )}
            </li>
          );
        })}
      </ul>
    );
  };

  const menuRight = menuTriggerRef.current
    ? Math.max(8, window.innerWidth - menuTriggerRef.current.getBoundingClientRect().right)
    : 8;

  return (
    <section className="space-y-3" aria-label={t("tl.tasks")}>
      {/* Tree switcher & actions menu */}
      <div className="flex items-center justify-between gap-1.5">
        {view.trees.length > 0 && !missing ? (
          <div className="flex min-w-0 flex-1 items-center gap-1">
            {!single && (
              <Tooltip content={t("tl.previousTree")} wrapperClassName="inline-flex shrink-0">
                <button
                  type="button"
                  disabled={!previous}
                  aria-label={t("tl.previousTree")}
                  onClick={() => previous && onSelectTree(previous.id)}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-tx-secondary hover:bg-hover disabled:opacity-35 cursor-pointer"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            )}
            <Select
              ariaLabel={t("tl.taskTreeChoice")}
              value={tree?.id ?? ""}
              onChange={(value) => onSelectTree(value || null)}
              className="min-w-0 flex-1 truncate rounded-lg border border-bd-subtle bg-surface px-2 py-1 text-[11.5px] font-medium text-tx-primary focus:border-accent focus:outline-none"
            >
              {view.trees.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title}
                </option>
              ))}
            </Select>
            {!single && (
              <>
                <span className="shrink-0 font-mono text-[11px] text-tx-muted tabular-nums">
                  {treeIndex + 1}/{view.trees.length}
                </span>
                <Tooltip content={t("tl.nextTree")} wrapperClassName="inline-flex shrink-0">
                  <button
                    type="button"
                    disabled={!next}
                    aria-label={t("tl.nextTree")}
                    onClick={() => next && onSelectTree(next.id)}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-tx-secondary hover:bg-hover disabled:opacity-35 cursor-pointer"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </Tooltip>
              </>
            )}
          </div>
        ) : (
          <div className="text-[11px] font-medium text-tx-muted">{t("tl.tasks")}</div>
        )}

        <div className="relative shrink-0">
          <Tooltip content={t("tl.treeActions")} disabled={menuOpen}>
            <button
              ref={menuTriggerRef}
              type="button"
              aria-label={t("tl.treeActions")}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => {
                if (!menuOpen && menuTriggerRef.current) {
                  setMenuStyle(
                    computeAnchoredMenuStyle(menuTriggerRef.current.getBoundingClientRect(), {
                      menuWidth: 176,
                      estimatedHeight: 160,
                      align: "right",
                    })
                  );
                }
                setMenuOpen((v) => !v);
              }}
              className="flex h-6 w-6 items-center justify-center rounded-lg text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer"
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </Tooltip>

          {menuOpen && menuStyle && typeof document !== "undefined" && createPortal(
            <>
              <div className="fixed inset-0 z-40" onClick={() => setMenuOpen(false)} />
              <div
                role="menu"
                style={{
                  top: menuStyle.top,
                  bottom: menuStyle.bottom,
                  left: "auto",
                  right: menuRight,
                  maxHeight: menuStyle.maxHeight,
                }}
                className="pragent-animate-popover fixed z-50 w-max min-w-[min(128px,calc(100vw-16px))] max-w-[min(200px,calc(100vw-16px))] overflow-y-auto rounded-xl border border-bd-strong bg-elevated p-1 text-[11.5px] dsw-shadow-popover"
              >
                {tree && parents.size > 0 && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onSetCollapsed(tree.id, []);
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-tx-primary hover:bg-hover cursor-pointer"
                    >
                      <ChevronDown className="h-3.5 w-3.5 text-tx-muted" />
                      <span>{t("tl.expandAll")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        onSetCollapsed(
                          tree.id,
                          tree.tasks.filter((tk) => parents.has(tk.id)).map((tk) => tk.id)
                        );
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-tx-primary hover:bg-hover cursor-pointer"
                    >
                      <ChevronRight className="h-3.5 w-3.5 text-tx-muted" />
                      <span>{t("tl.collapseAll")}</span>
                    </button>
                  </>
                )}

                <button
                  type="button"
                  disabled={running}
                  onClick={() => {
                    setMenuOpen(false);
                    setNotice(null);
                    setTransferMode("import");
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-tx-primary hover:bg-hover disabled:opacity-45 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5 text-tx-muted" />
                  <span>{t("tl.importTree")}</span>
                </button>

                {tree && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        try {
                          exportTimelineTree(tree, view.annotations, sessionId);
                        } catch (err) {
                          setNotice(err instanceof Error ? err.message : t("tl.treeTransferFailed"));
                        }
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-tx-primary hover:bg-hover cursor-pointer"
                    >
                      <Download className="h-3.5 w-3.5 text-tx-muted" />
                      <span>{t("tl.exportTree")}</span>
                    </button>
                    <button
                      type="button"
                      disabled={running}
                      onClick={() => {
                        setMenuOpen(false);
                        setNotice(null);
                        setDeleteTarget(tree);
                        setTransferMode("remove");
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-danger hover:bg-danger-bg disabled:opacity-45 cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>{t("tl.deleteTree")}</span>
                    </button>
                  </>
                )}
              </div>
            </>,
            document.body
          )}
        </div>
      </div>

      {notice && (
        <p role="alert" className="rounded-lg bg-danger-bg px-2.5 py-1.5 text-[11px] text-danger">
          {notice}
        </p>
      )}

      <TreeTransferModal
        mode={transferMode}
        sessionId={sessionId}
        tree={
          transferMode === "remove"
            ? (view.trees.find((item) => item.id === deleteTarget?.id) ?? deleteTarget)
            : tree
        }
        annotations={view.annotations}
        running={running}
        decimals={decimals}
        onClose={() => setTransferMode(null)}
        onImport={onImport}
        onRemove={onRemove}
        onImported={(id, warn) => {
          onSelectTree(id);
          setNotice(warn ? t("tl.treeNotifyUnknown") : null);
        }}
        onRemoved={(warn) => {
          if (deleteTarget) onForgetTree(deleteTarget.id);
          setNotice(warn ? t("tl.treeNotifyUnknown") : null);
        }}
      />

      {tree === undefined ? (
        <div className="rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] p-4 text-center space-y-2.5">
          {missing ? (
            <>
              <p className="text-[11.5px] text-tx-secondary">{t("tl.treeUnavailable")}</p>
              {view.activeTreeId && (
                <button
                  type="button"
                  onClick={() => onSelectTree(null)}
                  className="rounded-xl border border-bd-strong bg-surface px-3 py-1.5 text-[11.5px] font-medium text-tx-primary hover:bg-hover cursor-pointer"
                >
                  {t("tl.openActiveTree")}
                </button>
              )}
            </>
          ) : (
            <>
              <p className="text-[12px] font-medium text-tx-primary">{t("tl.emptyTasks")}</p>
              <p className="text-[11px] leading-relaxed text-tx-muted">{t("tl.planHint")}</p>
              <Tooltip
                content={t("tl.treeIdleRequired")}
                disabled={!running}
                wrapperClassName="inline-flex"
              >
                <button
                  type="button"
                  disabled={running}
                  onClick={() => setTransferMode("import")}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-bd-strong bg-surface px-3 py-1.5 text-[11.5px] font-medium text-tx-primary hover:bg-hover disabled:opacity-45 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>{t("tl.importTree")}</span>
                </button>
              </Tooltip>
            </>
          )}
        </div>
      ) : (
        <>
          <div className="rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] px-3 py-2.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-tx-primary">{t("tl.progress")}</span>
              <span
                className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  STATUS_TAG_CLASS[overall?.status ?? "pending"]
                }`}
              >
                {t(`tl.status.${overall?.status ?? "pending"}` as const)}
              </span>
            </div>

            <TaskActionsBar
              tree={tree}
              status={overall?.status ?? "pending"}
              playback={playback}
              onControl={onControl}
            >
              <div className="min-w-0 flex-1">
                <SegmentedProgress
                  value={overall?.progress ?? 0}
                  status={overall?.status ?? "pending"}
                  label={t("tl.progress")}
                  decimals={decimals}
                  parts={overall?.parts}
                />
              </div>
              <span className="shrink-0 font-mono text-[11.5px] font-semibold text-tx-primary tabular-nums">
                {formatProgress(overall?.progress ?? 0, decimals)}%
              </span>
            </TaskActionsBar>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-tx-muted">
              <span className="font-mono tabular-nums">
                {doneCount}/{leaves.length} {t("tl.leafTasks")}
              </span>
              <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                <span>
                  {t("tl.elapsed")}: {formatMinutesCompact(Math.floor(elapsed / TIMELINE_MINUTE_MS))}
                </span>
                {working && (
                  <>
                    <span>·</span>
                    <span>
                      {t("tl.remaining")}: {remainingText}
                    </span>
                    <Tooltip content={estimateHint}>
                      <span className="inline-flex cursor-help text-tx-muted">
                        <HelpCircle className="h-3 w-3" />
                      </span>
                    </Tooltip>
                  </>
                )}
              </span>
            </div>
          </div>

          {renderRows(null)}
        </>
      )}
    </section>
  );
};
