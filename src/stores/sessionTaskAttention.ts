import {
  goalBlocker,
  teamBlockers,
  timelineBlockers,
  updateTaskAttention,
  type TaskAttention,
  type TaskReminderItem,
} from "../lib/taskReminders.ts";
import type { GoalState, TeamView, TimelineView } from "../types/ipc.ts";
import type { SessionRunStatus } from "./sessionRunState.ts";

interface CurrentSessionTaskState {
  sessionId: string;
  sessionPath: string;
  timelineView?: TimelineView;
  teamView?: TeamView;
  goalState?: GoalState | null;
}

interface TaskAttentionSyncState {
  current: CurrentSessionTaskState | null;
  taskAttention: Record<string, TaskAttention>;
}

type TaskAttentionSubscriber = (
  state: TaskAttentionSyncState,
  previous: TaskAttentionSyncState,
) => void;

const CURRENT_TASK_KINDS = ["timeline", "team", "goal"] as const;

export const RUN_TASK_KINDS = ["approval", "plan", "question", "failure"] as const;

function currentTaskAttention(
  taskAttention: Record<string, TaskAttention>,
  current: CurrentSessionTaskState,
): Record<string, TaskAttention> {
  return updateTaskAttention(
    taskAttention,
    current.sessionId,
    current.sessionPath,
    [...CURRENT_TASK_KINDS],
    [
      ...timelineBlockers(current.timelineView),
      ...teamBlockers(current.teamView),
      ...goalBlocker(current.goalState),
    ],
  );
}

/** Builds the active run's approval, plan, question, and failure reminder items. */
export function runTaskAttentionItems(run: SessionRunStatus): TaskReminderItem[] {
  const items: TaskReminderItem[] = [];
  if (run.pendingToolApproval) {
    items.push({ target: { kind: "approval", id: run.pendingToolApproval.approvalId } });
  }
  if (run.pendingPlanReview) {
    items.push({ target: { kind: "plan", id: run.pendingPlanReview.reviewId } });
  }
  if (run.pendingUserQuestion) {
    items.push({ target: { kind: "question", id: run.pendingUserQuestion.requestId } });
  }
  if (run.lastError && run.lastRunStatus === "error" && run.runId) {
    items.push({ target: { kind: "failure", id: run.runId } });
  }
  return items;
}

/** Mirrors blockers from the open session's task views into sidebar attention state. */
export function installCurrentSessionTaskAttention(
  subscribe: (listener: TaskAttentionSubscriber) => () => void,
  setTaskAttention: (attention: Record<string, TaskAttention>) => void,
): () => void {
  return subscribe((state, previous) => {
    const current = state.current;
    if (
      !current ||
      (current.sessionId === previous.current?.sessionId &&
        current.timelineView === previous.current.timelineView &&
        current.teamView === previous.current.teamView &&
        current.goalState === previous.current.goalState)
    ) return;

    const next = currentTaskAttention(state.taskAttention, current);
    if (next !== state.taskAttention) setTaskAttention(next);
  });
}
