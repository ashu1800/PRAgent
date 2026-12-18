import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, ListTodo } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { usePluginStore } from "@/stores/usePluginStore";
import { BUILTIN_TIMELINE_PLUGIN_ID } from "@/lib/plugins";
import { useI18n } from "@/lib/i18n";
import { normalizeTodoText, summarizeTodoList, todoStatusI18nKey } from "@/lib/todoList";
import { TodoChecklist } from "./TodoChecklist";

const ALL_DONE_FADE_MS = 900;
const ALL_DONE_HIDE_MS = 1250;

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
  const [fadingOut, setFadingOut] = useState(false);
  const [hiddenSessionId, setHiddenSessionId] = useState<string | null>(null);
  const sawIncompleteSessionRef = useRef<string | null>(null);

  useEffect(() => {
    setExpanded(false);
    sawIncompleteSessionRef.current = null;
    setFadingOut(false);
    setHiddenSessionId(null);
  }, [sessionId]);

  const items = todos ?? [];
  useEffect(() => {
    if (items.length === 0) setExpanded(false);
  }, [items.length]);

  const summary = useMemo(() => summarizeTodoList(items), [items]);

  useEffect(() => {
    if (!sessionId) {
      setFadingOut(false);
      return;
    }
    if (!summary.allCompleted) {
      sawIncompleteSessionRef.current = sessionId;
      setFadingOut(false);
      setHiddenSessionId((prev) => (prev === sessionId ? null : prev));
      return;
    }
    // 打开已完成会话时不闪现完成态。
    if (sawIncompleteSessionRef.current !== sessionId) {
      setFadingOut(false);
      setHiddenSessionId(sessionId);
      return;
    }
    const fadeTimer = window.setTimeout(() => setFadingOut(true), ALL_DONE_FADE_MS);
    const hideTimer = window.setTimeout(() => {
      setFadingOut(false);
      setExpanded(false);
      setHiddenSessionId(sessionId);
    }, ALL_DONE_HIDE_MS);
    return () => {
      window.clearTimeout(fadeTimer);
      window.clearTimeout(hideTimer);
    };
  }, [sessionId, summary.allCompleted]);

  const hiddenByCompletion =
    summary.allCompleted &&
    (hiddenSessionId === sessionId || sawIncompleteSessionRef.current !== sessionId);

  if (timelinePluginEnabled || items.length === 0 || hiddenByCompletion) return null;

  const current = summary.current;
  const toggleLabel = t(expanded ? "todo.collapse" : "todo.expand");

  return (
    <section
      data-todo-dock="true"
      data-todo-expanded={expanded ? "true" : "false"}
      data-todo-progress={`${summary.completed}/${summary.total}`}
      data-fading={fadingOut ? "true" : undefined}
      aria-label={t("todo.title")}
      className={`min-w-0 transition-opacity duration-300 ${fadingOut ? "opacity-0 pointer-events-none" : "opacity-100"}`}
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
