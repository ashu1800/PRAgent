import type { TodoItem, TodoStatus } from "../types/ipc.ts";

export const TODO_WRITE_TOOL_NAME = "todo_write";

export type TodoStatusI18nKey =
  | "todo.status.pending"
  | "todo.status.inProgress"
  | "todo.status.completed";

export interface TodoListSummary {
  total: number;
  pending: number;
  inProgress: number;
  completed: number;
  /** Completed fraction in the range 0..1; 0 for an empty list. */
  progress: number;
  allCompleted: boolean;
  /** First in-progress item, otherwise the first pending item, otherwise null. */
  current: TodoItem | null;
}

export function summarizeTodoList(
  todos: readonly TodoItem[] | null | undefined
): TodoListSummary {
  const list = todos ?? [];
  let pending = 0;
  let inProgress = 0;
  let completed = 0;
  let current: TodoItem | null = null;
  let firstPending: TodoItem | null = null;

  for (const item of list) {
    if (item.status === "completed") {
      completed += 1;
    } else if (item.status === "in_progress") {
      inProgress += 1;
      if (!current) current = item;
    } else {
      pending += 1;
      if (!firstPending) firstPending = item;
    }
  }

  return {
    total: list.length,
    pending,
    inProgress,
    completed,
    progress: list.length > 0 ? completed / list.length : 0,
    allCompleted: list.length > 0 && completed === list.length,
    current: current ?? firstPending,
  };
}

export function normalizeTodoText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function todoStatusI18nKey(status: TodoStatus): TodoStatusI18nKey {
  switch (status) {
    case "pending":
      return "todo.status.pending";
    case "in_progress":
      return "todo.status.inProgress";
    case "completed":
      return "todo.status.completed";
  }
}
