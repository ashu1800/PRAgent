import React, { useEffect, useRef, useState } from "react";
import { Target, Pause, Play, Pencil, Trash2, X } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { Tooltip } from "@/components/ui/Tooltip";
import { useI18n } from "@/lib/i18n";
import { taskReminderKey } from "@/lib/taskReminders";
import { formatGoalDuration, goalActiveElapsedMs } from "@/lib/goalDuration";

export interface GoalBannerProps {
  /** Renders as the attached header strip at the top of the chat composer. */
  attached?: boolean;
}

export const GoalBanner: React.FC<GoalBannerProps> = ({ attached = false }) => {
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const storedGoal = useSessionStore((s) => s.current?.goalState ?? null);
  // Completed goals dismiss their banner automatically; the objective stays persisted in the session.
  const goal = storedGoal?.phase === "complete" ? null : storedGoal;
  const draftGoalObjective = useSessionStore((s) => s.draftGoalObjective);
  const runGoalAction = useSessionStore((s) => s.runGoalAction);
  const sendPrompt = useSessionStore((s) => s.sendPrompt);
  const refreshTree = useWorkspaceStore((s) => s.refreshTree);
  const refreshGitDiff = useWorkspaceStore((s) => s.refreshGitDiff);
  const { t } = useI18n();

  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [, setTimerTick] = useState(0);
  const cancelEditRef = useRef(false);
  // Guards `handleResume` against double clicks. Must be declared before any early return:
  // hook count has to be constant across renders with and without a goal.
  const resumingRef = useRef(false);
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;

  useEffect(() => {
    cancelEditRef.current = true;
    setEditing(false);
    setEditDraft("");
    setActionError(null);
    resumingRef.current = false;
  }, [sessionId, goal?.goalId]);

  useEffect(() => {
    if (goal?.phase !== "active") return;
    setTimerTick((tick) => tick + 1);
    const timer = window.setInterval(() => setTimerTick((tick) => tick + 1), 1000);
    return () => window.clearInterval(timer);
  }, [goal?.goalId, goal?.phase, goal?.activeSince, goal?.activeMs, goal?.updatedAt]);

  const safeGoalAction = async (
    action: "set" | "edit" | "pause" | "resume" | "complete" | "clear",
    objective?: string
  ) => {
    setActionError(null);
    try {
      return await runGoalAction(action, objective);
    } catch (err) {
      setActionError(String(err));
      return null;
    }
  };

  if (!goal && !draftGoalObjective) return null;

  if (!goal && draftGoalObjective) {
    return (
      <div
        data-goal-pending="true"
        data-goal-attached={attached ? "true" : "false"}
        className={
          attached
            ? "pragent-goal-strip flex items-center justify-between gap-2 rounded-t-[inherit] border-b border-bd-divider bg-accent-subtle/40 px-3.5 py-1.5 text-xs"
            : "pragent-goal-card mb-2 flex items-center justify-between gap-2 rounded-[var(--ui-radius-composer)] border border-accent/25 bg-accent-subtle/50 px-3.5 py-2 text-xs"
        }
      >
        <div className="flex items-center gap-2 min-w-0">
          <Target className="size-3.5 shrink-0 text-accent-ink" />
          <span className="shrink-0 font-medium text-accent-ink">{t("goal.pendingBadge")}</span>
          <span className="truncate text-tx-primary" title={draftGoalObjective}>{draftGoalObjective}</span>
        </div>
        <Tooltip content={t("goal.clearBtn")}>
          <button
            type="button"
            onClick={() => void safeGoalAction("clear")}
            className="p-1 rounded-lg text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
            aria-label={t("goal.clearBtn")}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </Tooltip>
      </div>
    );
  }

  if (!goal) return null;

  const stalled = goal.phase !== "active";
  const statusLabel = stalled ? t("goal.phase.stalled") : t("goal.phase.active");
  const elapsedLabel = formatGoalDuration(goalActiveElapsedMs(goal, Date.now()));

  const startEdit = () => {
    cancelEditRef.current = false;
    setEditDraft(goal.objective);
    setEditing(true);
  };

  const commitEdit = async () => {
    if (cancelEditRef.current) {
      cancelEditRef.current = false;
      return;
    }
    const trimmed = editDraft.trim();
    setEditing(false);
    if (trimmed && trimmed !== goal.objective) {
      await safeGoalAction("edit", trimmed);
    }
  };

  const handleResume = async () => {
    // A double click would otherwise send two continue prompts.
    if (resumingRef.current) return;
    const originSessionId = sessionId;
    resumingRef.current = true;
    setActionError(null);
    try {
      const updated = await safeGoalAction("resume");
      const store = useSessionStore.getState();
      if (
        activeSessionRef.current === originSessionId &&
        store.current?.sessionId === originSessionId &&
        updated &&
        updated.phase === "active" &&
        !store.isRunning
      ) {
        await sendPrompt(
          t("goal.continuePrompt", {
            used: updated.roundsUsed,
            max: updated.maxGoalRounds,
            objective: updated.objective,
          }),
          [],
          "normal",
          () => {
            refreshTree();
            refreshGitDiff();
          }
        );
      }
    } catch (err) {
      if (activeSessionRef.current === originSessionId) {
        setActionError(String(err));
      }
    } finally {
      if (activeSessionRef.current === originSessionId) {
        resumingRef.current = false;
      }
    }
  };

  return (
    <div
      tabIndex={-1}
      data-task-reminder={taskReminderKey({ kind: "goal", id: goal.goalId })}
      data-goal-bar="true"
      data-goal-attached={attached ? "true" : "false"}
      className={
        attached
          ? "pragent-goal-strip group/goal rounded-t-[inherit] border-b border-bd-divider px-3.5 py-1.5 text-xs"
          : "pragent-goal-card group/goal mb-2 rounded-[var(--ui-radius-composer)] border border-bd-subtle bg-elevated px-3 py-1.5 text-xs dsw-shadow-card"
      }
    >
      <div className="pragent-goal-row flex min-w-0 items-center gap-2">
        <Target
          className={`size-3.5 shrink-0 ${stalled ? "text-warning" : "text-accent-ink"}`}
          strokeWidth={1.7}
          aria-hidden="true"
        />

        <span className="shrink-0 font-medium text-tx-primary">{statusLabel}</span>

        {editing ? (
          <input
            type="text"
            autoFocus
            aria-label={t("goal.editBtn")}
            value={editDraft}
            onChange={(e) => setEditDraft(e.target.value)}
            onBlur={() => void commitEdit()}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                void commitEdit();
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                cancelEditRef.current = true;
                setEditing(false);
              }
            }}
            className="pragent-goal-objective min-w-0 flex-1 rounded-md border border-bd-focus bg-canvas px-1.5 py-0.5 text-xs text-tx-primary"
          />
        ) : (
          <span
            onDoubleClick={startEdit}
            className="pragent-goal-objective min-w-0 flex-1 truncate text-tx-secondary"
            title={goal.objective}
          >
            {goal.objective}
          </span>
        )}

        <span
          data-goal-elapsed="true"
          className="shrink-0 whitespace-nowrap text-[11px] text-tx-secondary tabular-nums"
        >
          {elapsedLabel}
        </span>

        <div className="flex shrink-0 items-center gap-0.5">
          <Tooltip content={t("goal.clearBtn")}>
            <button
              type="button"
              onClick={() => void safeGoalAction("clear")}
              className="p-1 rounded-md text-tx-secondary transition-colors hover:bg-hover hover:text-danger"
              aria-label={t("goal.clearBtn")}
            >
              <Trash2 className="size-3.5" strokeWidth={1.6} />
            </button>
          </Tooltip>
          {stalled ? (
            <Tooltip content={t("goal.resumeBtn")}>
              <button
                type="button"
                onClick={() => void handleResume()}
                className="p-1 rounded-md text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
                aria-label={t("goal.resumeBtn")}
              >
                <Play className="size-3.5" strokeWidth={1.7} />
              </button>
            </Tooltip>
          ) : (
            <Tooltip content={t("goal.pauseBtn")}>
              <button
                type="button"
                onClick={() => void safeGoalAction("pause")}
                className="p-1 rounded-md text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
                aria-label={t("goal.pauseBtn")}
              >
                <Pause className="size-3.5" strokeWidth={1.7} />
              </button>
            </Tooltip>
          )}
          <Tooltip content={t("goal.editBtn")}>
            <button
              type="button"
              onClick={startEdit}
              className="p-1 rounded-md text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
              aria-label={t("goal.editBtn")}
            >
              <Pencil className="size-3.5" strokeWidth={1.6} />
            </button>
          </Tooltip>
        </div>
      </div>

      {actionError && (
        <div role="alert" tabIndex={0} className="pragent-goal-error mt-1">
          {actionError}
        </div>
      )}
    </div>
  );
};
