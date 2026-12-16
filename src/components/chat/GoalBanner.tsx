import React, { useEffect, useRef, useState } from "react";
import { Target, Pause, Play, Check, Pencil, X, AlertCircle, CheckCircle2 } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { Tooltip } from "@/components/ui/Tooltip";
import { useI18n } from "@/lib/i18n";
import { taskReminderKey } from "@/lib/taskReminders";

export interface GoalBannerProps {
  docked?: boolean;
}

export const GoalBanner: React.FC<GoalBannerProps> = ({ docked = false }) => {
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const storedGoal = useSessionStore((s) => s.current?.goalState ?? null);
  // Completed goals dismiss their banner automatically; the objective stays persisted in the session.
  const goal = storedGoal?.phase === "complete" ? null : storedGoal;
  const draftGoalObjective = useSessionStore((s) => s.draftGoalObjective);
  const isRunning = useSessionStore((s) => s.isRunning);
  const runGoalAction = useSessionStore((s) => s.runGoalAction);
  const sendPrompt = useSessionStore((s) => s.sendPrompt);
  const refreshTree = useWorkspaceStore((s) => s.refreshTree);
  const refreshGitDiff = useWorkspaceStore((s) => s.refreshGitDiff);
  const { t } = useI18n();

  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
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
        className={
          docked
            ? "flex items-center justify-between gap-2 bg-accent-subtle/40 px-3 py-1.5 text-xs"
            : "mb-2 flex items-center justify-between gap-2 rounded-2xl border-[0.5px] border-accent/30 bg-accent-subtle/50 px-3.5 py-2 text-xs"
        }
      >
        <div className="flex items-center gap-2 min-w-0">
          <Target className="w-3.5 h-3.5 text-accent shrink-0" />
          <span className="font-medium text-accent shrink-0">{t("goal.pendingBadge")}</span>
          <span className="truncate text-tx-primary">{draftGoalObjective}</span>
        </div>
        <Tooltip content={t("goal.clearBtn")}>
          <button
            type="button"
            onClick={() => void safeGoalAction("clear")}
            className="p-1 rounded-lg text-tx-muted hover:bg-hover hover:text-tx-primary cursor-pointer"
            aria-label={t("goal.clearBtn")}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </Tooltip>
      </div>
    );
  }

  if (!goal) return null;

  const phaseStyle =
    goal.phase === "active"
      ? "border-[0.5px] border-accent/25 bg-accent-subtle/80 text-accent"
      : goal.phase === "paused"
        ? "border-[0.5px] border-bd-subtle bg-surface text-tx-secondary"
        : goal.phase === "blocked"
          ? "border-[0.5px] border-warning/30 bg-warning-bg/80 text-warning"
          : "border-[0.5px] border-success/30 bg-success-bg/80 text-success";

  const phaseLabel =
    goal.phase === "active"
      ? t("goal.phase.active")
      : goal.phase === "paused"
        ? t("goal.phase.paused")
        : goal.phase === "blocked"
          ? t("goal.phase.blocked")
          : t("goal.phase.complete");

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
      className={
        docked
          ? "group/goal px-3 py-1.5 text-xs"
          : "group/goal mb-2 rounded-2xl border-[0.5px] border-bd-strong bg-elevated px-3.5 py-2 text-xs dsw-shadow-card"
      }
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          {goal.phase === "complete" ? (
            <CheckCircle2 className="w-3.5 h-3.5 text-success shrink-0" />
          ) : goal.phase === "blocked" ? (
            <AlertCircle className="w-3.5 h-3.5 text-warning shrink-0" />
          ) : (
            <Target
              className={`w-3.5 h-3.5 shrink-0 ${
                goal.phase === "active" && isRunning
                  ? "text-accent animate-pulse"
                  : "text-accent"
              }`}
            />
          )}

          <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium shrink-0 ${phaseStyle}`}>
            {phaseLabel}
          </span>

          <span className="rounded-md border-[0.5px] border-bd-divider bg-surface/80 px-1.5 py-0.5 font-mono text-[10.5px] text-tx-muted tabular-nums shrink-0">
            {goal.roundsUsed}/{goal.maxGoalRounds}
          </span>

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
              className="flex-1 min-w-0 rounded-lg border border-bd-focus bg-canvas px-2 py-0.5 text-xs text-tx-primary focus:outline-none"
            />
          ) : (
            <span
              onDoubleClick={startEdit}
              className="truncate font-medium text-tx-primary"
              title={goal.objective}
            >
              {goal.objective}
            </span>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          {goal.phase === "active" && isRunning ? (
            <Tooltip content={t("goal.pauseBtn")}>
              <button
                type="button"
                onClick={() => void safeGoalAction("pause")}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer"
              >
                <Pause className="w-3 h-3" />
                <span>{t("goal.pauseBtn")}</span>
              </button>
            </Tooltip>
          ) : (
            goal.phase !== "complete" && (
              <Tooltip content={t("goal.resumeBtn")}>
                <button
                  type="button"
                  onClick={() => void handleResume()}
                  className="inline-flex items-center gap-1 rounded-lg bg-accent-subtle px-2 py-0.5 text-[11px] font-medium text-accent hover:opacity-90 cursor-pointer"
                >
                  <Play className="w-3 h-3" />
                  <span>{t("goal.resumeBtn")}</span>
                </button>
              </Tooltip>
            )
          )}

          <div
            className={`flex items-center gap-0.5 transition-opacity ${
              docked && isRunning
                ? "opacity-0 group-hover/goal:opacity-100 group-focus-within/goal:opacity-100"
                : "opacity-80 group-hover/goal:opacity-100"
            }`}
          >
            {goal.phase !== "complete" && (
              <>
                <Tooltip content={t("goal.editBtn")}>
                  <button
                    type="button"
                    onClick={startEdit}
                    className="p-1 rounded-lg text-tx-muted hover:bg-hover hover:text-tx-primary cursor-pointer"
                    aria-label={t("goal.editBtn")}
                  >
                    <Pencil className="w-3 h-3" />
                  </button>
                </Tooltip>
                <Tooltip content={t("goal.completeBtn")}>
                  <button
                    type="button"
                    onClick={() => void safeGoalAction("complete")}
                    className="p-1 rounded-lg text-tx-muted hover:bg-hover hover:text-success cursor-pointer"
                    aria-label={t("goal.completeBtn")}
                  >
                    <Check className="w-3.5 h-3.5" />
                  </button>
                </Tooltip>
              </>
            )}

            <Tooltip content={t("goal.clearBtn")}>
              <button
                type="button"
                onClick={() => void safeGoalAction("clear")}
                className="p-1 rounded-lg text-tx-muted hover:bg-hover hover:text-danger cursor-pointer"
                aria-label={t("goal.clearBtn")}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </Tooltip>
          </div>
        </div>
      </div>

      {actionError && (
        <div role="alert" className="mt-1.5 text-[11px] text-danger pl-5">
          {actionError}
        </div>
      )}

      {goal.phase === "blocked" && goal.blockedReason && (
        <div className="mt-1.5 text-[11px] text-warning pl-5">
          {goal.blockedReason}
        </div>
      )}
      {goal.phase === "complete" && goal.summary && (
        <div className="mt-1 text-[11px] text-tx-secondary pl-5 truncate" title={goal.summary}>
          {goal.summary}
        </div>
      )}
    </div>
  );
};
