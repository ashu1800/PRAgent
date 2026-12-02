import React, { useEffect, useMemo, useState } from "react";
import { Bot, CheckCircle2, ExternalLink, Loader2, OctagonX } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import { bashCommandTitle, formatElapsedDuration } from "@/lib/agentHelpers";
import { GoalBanner } from "@/components/chat/GoalBanner";
import { TimelinePanel } from "@/components/timeline/TimelinePanel";
import { TeamBoard } from "./TeamBoard";
import { BashJobsPanel } from "./BashJobsPanel";
import { Tooltip } from "@/components/ui/Tooltip";

export const TasksPaneTab: React.FC<{ visible: boolean }> = ({ visible }) => {
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const liveTools = useSessionStore((s) => s.liveTools);
  const liveInlineBash = useSessionStore((s) => s.liveInlineBash);
  const subagentTree = useSessionStore((s) =>
    s.current?.sessionId ? s.subagentTrees[s.current.sessionId] : undefined
  );
  const openSubagentInspector = useSessionStore((s) => s.openSubagentInspector);
  const interruptSubagent = useSessionStore((s) => s.interruptSubagent);
  const { locale, t } = useI18n();

  const backgroundTasks = useMemo(() => {
    const tasks: Array<{ id: string; command: string; startedAt?: number }> = [];
    for (const [id, tool] of Object.entries(liveTools)) {
      if (tool.status === "running" && tool.toolName === "bash" && !tool.arguments.job_id && !tool.arguments.run_in_background) {
        tasks.push({
          id,
          command:
            bashCommandTitle(tool.arguments) ||
            (typeof tool.arguments.command === "string"
              ? tool.arguments.command
              : tool.output || "bash"),
          startedAt: tool.startedAt,
        });
      }
    }
    if (liveInlineBash) {
      tasks.push({
        id: "inline-bash",
        command: liveInlineBash.command,
        startedAt: liveInlineBash.startedAt,
      });
    }
    return tasks;
  }, [liveTools, liveInlineBash]);

  const runningSubagents =
    subagentTree?.subagents.filter((s) => s.status === "running").length ?? 0;
  const tickActive = backgroundTasks.length > 0 || runningSubagents > 0;
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!tickActive) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [tickActive]);

  const subagents = subagentTree?.subagents ?? [];

  return (
    <div className="flex h-full flex-col overflow-y-auto p-3 space-y-3 text-xs">
      <GoalBanner />
      {visible && sessionId && <BashJobsPanel key={sessionId} sessionId={sessionId} />}
      <TimelinePanel />
      <TeamBoard />

      <div className="rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] px-3 py-2.5 space-y-2">
        <div className="flex items-center justify-between">
          <span className="font-medium text-tx-primary">{t("tasks.pane.activity")}</span>
          <span className="font-mono text-[11px] text-tx-muted tabular-nums">
            {backgroundTasks.length + subagents.length}
          </span>
        </div>

        {backgroundTasks.length === 0 && subagents.length === 0 ? (
          <div className="flex items-center gap-2 py-1 text-[11px] text-tx-muted">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" strokeWidth={1.5} />
            <span>{t("tasks.pane.empty")}</span>
          </div>
        ) : (
          <div className="space-y-1.5">
            {backgroundTasks.map((task) => {
              const elapsed =
                task.startedAt !== undefined
                  ? formatElapsedDuration(Math.max(0, nowMs - task.startedAt), locale)
                  : "";
              return (
                <div
                  key={task.id}
                  className="flex items-center gap-2 rounded-[var(--ui-radius-pill)] bg-surface/60 px-2 py-1.5"
                >
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-tx-secondary" title={task.command}>
                    {task.command}
                  </span>
                  {elapsed && (
                    <span className="shrink-0 font-mono text-[10px] text-tx-muted tabular-nums">
                      {elapsed}
                    </span>
                  )}
                </div>
              );
            })}

            {subagents.map((sub) => {
              const isChildRunning = sub.status === "running";
              const epochStart = sub.startedAt || sub.createdAt;
              const elapsedLabel = isChildRunning
                ? formatElapsedDuration(Math.max(0, nowMs - epochStart), locale)
                : sub.finishedAt !== undefined
                  ? formatElapsedDuration(Math.max(0, sub.finishedAt - epochStart), locale)
                  : "";
              return (
                <div
                  key={sub.childId}
                  role="button"
                  tabIndex={0}
                  onClick={() => openSubagentInspector(sub.rootSessionId, sub.childId)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      openSubagentInspector(sub.rootSessionId, sub.childId);
                    }
                  }}
                  className="group flex items-center gap-2 rounded-[var(--ui-radius-pill)] bg-surface/60 px-2 py-1.5 hover:bg-hover transition-colors cursor-pointer"
                >
                  {isChildRunning ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                  ) : (
                    <Bot className="h-3.5 w-3.5 shrink-0 text-tx-tertiary" strokeWidth={1.5} />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[11.5px] font-medium text-tx-primary">{sub.name}</div>
                    <div className="truncate text-[10px] text-tx-muted" title={sub.label}>
                      {sub.label}
                    </div>
                  </div>
                  {elapsedLabel && (
                    <span className="shrink-0 font-mono text-[10px] text-tx-muted tabular-nums">
                      {elapsedLabel}
                    </span>
                  )}
                  {isChildRunning ? (
                    <Tooltip content={t("subagent.panel.interrupt")}>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void interruptSubagent(sub.rootSessionId, sub.childId);
                        }}
                        aria-label={t("subagent.panel.interrupt")}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-danger hover:bg-danger-bg transition-colors cursor-pointer"
                      >
                        <OctagonX className="h-3.5 w-3.5" />
                      </button>
                    </Tooltip>
                  ) : (
                    <ExternalLink className="h-3 w-3 shrink-0 text-tx-muted opacity-0 group-hover:opacity-100 transition-opacity" />
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
