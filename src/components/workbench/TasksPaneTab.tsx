import React, { useMemo } from "react";
import { Bot, CheckCircle2, ExternalLink, Loader2, OctagonX } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useSubagentStore } from "@/stores/useSubagentStore";
import { useI18n } from "@/lib/i18n";
import { appToast } from "@/lib/toast";
import { bashCommandTitle } from "@/lib/agentHelpers";
import { GoalBanner } from "@/components/chat/GoalBanner";
import { BuiltinPluginPanel } from "@/components/plugins/BuiltinPluginPanel";
import { BUILTIN_TIMELINE_PLUGIN_ID } from "@/lib/plugins";
import { usePluginStore } from "@/stores/usePluginStore";
import { TeamBoard } from "./TeamBoard";
import { RecoveredBashJobsPanel } from "./BashJobsPanel";
import { Tooltip } from "@/components/ui/Tooltip";
import { LiveElapsedDuration } from "@/components/ui/LiveElapsedDuration";

export const TasksPaneTab: React.FC<{ visible: boolean }> = ({ visible }) => {
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const timelinePlugin = usePluginStore((s) => s.plugins.find((plugin) => plugin.id === BUILTIN_TIMELINE_PLUGIN_ID));
  const liveTools = useSessionStore((s) => s.liveTools);
  const liveInlineBash = useSessionStore((s) => s.liveInlineBash);
  const subagentTree = useSubagentStore((s) =>
    sessionId ? s.subagentTrees[sessionId] : undefined
  );
  const openSubagentInspector = useSubagentStore((s) => s.openSubagentInspector);
  const interruptSubagent = useSubagentStore((s) => s.interruptSubagent);
  const { t } = useI18n();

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

  const subagents = subagentTree?.subagents ?? [];

  return (
    <div className="mx-auto flex h-full w-full max-w-[1280px] min-w-0 flex-col space-y-3 overflow-y-auto p-3 text-xs @min-[760px]:p-5">
      <GoalBanner />
      {visible && sessionId && <RecoveredBashJobsPanel key={sessionId} sessionId={sessionId} />}
      {timelinePlugin && <BuiltinPluginPanel plugin={timelinePlugin} />}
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
            {backgroundTasks.map((task) => (
              <div
                key={task.id}
                className="flex items-center gap-2 rounded-[var(--ui-radius-pill)] bg-surface/60 px-2 py-1.5"
              >
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-tx-secondary" title={task.command}>
                  {task.command}
                </span>
                <LiveElapsedDuration startedAt={task.startedAt} active />
              </div>
            ))}

            {subagents.map((sub) => {
              const isChildRunning = sub.status === "running";
              const epochStart = sub.startedAt || sub.createdAt;
              return (
                <div
                  key={sub.childId}
                  className="group relative flex items-center gap-2 rounded-[var(--ui-radius-pill)] bg-surface/60 px-2 py-1.5 hover:bg-hover transition-colors"
                >
                  <button
                    type="button"
                    onClick={() => openSubagentInspector(sub.rootSessionId, sub.childId)}
                    aria-label={sub.name}
                    className="absolute inset-0 rounded-[var(--ui-radius-pill)] cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
                  />
                  {isChildRunning ? (
                    <Loader2 className="relative z-10 pointer-events-none h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                  ) : (
                    <Bot className="relative z-10 pointer-events-none h-3.5 w-3.5 shrink-0 text-tx-tertiary" strokeWidth={1.5} />
                  )}
                  <div className="relative z-10 pointer-events-none min-w-0 flex-1">
                    <div className="truncate text-[11.5px] font-medium text-tx-primary">{sub.name}</div>
                    <div className="truncate text-[10px] text-tx-muted" title={sub.label}>
                      {sub.label}
                    </div>
                  </div>
                  <LiveElapsedDuration
                    startedAt={epochStart}
                    finishedAt={sub.finishedAt}
                    active={isChildRunning}
                    className="relative z-10 pointer-events-none shrink-0 font-mono text-[10px] text-tx-muted tabular-nums"
                  />
                  {isChildRunning ? (
                    <div className="relative z-10 shrink-0">
                      <Tooltip content={t("subagent.panel.interrupt")}>
                        <button
                          type="button"
                          onClick={() => {
                            void interruptSubagent(sub.rootSessionId, sub.childId).catch((err) => {
                              appToast.error(err instanceof Error ? err.message : String(err));
                            });
                          }}
                          aria-label={t("subagent.panel.interrupt")}
                          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-danger hover:bg-danger-bg transition-colors cursor-pointer"
                        >
                          <OctagonX className="h-3.5 w-3.5" />
                        </button>
                      </Tooltip>
                    </div>
                  ) : (
                    <ExternalLink className="relative z-10 pointer-events-none h-3 w-3 shrink-0 text-tx-muted opacity-0 group-hover:opacity-100 transition-opacity" />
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
