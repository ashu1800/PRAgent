import type { GoalState, TeamView, TimelineView } from "../types/ipc";

export type TaskReminderTarget =
  | { kind: "timeline"; treeId: string; taskId: string; createdAt: number }
  | { kind: "team"; taskId: string }
  | { kind: "goal"; id: string }
  | { kind: "approval" | "plan" | "question" | "failure"; id: string };

export interface TaskReminderItem {
  target: TaskReminderTarget;
  title?: string;
}

export const taskReminderKey = (target: TaskReminderTarget): string => JSON.stringify(target);

export function timelineBlockers(view?: TimelineView): TaskReminderItem[] {
  return (view?.trees ?? []).flatMap((tree) => tree.tasks.flatMap((task): TaskReminderItem[] =>
    task.status === "blocked" ? [{
      target: { kind: "timeline", treeId: tree.id, taskId: task.id, createdAt: task.createdAt },
      title: task.title,
    }] : []));
}

export function teamBlockers(view?: TeamView): TaskReminderItem[] {
  const tasks = view?.tasks ?? [];
  const completed = new Set(tasks.filter((task) => task.status === "completed").map((task) => task.id));
  return tasks.flatMap((task): TaskReminderItem[] =>
    task.status === "pending" && task.blockedBy.some((dependency) => !completed.has(dependency))
      ? [{ target: { kind: "team", taskId: task.id }, title: task.subject }] : []);
}

export function goalBlocker(goal?: GoalState | null): TaskReminderItem[] {
  return goal?.phase === "blocked" ? [{ target: { kind: "goal", id: goal.goalId }, title: goal.objective }] : [];
}

export interface TaskAttention {
  sessionId: string;
  sessionPath: string;
  items: TaskReminderItem[];
}

const ATTENTION_PRIORITY: Record<TaskReminderTarget["kind"], number> = {
  approval: 0,
  question: 1,
  plan: 2,
  failure: 3,
  goal: 4,
  timeline: 5,
  team: 6,
};

export function attentionPriority(kind: TaskReminderTarget["kind"]): number {
  return ATTENTION_PRIORITY[kind] ?? 99;
}

export function sortTaskReminderItems(items: TaskReminderItem[]): TaskReminderItem[] {
  return [...items].sort((left, right) => {
    const pDiff = attentionPriority(left.target.kind) - attentionPriority(right.target.kind);
    return pDiff !== 0
      ? pDiff
      : taskReminderKey(left.target).localeCompare(taskReminderKey(right.target));
  });
}

export function updateTaskAttention(
  entries: Record<string, TaskAttention>,
  sessionId: string,
  sessionPath: string,
  kinds: TaskReminderTarget["kind"][],
  incoming: TaskReminderItem[],
): Record<string, TaskAttention> {
  const previous = Object.prototype.hasOwnProperty.call(entries, sessionId) ? entries[sessionId] : undefined;
  const items = new Map((previous?.items ?? [])
    .filter(({ target }) => !kinds.includes(target.kind))
    .map((item) => [taskReminderKey(item.target), item]));
  for (const item of incoming) items.set(taskReminderKey(item.target), item);
  const nextItems = sortTaskReminderItems([...items.values()]);
  if (!previous && nextItems.length === 0) return entries;
  if (previous?.sessionPath === sessionPath && previous.items.length === nextItems.length && previous.items.every((item, index) => (
    item.title === nextItems[index].title && taskReminderKey(item.target) === taskReminderKey(nextItems[index].target)
  ))) return entries;
  if (nextItems.length) return { ...entries, [sessionId]: { sessionId, sessionPath, items: nextItems } };
  const next = { ...entries };
  delete next[sessionId];
  return next;
}
