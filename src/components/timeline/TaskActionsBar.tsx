import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, MessageSquarePlus, Pause, Play } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { Tooltip } from "@/components/ui/Tooltip";
import { computeAnchoredMenuStyle, type AnchoredMenuStyle } from "@/lib/floatingMenu";
import {
  CONTROL_WAIT_MS,
  latestControl,
  pendingControl,
  prioritiesOf,
} from "@/lib/timeline";
import type {
  TimelineAnnotation,
  TimelineControlAction,
  TimelinePriority,
  TimelineTask,
  TimelineTaskStatus,
  TimelineTree,
} from "@/types/ipc";

const PRIORITIES: readonly TimelinePriority[] = ["P0", "P1", "P2", "P3"];

export const PRIORITY_BADGE_CLASS: Record<TimelinePriority | "none", string> = {
  P0: "bg-danger-bg text-danger font-semibold",
  P1: "bg-warning-bg text-warning font-semibold",
  P2: "bg-accent-subtle text-accent font-medium",
  P3: "bg-surface text-tx-secondary",
  none: "bg-surface text-tx-muted",
};

export interface PlaybackState {
  annotations: readonly TimelineAnnotation[];
  trees: readonly TimelineTree[];
  now: number;
}

interface TaskActionsBarProps {
  tree: TimelineTree;
  task?: TimelineTask;
  status: TimelineTaskStatus;
  playback: PlaybackState;
  onControl: (action: TimelineControlAction, treeId: string, taskId?: string) => Promise<void>;
  onSetPriority?: (priority: TimelinePriority | null) => Promise<void>;
  onToggleAnnotate?: () => void;
  annotationOpen?: boolean;
  children?: React.ReactNode;
}

export const TaskActionsBar: React.FC<TaskActionsBarProps> = ({
  tree,
  task,
  status,
  playback,
  onControl,
  onSetPriority,
  onToggleAnnotate,
  annotationOpen = false,
  children,
}) => {
  const { t } = useI18n();
  const sendingRef = useRef(false);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<AnchoredMenuStyle | null>(null);
  const [errorKey, setErrorKey] = useState<
    "tl.taskRequestFailed" | "tl.prioritySaveFailed" | null
  >(null);

  const updatedAt =
    task?.updatedAt ??
    Math.max(tree.createdAt, ...tree.tasks.map((item) => item.updatedAt));

  useEffect(() => {
    setErrorKey(null);
  }, [status, updatedAt]);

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

  const wholePlan = task === undefined;
  const parentPriority =
    task?.parent == null ? null : (prioritiesOf(tree.tasks).get(task.parent) ?? null);
  const priority = task?.priority ?? parentPriority;

  const target =
    task === undefined
      ? { kind: "tree" as const, tree: tree.id }
      : { kind: "task" as const, tree: tree.id, task: task.id };

  const receipt =
    pendingControl(playback.annotations, target, playback.trees, playback.now) ??
    latestControl(playback.annotations, target);
  const control = receipt?.control;
  const unconfirmed = control?.outcome === null;
  const waiting =
    receipt !== undefined &&
    unconfirmed &&
    playback.now - receipt.createdAt < CONTROL_WAIT_MS;
  const retry = unconfirmed || control?.outcome?.status === "answered";

  const available =
    status !== "done" &&
    status !== "retired" &&
    tree.tasks.some((item) => item.status !== "retired");

  const action: TimelineControlAction = retry
    ? control!.action
    : status === "active"
      ? "pause"
      : "resume";

  const text =
    status === "done"
      ? t("tl.taskCompleted")
      : waiting
        ? t(action === "pause" ? "tl.pausePending" : "tl.resumePending")
        : retry
          ? t(action === "pause" ? "tl.retryPause" : "tl.retryResume")
          : t(action === "pause" ? "tl.pauseTask" : "tl.resumeTask");

  const perform = async (op: () => Promise<void>, isPriority = false) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setBusy(true);
    setErrorKey(null);
    try {
      await op();
    } catch {
      setErrorKey(isPriority ? "tl.prioritySaveFailed" : "tl.taskRequestFailed");
    } finally {
      sendingRef.current = false;
      setBusy(false);
    }
  };

  const controlTitle = busy
    ? t("tl.sendingTaskRequest")
    : waiting
      ? t(control?.delivery === "unknown" ? "tl.controlDeliveryUnknown" : "tl.controlWaitingHint")
      : retry
        ? t("tl.controlUnconfirmedHint")
        : t("tl.taskControlsHint");

  const playbackButton = (
    <Tooltip content={controlTitle} wrapperClassName="inline-flex">
      <button
        type="button"
        disabled={busy || !available || waiting}
        onClick={() => void perform(() => onControl(action, tree.id, task?.id))}
        className="inline-flex items-center gap-1.5 rounded-lg border border-bd-subtle bg-surface px-2.5 py-1 text-[11px] font-medium text-tx-primary hover:bg-hover disabled:opacity-45 transition-colors cursor-pointer"
      >
        {status === "done" ? (
          <Check className="h-3.5 w-3.5 text-success" />
        ) : action === "pause" ? (
          <Pause className="h-3.5 w-3.5 text-tx-secondary" />
        ) : (
          <Play className="h-3.5 w-3.5 text-accent" />
        )}
        <span>{text}</span>
      </button>
    </Tooltip>
  );

  return (
    <div className="space-y-1.5">
      {wholePlan ? (
        <div className="flex flex-wrap items-center gap-2">
          {available && playbackButton}
          <div className="flex min-w-0 flex-1 items-center gap-2">{children}</div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {onSetPriority && (
            <div className="relative">
              <Tooltip content={t("tl.priorityHint")} disabled={menuOpen} wrapperClassName="inline-flex">
                <button
                  ref={menuTriggerRef}
                  type="button"
                  disabled={busy || status === "retired"}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() => {
                    if (!menuOpen && menuTriggerRef.current) {
                      setMenuStyle(
                        computeAnchoredMenuStyle(menuTriggerRef.current.getBoundingClientRect(), {
                          menuWidth: 160,
                          estimatedHeight: 170,
                          align: "left",
                          preferAbove: true,
                        })
                      );
                    }
                    setMenuOpen((v) => !v);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-bd-subtle bg-surface px-2 py-1 text-[11px] text-tx-primary hover:bg-hover disabled:opacity-45 cursor-pointer"
                >
                  <span className="text-tx-muted">{t("tl.priority")}:</span>
                  <span
                    className={`rounded px-1 py-0.5 text-[11px] ${
                      PRIORITY_BADGE_CLASS[priority ?? "none"]
                    }`}
                  >
                    {priority ?? t("tl.noPriority")}
                  </span>
                  <ChevronDown
                    className={`h-3 w-3 text-tx-muted transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${
                      menuOpen ? "rotate-180" : ""
                    }`}
                  />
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
                      left: menuStyle.left,
                      maxHeight: menuStyle.maxHeight,
                    }}
                    className="pragent-animate-popover fixed z-50 w-max min-w-[min(128px,calc(100vw-16px))] max-w-[min(200px,calc(100vw-16px))] overflow-y-auto rounded-xl border border-bd-strong bg-elevated p-1 text-[11px] dsw-shadow-popover"
                  >
                    {PRIORITIES.map((p) => {
                      const labelKey = `tl.priority${p}` as
                        | "tl.priorityP0"
                        | "tl.priorityP1"
                        | "tl.priorityP2"
                        | "tl.priorityP3";
                      return (
                        <button
                          key={p}
                          type="button"
                          role="menuitemradio"
                          aria-checked={task?.priority === p}
                          onClick={() => {
                            setMenuOpen(false);
                            if (p !== task?.priority) {
                              void perform(() => onSetPriority(p), true);
                            }
                          }}
                          className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover cursor-pointer ${
                            task?.priority === p ? "bg-active font-medium" : ""
                          }`}
                        >
                          <span className={`rounded px-1 py-0.5 text-[11px] ${PRIORITY_BADGE_CLASS[p]}`}>
                            {p}
                          </span>
                          <span className="text-tx-primary">{t(labelKey)}</span>
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={task?.priority === null}
                      onClick={() => {
                        setMenuOpen(false);
                        if (task?.priority !== null) {
                          void perform(() => onSetPriority(null), true);
                        }
                      }}
                      className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover cursor-pointer ${
                        task?.priority === null ? "bg-active font-medium" : ""
                      }`}
                    >
                      <span className="text-tx-secondary">
                        {parentPriority === null
                          ? t("tl.noPriority")
                          : `${t("tl.inheritedPriority")}: ${parentPriority}`}
                      </span>
                    </button>
                  </div>
                </>,
                document.body
              )}
            </div>
          )}

          {playbackButton}

          {onToggleAnnotate && (
            <button
              type="button"
              disabled={busy || status === "retired"}
              aria-pressed={annotationOpen}
              onClick={onToggleAnnotate}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                annotationOpen
                  ? "border-accent bg-accent-subtle text-accent"
                  : "border-bd-subtle bg-surface text-tx-primary hover:bg-hover"
              }`}
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
              <span>{t("tl.addAnnotation")}</span>
            </button>
          )}
        </div>
      )}

      {errorKey && (
        <p role="alert" className="text-[11px] text-danger">
          {t(errorKey)}
        </p>
      )}
    </div>
  );
};
