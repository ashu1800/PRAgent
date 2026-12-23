import React from "react";
import { ArrowUpRight, Check, ChevronRight, Clock, GitBranch } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { Tooltip } from "@/components/ui/Tooltip";
import { useConfigStore } from "@/stores/useConfigStore";
import { formatProgress } from "@/lib/timeline";
import type { TimelineTaskReceipt, TimelineTaskStatus } from "@/types/ipc";

interface TaskReceiptCardProps {
  receipt: TimelineTaskReceipt;
  onOpenTask?: (treeId: string, taskId?: string) => void;
}

const STATUS_BADGE_CLASS: Partial<Record<TimelineTaskStatus, string>> = {
  blocked: "bg-warning-bg text-warning",
  paused: "bg-surface text-tx-secondary border border-bd-subtle",
  retired: "bg-surface text-tx-muted line-through",
};

export const TaskReceiptCard: React.FC<TaskReceiptCardProps> = ({
  receipt,
  onOpenTask,
}) => {
  const { locale, t } = useI18n();
  const decimals = (useConfigStore((s) => s.bundle?.effectiveSettings.timeline?.progressDecimals) ??
    2) as 0 | 1 | 2 | 3;

  const pct = (val: number) => `${formatProgress(val, decimals)}%`;
  const change = (before: number, after: number) =>
    pct(before) === pct(after) ? pct(after) : `${pct(before)} → ${pct(after)}`;

  const gap = receipt.previousAt == null ? null : Math.max(0, receipt.at - receipt.previousAt);
  const minutes = gap === null ? 0 : Math.floor(gap / 60_000);
  const hours = Math.floor(minutes / 60);
  const duration =
    minutes < 1
      ? `< 1 ${t("tl.minutes")}`
      : [
          hours > 0 ? `${hours} ${t("tl.hours")}` : "",
          minutes % 60 > 0 ? `${minutes % 60} ${t("tl.minutes")}` : "",
        ]
          .filter(Boolean)
          .join(" ");

  return (
    <section
      className="rounded-xl border border-bd-subtle bg-elevated/60 p-3 text-xs space-y-2.5"
      aria-label={receipt.title}
    >
      <header className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-tx-primary">
          <GitBranch className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span className="truncate" title={receipt.title}>
            {receipt.title}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1 font-mono text-[11.5px] font-semibold text-tx-primary tabular-nums">
          {pct(receipt.before) !== pct(receipt.after) && (
            <>
              <span className="text-tx-muted font-normal">{pct(receipt.before)}</span>
              <ChevronRight className="h-3 w-3 text-tx-muted" />
            </>
          )}
          <span className={receipt.after > receipt.before ? "text-success" : "text-accent"}>
            {pct(receipt.after)}
          </span>
          {onOpenTask && (
            <Tooltip content={t("tl.openTaskTree")}>
              <button
                type="button"
                onClick={() => onOpenTask(receipt.tree)}
                aria-label={t("tl.openTaskTree")}
                className="ml-1 flex h-5 w-5 items-center justify-center rounded-md text-tx-muted hover:bg-hover hover:text-tx-primary cursor-pointer"
              >
                <ArrowUpRight className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          )}
        </div>
      </header>

      <div className="flex items-center justify-between gap-2 text-[11px] text-tx-muted">
        <span className="min-w-0 truncate">{receipt.branch ?? ""}</span>
        <span className="shrink-0 whitespace-nowrap" title={new Date(receipt.at).toLocaleString(locale)}>
          {new Date(receipt.at).toLocaleTimeString(locale, {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          })}
          {gap !== null && ` · ${t("tl.taskUpdateGap", { duration })}`}
        </span>
      </div>

      <ul className="space-y-1">
        {receipt.tasks.map((task) => {
          const statusKey = `tl.status.${task.status}` as const;
          return (
            <li key={task.id}>
              <button
                type="button"
                disabled={!onOpenTask}
                onClick={onOpenTask ? () => onOpenTask(receipt.tree, task.id) : undefined}
                className={`flex w-full items-center gap-2 rounded-lg bg-surface/70 px-2.5 py-1.5 text-left transition-colors ${
                  onOpenTask ? "hover:bg-hover cursor-pointer" : "cursor-default"
                }`}
              >
                <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                  {task.status === "done" ? (
                    <Check className="h-3.5 w-3.5 text-success" />
                  ) : task.status === "active" ? (
                    <Clock className="h-3.5 w-3.5 text-accent" />
                  ) : (
                    <span
                      className={`h-2 w-2 rounded-full ${
                        task.status === "blocked"
                          ? "bg-warning"
                          : task.status === "paused"
                            ? "bg-tx-tertiary"
                            : "bg-tx-muted/50"
                      }`}
                    />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[11.5px] font-medium text-tx-primary">
                    {task.title}
                  </div>
                  {task.note && (
                    <div className="truncate text-[11px] text-tx-muted" title={task.note}>
                      {task.note}
                    </div>
                  )}
                </div>
                {STATUS_BADGE_CLASS[task.status] && (
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 text-[11px] ${STATUS_BADGE_CLASS[task.status]}`}
                  >
                    {t(statusKey)}
                  </span>
                )}
                <span className="shrink-0 font-mono text-[11px] text-tx-muted tabular-nums">
                  {change(task.before, task.after)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      {receipt.total > receipt.tasks.length && onOpenTask && (
        <button
          type="button"
          onClick={() => onOpenTask(receipt.tree)}
          className="inline-flex items-center gap-1 text-[11px] font-medium text-accent hover:underline cursor-pointer"
        >
          <span>{t("tl.taskUpdateMore", { count: receipt.total - receipt.tasks.length })}</span>
          <ArrowUpRight className="h-3 w-3" />
        </button>
      )}
    </section>
  );
};
