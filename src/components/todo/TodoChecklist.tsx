import React from "react";
import { CheckCircle2, Circle } from "lucide-react";
import type { TodoItem } from "@/types/ipc";
import { normalizeTodoText, todoStatusI18nKey } from "@/lib/todoList";
import { useI18n } from "@/lib/i18n";

export interface TodoChecklistProps {
  todos: readonly TodoItem[];
  currentId?: string;
  compact?: boolean;
  className?: string;
}

/** Read-only todoList used by the composer dock and the `todo_write` tool card. */
export const TodoChecklist: React.FC<TodoChecklistProps> = ({
  todos,
  currentId,
  compact = false,
  className = "",
}) => {
  const { t } = useI18n();
  return (
    <ul
      data-todo-checklist="true"
      aria-label={t("todo.listLabel")}
      className={`min-w-0 space-y-1 ${className}`}
    >
      {todos.map((item) => {
        const done = item.status === "completed";
        const active = item.status === "in_progress";
        return (
          <li
            key={item.id}
            data-todo-id={item.id}
            data-todo-status={item.status}
            aria-current={item.id === currentId ? "step" : undefined}
            className={`flex min-w-0 items-start gap-2 transition-colors duration-[var(--ui-dur-base)] ease-[var(--ui-ease-out)] ${compact ? "text-[11px]" : "text-[12px]"} leading-5 aria-[current=step]:-mx-1.5 aria-[current=step]:rounded-md aria-[current=step]:bg-accent/10 aria-[current=step]:px-1.5`}
          >
            <span className="mt-[3px] inline-flex size-3.5 shrink-0 items-center justify-center">
              {done ? (
                <CheckCircle2
                  className="size-3.5 text-success transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)]"
                  strokeWidth={1.8}
                  aria-hidden="true"
                />
              ) : active ? (
                <span
                  aria-hidden="true"
                  className="relative inline-flex size-3.5 items-center justify-center"
                >
                  <span className="size-3 rounded-full border-[1.5px] border-accent/35" />
                  <span className="absolute size-1.5 rounded-full bg-accent motion-safe:animate-pulse" />
                </span>
              ) : (
                <Circle
                  className="size-3.5 text-tx-muted"
                  strokeWidth={1.6}
                  aria-hidden="true"
                />
              )}
            </span>
            <span
              className={`min-w-0 flex-1 break-words transition-colors duration-[var(--ui-dur-base)] ease-[var(--ui-ease-out)] ${
                done ? "text-tx-muted line-through decoration-tx-muted/60" : "text-tx-primary"
              }`}
            >
              {normalizeTodoText(item.content)}
            </span>
            <span className="sr-only">{t(todoStatusI18nKey(item.status))}</span>
            {active && (
              <span
                aria-hidden="true"
                className="mt-0.5 shrink-0 rounded-full bg-accent-subtle px-1.5 text-[11px] leading-4 font-medium text-accent"
              >
                {t("todo.status.inProgress")}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
};
