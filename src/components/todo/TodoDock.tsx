import React, { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronUp, ListTodo } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { usePluginStore } from "@/stores/usePluginStore";
import { BUILTIN_TIMELINE_PLUGIN_ID } from "@/lib/plugins";
import { useI18n } from "@/lib/i18n";
import { normalizeTodoText, summarizeTodoList, todoStatusI18nKey } from "@/lib/todoList";
import { TodoChecklist } from "./TodoChecklist";

/** Built-in read-only todoList bar shown above the composer while Timeline is disabled. */
export const TodoDock: React.FC = () => {
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const todos = useSessionStore((s) => s.current?.todoList);
  const timelinePluginEnabled = usePluginStore((s) =>
    s.plugins.some(
      (plugin) =>
        plugin.id === BUILTIN_TIMELINE_PLUGIN_ID &&
        plugin.isBuiltin &&
        plugin.enabled
    )
  );
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setExpanded(false);
  }, [sessionId]);

  const items = todos ?? [];
  useEffect(() => {
    if (items.length === 0) setExpanded(false);
  }, [items.length]);

  const summary = useMemo(() => summarizeTodoList(items), [items]);

  if (timelinePluginEnabled || items.length === 0) return null;

  const current = summary.current;
  const toggleLabel = t(expanded ? "todo.collapse" : "todo.expand");

  return (
    <section
      data-todo-dock="true"
      data-todo-expanded={expanded ? "true" : "false"}
      data-todo-progress={`${summary.completed}/${summary.total}`}
      aria-label={t("todo.title")}
      className="min-w-0"
    >
      <div className="flex min-w-0 items-center gap-2 px-3 py-1.5 text-xs">
        <ListTodo
          className="size-3.5 shrink-0 text-accent"
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={toggleLabel}
          title={toggleLabel}
          onClick={() => setExpanded((value) => !value)}
          className="group flex min-w-0 flex-1 items-center gap-2.5 rounded-md text-left cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/50"
        >
          <span className="shrink-0 font-medium text-tx-primary">{t("todo.title")}</span>
          <span className="shrink-0 font-mono text-[11px] text-tx-secondary tabular-nums">
            {t("todo.progress", { completed: summary.completed, total: summary.total })}
          </span>
          <span
            aria-hidden="true"
            className="pragent-todo-track hidden h-1 min-w-[44px] flex-1 overflow-hidden rounded-full bg-elevated min-[420px]:block"
          >
            <span
              className="pragent-todo-fill block h-full rounded-full bg-accent transition-[width] duration-200"
              style={{ width: `${Math.round(summary.progress * 100)}%` }}
            />
          </span>
          {summary.allCompleted ? (
            <span className="shrink-0 text-[11px] font-medium text-success">
              {t("todo.allDone")}
            </span>
          ) : current ? (
            <span className="min-w-0 flex-1 truncate text-[11px] text-tx-secondary">
              <span className="sr-only">{t(todoStatusI18nKey(current.status))}: </span>
              {normalizeTodoText(current.content)}
            </span>
          ) : null}
          <span className="ml-auto inline-flex size-5 shrink-0 items-center justify-center rounded-md text-tx-muted transition-colors group-hover:bg-hover group-hover:text-tx-primary">
            {expanded ? (
              <ChevronUp className="size-3.5" strokeWidth={1.7} aria-hidden="true" />
            ) : (
              <ChevronDown className="size-3.5" strokeWidth={1.7} aria-hidden="true" />
            )}
          </span>
        </button>
      </div>
      {expanded && (
        <div
          data-todo-details="true"
          className="pragent-todo-details border-t border-bd-subtle/75 bg-canvas/35 px-3 py-2"
        >
          <TodoChecklist todos={items} />
        </div>
      )}
    </section>
  );
};
