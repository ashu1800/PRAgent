import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ListTodo, LocateFixed } from "lucide-react";
import { Collapse } from "@/components/ui/Collapse";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import { normalizeTodoText, summarizeTodoList, todoStatusI18nKey } from "@/lib/todoList";
import { TodoChecklist } from "./TodoChecklist";

const ALL_DONE_FADE_MS = 900;
const ALL_DONE_HIDE_MS = 1250;

// 只移动明细自己的滚动条，避免 scrollIntoView 连带滚动聊天记录。
function revealCurrent(details: HTMLDivElement) {
  const row = details.querySelector<HTMLElement>('[aria-current="step"]');
  if (row) {
    details.scrollTop = row.offsetTop - Math.max(0, (details.clientHeight - row.offsetHeight) / 2);
  }
}

/** 显示在输入框上方的只读待办栏。 */
export const TodoDock: React.FC = () => {
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const todos = useSessionStore((s) => s.current?.todoList);
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [edges, setEdges] = useState({ up: false, down: false });
  const overflowing = edges.up || edges.down;
  const detailsId = useId();
  const detailsRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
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

  const visible = items.length > 0 && !hiddenByCompletion;
  const detailsOpen = visible && expanded;

  const syncEdges = () => {
    const details = detailsRef.current;
    if (!details) return;
    const top = Math.round(details.scrollTop);
    const up = top > 0;
    const down = top + details.clientHeight < details.scrollHeight;
    setEdges((prev) => (prev.up === up && prev.down === down ? prev : { up, down }));
  };

  useLayoutEffect(() => {
    const details = detailsRef.current;
    if (!details || !detailsOpen) return;
    // 只在展开时定位，后续进度更新不打断用户翻看其他条目。
    revealCurrent(details);
    syncEdges();
    const observer = new ResizeObserver(syncEdges);
    observer.observe(details);
    if (details.firstElementChild) observer.observe(details.firstElementChild);
    return () => observer.disconnect();
  }, [detailsOpen]);

  const current = summary.current;
  const toggleLabel = t(expanded ? "todo.collapse" : "todo.expand");

  return (
    <Collapse open={visible} durationMs={fadingOut ? 220 : 180}>
      <section
        data-todo-dock="true"
        data-todo-expanded={expanded ? "true" : "false"}
        data-todo-progress={`${summary.completed}/${summary.total}`}
        data-fading={fadingOut ? "true" : undefined}
        aria-label={t("todo.title")}
        onKeyDown={(event) => {
          if (!expanded || event.key !== "Escape" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          setExpanded(false);
          toggleRef.current?.focus({ preventScroll: true });
        }}
        className={`min-w-0 transition-opacity duration-300 ${fadingOut ? "opacity-0 pointer-events-none" : "opacity-100"}`}
      >
        <div className="@container relative flex min-h-8 min-w-0 items-center gap-2 px-3 text-xs">
          <button
            ref={toggleRef}
            type="button"
            aria-expanded={expanded}
            aria-controls={expanded ? detailsId : undefined}
            aria-label={toggleLabel}
            title={toggleLabel}
            onClick={() => setExpanded((value) => !value)}
            className="peer flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-1.5 text-left after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:inset-ring-1 focus-visible:after:inset-ring-accent"
          >
            <ListTodo className="size-3.5 shrink-0 text-accent" strokeWidth={1.75} aria-hidden="true" />
            <span className="shrink-0 font-medium text-tx-primary">{t("todo.title")}</span>
            <span className="shrink-0 font-mono text-[11px] text-tx-secondary tabular-nums">
              {t("todo.progress", { completed: summary.completed, total: summary.total })}
            </span>
            <span
              aria-hidden="true"
              className="pragent-todo-track hidden h-1 min-w-[44px] flex-1 overflow-hidden rounded-full bg-elevated @min-[360px]:block"
            >
              <span
                className="pragent-todo-fill block h-full w-full origin-left rounded-full bg-accent transition-transform duration-[var(--ui-dur-base)] ease-[var(--ui-ease-out)]"
                style={{ transform: `scaleX(${Math.max(0, Math.min(1, summary.progress))})` }}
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
          </button>
          {expanded && overflowing && current && (
            <button
              type="button"
              aria-controls={detailsId}
              aria-label={t("todo.locateCurrent")}
              title={t("todo.locateCurrent")}
              onClick={() => revealCurrent(detailsRef.current!)}
              className="relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary focus-visible:outline-2 focus-visible:outline-bd-focus"
            >
              <LocateFixed className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              <span className="hidden @min-[420px]:inline">{t("todo.locateCurrent")}</span>
            </button>
          )}
          <span className="pointer-events-none inline-flex size-5 shrink-0 items-center justify-center rounded-md text-tx-muted transition-colors peer-hover:bg-hover peer-hover:text-tx-primary">
            <ChevronDown
              className={`size-3.5 transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${expanded ? "rotate-180" : ""}`}
              strokeWidth={1.7}
              aria-hidden="true"
            />
          </span>
        </div>
        <Collapse open={expanded}>
          <div className="pragent-todo-details border-t border-bd-subtle/75 bg-canvas/35">
            <div
              ref={detailsRef}
              id={detailsId}
              data-todo-details="true"
              data-scroll-up={edges.up}
              data-scroll-down={edges.down}
              onScroll={syncEdges}
              role="group"
              aria-label={t("todo.listLabel")}
              tabIndex={overflowing ? 0 : undefined}
              onKeyDown={(event) => {
                // 清单内向上翻页不应解除会话的自动跟随。
                if (["ArrowUp", "PageUp", "Home", " "].includes(event.key)) event.stopPropagation();
              }}
              className={`pragent-scroll-fade-y relative max-h-[min(22vh,12rem)] overflow-y-auto px-3 py-2 [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-bd-focus ${overflowing ? "overscroll-contain" : ""}`}
            >
              <TodoChecklist todos={items} currentId={current?.id} />
            </div>
          </div>
        </Collapse>
      </section>
    </Collapse>
  );
};
