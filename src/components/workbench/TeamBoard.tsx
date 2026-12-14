import React, { useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, Clock, FolderLock, Link2, Users } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { taskReminderKey } from "@/lib/taskReminders";
import { useSessionStore } from "@/stores/useSessionStore";
import { useSubagentStore } from "@/stores/useSubagentStore";
import { Tooltip } from "@/components/ui/Tooltip";
import { appToast } from "@/lib/toast";
import type { TeamTaskView } from "@/types/ipc";
import { TaskEvidenceSection } from "./TaskEvidenceSection";

function statusOrder(task: TeamTaskView): number {
  if (task.status === "in_progress") return 0;
  if (task.ready) return 1;
  if (task.status === "pending") return 2;
  return 3;
}

export const TeamBoard: React.FC = () => {
  const current = useSessionStore((s) => s.current);
  const setTeamEnabled = useSessionStore((s) => s.setTeamEnabled);
  const subagentTree = useSubagentStore((s) =>
    current?.sessionId ? s.subagentTrees[current.sessionId] : undefined
  );
  const openSubagentInspector = useSubagentStore((s) => s.openSubagentInspector);
  const { t } = useI18n();
  const [toggling, setToggling] = useState(false);
  const [filter, setFilter] = useState<"all" | "active" | "blocked">("all");

  // The backend always projects a teamView (enabled reflects the session mode override or the
  // settings default), so it is the single source of truth for the toggle.
  const enabled = current?.teamView?.enabled ?? false;
  const tasks = useMemo(
    () =>
      [...(current?.teamView?.tasks ?? [])].sort((a, b) => {
        const diff = statusOrder(a) - statusOrder(b);
        return diff !== 0 ? diff : a.id.localeCompare(b.id, undefined, { numeric: true });
      }),
    [current?.teamView?.tasks]
  );

  const childByNameOrId = useMemo(() => {
    const map = new Map<string, { rootSessionId: string; childId: string }>();
    for (const sub of subagentTree?.subagents ?? []) {
      map.set(sub.childId, { rootSessionId: sub.rootSessionId, childId: sub.childId });
      map.set(sub.name, { rootSessionId: sub.rootSessionId, childId: sub.childId });
    }
    return map;
  }, [subagentTree?.subagents]);

  if (!current) return null;

  const handleToggle = async () => {
    if (toggling) return;
    setToggling(true);
    try {
      await setTeamEnabled(!enabled);
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setToggling(false);
    }
  };

  return (
    <div className="pragent-team-board rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] px-3 py-2.5 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <Users className="h-3.5 w-3.5 shrink-0 text-accent" strokeWidth={1.6} />
          <span className="font-medium text-tx-primary truncate">{t("team.board.title")}</span>
          {tasks.length > 0 && (
            <span className="font-mono text-[11px] text-tx-muted tabular-nums">
              {tasks.filter((item) => item.status === "completed").length}/{tasks.length}
            </span>
          )}
        </div>

        <Tooltip content={t("team.board.toggleTip")}>
          <button
            type="button"
            disabled={toggling}
            aria-pressed={enabled}
            onClick={() => void handleToggle()}
            className={`pragent-team-toggle shrink-0 rounded-full border px-2 py-0.5 text-[10.5px] font-medium transition-colors cursor-pointer ${
              enabled
                ? "border-accent/40 bg-accent-subtle text-accent hover:bg-accent/15"
                : "border-bd-subtle bg-surface text-tx-muted hover:text-tx-secondary"
            }`}
          >
            {enabled ? t("team.board.modeOn") : t("team.board.modeOff")}
          </button>
        </Tooltip>
      </div>

      {tasks.length === 0 ? (
        <p className="text-[11px] leading-relaxed text-tx-muted">{t("team.board.empty")}</p>
      ) : (
        <div className="space-y-1.5">
          <div className="flex items-center gap-1">
            {(
              [
                { id: "all", labelKey: "team.board.filterAll" },
                { id: "active", labelKey: "team.board.filterActive" },
                { id: "blocked", labelKey: "team.board.filterBlocked" },
              ] as const
            ).map((f) => {
              const active = filter === f.id;
              return (
                <button
                  key={f.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setFilter(f.id)}
                  className={`rounded-full px-2 py-0.5 text-[10.5px] transition-colors cursor-pointer ${
                    active
                      ? "bg-active font-medium text-tx-primary"
                      : "text-tx-muted hover:bg-hover hover:text-tx-secondary"
                  }`}
                >
                  {t(f.labelKey)}
                </button>
              );
            })}
          </div>
          {tasks
            .filter((task) => {
              if (filter === "active") return task.status === "in_progress" || task.ready;
              if (filter === "blocked") return task.status === "pending" && !task.ready;
              return true;
            })
            .map((task) => {
            const ownerLabel = task.ownerName || task.ownerId || "";
            const subRef =
              (task.ownerId ? childByNameOrId.get(task.ownerId) : undefined) ??
              (task.ownerName ? childByNameOrId.get(task.ownerName) : undefined);
            const statusLabel =
              task.status === "completed"
                ? t("team.board.status.completed")
                : task.status === "in_progress"
                  ? t("team.board.status.in_progress")
                  : task.ready
                    ? t("team.board.status.ready")
                    : t("team.board.status.blocked");
            const statusBadgeClass =
              task.status === "completed"
                ? "bg-success-bg text-success"
                : task.status === "in_progress"
                  ? "bg-accent-subtle text-accent"
                  : task.ready
                    ? "bg-surface text-tx-primary border border-bd-subtle"
                    : "bg-warning-bg text-warning";

            return (
              <div
                key={task.id}
                tabIndex={-1}
                data-task-reminder={taskReminderKey({ kind: "team", taskId: task.id })}
                className="rounded-xl border-[0.5px] border-bd-subtle bg-surface/60 px-2.5 py-2 space-y-1"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-mono text-[10px] text-tx-muted">
                        {task.id} · r{task.revision}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0 text-[10px] leading-4 font-medium ${statusBadgeClass}`}
                      >
                        {task.status === "completed" ? (
                          <CheckCircle2 className="h-2.5 w-2.5" />
                        ) : (
                          <Clock className="h-2.5 w-2.5" />
                        )}
                        {statusLabel}
                      </span>
                      {ownerLabel && (
                        <button
                          type="button"
                          disabled={!subRef}
                          onClick={() => {
                            if (subRef) {
                              openSubagentInspector(subRef.rootSessionId, subRef.childId);
                            }
                          }}
                          className={`rounded-md bg-elevated px-1.5 py-0 text-[10px] font-mono text-tx-secondary ${
                            subRef
                              ? "hover:text-accent hover:bg-hover cursor-pointer"
                              : "cursor-default"
                          }`}
                        >
                          @{ownerLabel}
                        </button>
                      )}
                    </div>
                    <div className="mt-0.5 text-[12px] font-medium text-tx-primary break-words">
                      {task.subject}
                    </div>
                  </div>
                </div>

                {task.blockedBy.length > 0 && (
                  <div className="flex items-center gap-1 flex-wrap text-[10.5px] text-tx-muted">
                    <Link2 className="h-3 w-3 shrink-0" />
                    <span>{t("team.board.blockedBy")}:</span>
                    {task.blockedBy.map((dep) => (
                      <span
                        key={dep}
                        className="rounded bg-elevated px-1 py-0 font-mono text-[10px] text-tx-secondary"
                      >
                        {dep}
                      </span>
                    ))}
                  </div>
                )}

                {task.writeScopes.length > 0 && (
                  <div className="flex items-center gap-1 flex-wrap text-[10.5px] text-tx-muted">
                    <FolderLock className="h-3 w-3 shrink-0" />
                    {task.writeScopes.map((scope) => (
                      <span
                        key={scope}
                        className="break-all rounded bg-code px-1 py-0 font-mono text-[10px] text-tx-secondary"
                      >
                        {scope}
                      </span>
                    ))}
                  </div>
                )}

                {task.writeScopeWarnings.length > 0 && (
                  <div className="flex items-start gap-1 text-[10.5px] text-warning">
                    <AlertTriangle className="h-3 w-3 mt-0.5 shrink-0" />
                    <span className="break-words">
                      {t("team.board.scopeOverlap")}: {task.writeScopeWarnings.join("; ")}
                    </span>
                  </div>
                )}
                <TaskEvidenceSection key={JSON.stringify([current.sessionId, current.activeLeafId, task.id, task.revision])}
                  sessionId={current.sessionId} target={{ kind: "team", taskId: task.id }} />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
