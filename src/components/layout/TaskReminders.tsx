import { useEffect, useId, useRef, useState } from "react";
import { Bell, ChevronRight } from "lucide-react";
import { useI18n, type I18nKey } from "@/lib/i18n";
import { attentionPriority, taskReminderKey, type TaskAttention, type TaskReminderTarget } from "@/lib/taskReminders";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionStore } from "@/stores/useSessionStore";

const labels = {
  timeline: "taskReminders.blocked", team: "taskReminders.blocked", goal: "taskReminders.blocked",
  approval: "taskReminders.approval", plan: "taskReminders.plan", question: "taskReminders.question", failure: "taskReminders.failure",
} satisfies Record<TaskReminderTarget["kind"], I18nKey>;

function focusReminder(target: TaskReminderTarget): boolean {
  const anchor = taskReminderKey(target);
  const cards = document.querySelectorAll<HTMLElement>(`[data-task-reminder=${CSS.escape(anchor)}]`);
  const card = Array.from(cards).find((element) => element.getClientRects().length > 0);
  if (!card) return false;
  card.focus({ preventScroll: true });
  card.scrollIntoView({ block: "nearest" });
  return true;
}

export function TaskReminders() {
  const { t } = useI18n();
  const attention = useSessionStore((state) => state.taskAttention);
  const sessions = useSessionStore((state) => state.sessions);
  const timelineEnabled = useConfigStore((state) => state.bundle?.effectiveSettings.timeline?.enabled !== false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const openRef = useRef(open);
  openRef.current = open;
  const openReqSeqRef = useRef(0);
  const groups = Object.values(attention)
    .map((group) => ({
      ...group,
      items: timelineEnabled ? group.items : group.items.filter((item) => item.target.kind !== "timeline"),
    }))
    .filter((group) => group.items.length > 0)
    .sort((a, b) => attentionPriority(a.items[0].target.kind) - attentionPriority(b.items[0].target.kind));
  const count = groups.reduce((total, group) => total + group.items.length, 0);

  useEffect(() => {
    if (!open) return;
    function onPointer(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [open]);

  async function openTarget(group: TaskAttention, target: TaskReminderTarget) {
    if (busy) return;
    const reqSeq = ++openReqSeqRef.current;
    setBusy(true);
    setError(false);
    try {
      const session = useSessionStore.getState();
      const current = session.current?.sessionId === group.sessionId
        ? session.current : await session.openSession(group.sessionPath);
      if (!openRef.current || openReqSeqRef.current !== reqSeq) return;
      const latest = useSessionStore.getState();
      if (current?.sessionId !== group.sessionId || latest.current?.sessionId !== group.sessionId
        || !latest.taskAttention[group.sessionId]?.items.some((item) => taskReminderKey(item.target) === taskReminderKey(target))) {
        throw new Error();
      }
      if (target.kind === "timeline" || target.kind === "team" || target.kind === "goal") {
        useAppStore.getState().setActiveWorkbenchTab("tasks");
        if (target.kind === "timeline") {
          latest.setTimelineUi({ treeId: target.treeId, tab: "tasks", detail: { kind: "task", tree: target.treeId, task: target.taskId } });
        }
      }
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      if (!openRef.current || openReqSeqRef.current !== reqSeq) return;
      if (useSessionStore.getState().current?.sessionId !== group.sessionId || !focusReminder(target)) throw new Error();
      setOpen(false);
    } catch {
      if (openRef.current && openReqSeqRef.current === reqSeq) setError(true);
    } finally {
      if (openReqSeqRef.current === reqSeq) setBusy(false);
    }
  }

  return (
    <div ref={root} data-tauri-drag-region="false" className="relative shrink-0" onKeyDown={(event) => {
      if (event.key !== "Escape" || !open) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    }}>
      <button ref={trigger} type="button" aria-label={t("taskReminders.count", { count })} aria-expanded={open} aria-controls={open ? panelId : undefined} title={t("taskReminders.title")}
        onClick={() => { setOpen(!open); setError(false); }}
        className="relative grid size-7 place-items-center rounded-full text-tx-secondary hover:bg-hover hover:text-tx-primary focus-visible:outline-2 focus-visible:outline-bd-focus">
        <Bell className="size-[18px]" aria-hidden="true" />
        {count > 0 && <span aria-hidden="true" className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-warning" />}
      </button>
      {open && (
        <section id={panelId} aria-label={t("taskReminders.title")} className="pragent-animate-popover fixed right-3 top-[var(--ui-titlebar-h)] z-50 w-[min(22rem,calc(100vw-1.5rem))] rounded-xl border border-bd-strong bg-elevated p-3 text-xs text-tx-primary dsw-shadow-popover">
          <h2 className="text-sm font-semibold">{t("taskReminders.title")}</h2>
          {count === 0 && <p className="mt-2 text-tx-secondary">{t("taskReminders.empty")}</p>}
          {error && <p role="alert" className="mt-2 text-danger">{t("taskReminders.unavailable")}</p>}
          <div className="mt-2 max-h-[min(26rem,60vh)] space-y-3 overflow-y-auto overscroll-contain">
            {groups.map((group) => {
              const session = sessions.find((item) => item.sessionId === group.sessionId);
              return (
                <div key={group.sessionId}>
                  <h3 className="mb-1 break-words font-medium text-tx-secondary">{session?.name || session?.previewText || t("taskReminders.session")}</h3>
                  <ul className="space-y-1">
                    {group.items.map(({ target, title }) => (
                      <li key={taskReminderKey(target)}>
                        <button type="button" disabled={busy} onClick={() => void openTarget(group, target)} className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left hover:bg-hover focus-visible:outline-2 focus-visible:outline-bd-focus disabled:opacity-60">
                          <span className={target.kind === "failure" ? "text-danger" : "text-warning"}>{t(labels[target.kind])}</span>
                          {title && <span className="min-w-0 flex-1 break-words">{title}</span>}
                          <ChevronRight className="ml-auto size-3 shrink-0 text-tx-secondary" aria-hidden="true" />
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
