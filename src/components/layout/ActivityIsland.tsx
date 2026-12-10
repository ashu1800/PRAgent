import React, { useEffect, useMemo, useRef, useState } from "react";
import { Bot, ChevronDown, Terminal } from "lucide-react";
import { LiveElapsedDuration } from "@/components/ui/LiveElapsedDuration";
import { useBashJobs } from "@/hooks/useBashJobs";
import { bashCommandTitle } from "@/lib/agentHelpers";
import { useI18n } from "@/lib/i18n";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";

interface IslandProcess {
  id: string;
  command: string;
  startedAt?: number;
  jobId?: string;
  owner?: string | null;
}

export const ActivityIsland: React.FC = () => {
  const { t } = useI18n();
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const liveTools = useSessionStore((s) => s.liveTools);
  const liveInlineBash = useSessionStore((s) => s.liveInlineBash);
  const isRunning = useSessionStore((s) => s.isRunning);
  const runningSessionId = useSessionStore((s) => s.runningSessionId);
  const subagentTree = useSessionStore((s) =>
    sessionId ? s.subagentTrees[sessionId] : undefined
  );
  const openSubagentInspector = useSessionStore((s) => s.openSubagentInspector);
  const setActiveWorkbenchTab = useAppStore((s) => s.setActiveWorkbenchTab);
  const bashJobs = useBashJobs(sessionId, isRunning && runningSessionId === sessionId);

  const [open, setOpen] = useState(false);
  const closeTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    },
    []
  );

  const processes = useMemo(() => {
    const rows: IslandProcess[] = [];
    for (const [id, tool] of Object.entries(liveTools)) {
      if (tool.status !== "running" || tool.toolName !== "bash") continue;
      const command =
        bashCommandTitle(tool.arguments) ||
        (typeof tool.arguments.command === "string" ? tool.arguments.command : tool.output || "bash");
      rows.push({ id, command, startedAt: tool.startedAt });
    }
    if (liveInlineBash) {
      rows.push({
        id: "inline-bash",
        command: liveInlineBash.command,
        startedAt: liveInlineBash.startedAt,
      });
    }
    if (bashJobs) {
      for (const job of bashJobs.jobs) {
        rows.push({
          id: job.jobId,
          command: job.command,
          // `elapsedMs` was measured at `fetchedAt`; deriving the start keeps the timer
          // ticking between polls instead of jumping once per refresh.
          startedAt: bashJobs.fetchedAt - job.elapsedMs,
          jobId: job.jobId,
          owner: job.agentName,
        });
      }
    }
    return rows;
  }, [liveTools, liveInlineBash, bashJobs]);

  const subagents = useMemo(
    () => (subagentTree?.subagents ?? []).filter((sub) => sub.status === "running"),
    [subagentTree]
  );
  const processCount = processes.length;
  const subagentCount = subagents.length;
  const total = processCount + subagentCount;

  if (!sessionId || total === 0) return null;

  const show = () => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    setOpen(true);
  };
  const hideSoon = () => {
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setOpen(false);
    }, 140);
  };

  return (
    <div
      data-tauri-drag-region="false"
      className="relative flex min-w-0 items-center justify-center"
      onMouseEnter={show}
      onMouseLeave={hideSoon}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <button
        type="button"
        aria-label={t("titlebar.islandAria", {
          subagents: String(subagentCount),
          processes: String(processCount),
        })}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex h-6 max-w-full cursor-pointer items-center gap-1 rounded-full border-[0.5px] border-bd-subtle bg-surface/80 p-0.5 text-[11px] text-tx-secondary shadow-[inset_0_1px_0_rgba(255,255,255,0.05)] backdrop-blur-xs transition-colors hover:border-bd-strong hover:bg-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
      >
        {subagentCount > 0 && (
          <span className="flex h-5 shrink-0 items-center gap-1 rounded-full bg-accent-subtle/70 px-2 text-accent-ink">
            <Bot className="h-3 w-3" strokeWidth={1.8} aria-hidden="true" />
            <span className="font-medium">{t("titlebar.islandSubagents")}</span>
            <span className="font-mono font-semibold tabular-nums">{subagentCount}</span>
          </span>
        )}
        {processCount > 0 && (
          <span className="flex h-5 shrink-0 items-center gap-1 rounded-full bg-canvas px-2 text-tx-secondary">
            <Terminal className="h-3 w-3 text-tx-tertiary" strokeWidth={1.8} aria-hidden="true" />
            <span className="font-medium">{t("titlebar.islandProcesses")}</span>
            <span className="font-mono font-semibold tabular-nums">{processCount}</span>
          </span>
        )}
        <ChevronDown
          className={`mr-1 h-3 w-3 shrink-0 text-tx-tertiary transition-transform ${open ? "rotate-180" : ""}`}
          strokeWidth={1.7}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={t("titlebar.islandTitle")}
          className="pragent-animate-popover absolute left-1/2 top-full z-50 mt-1.5 w-[min(24rem,calc(100vw-2rem))] -translate-x-1/2 rounded-xl border-[0.5px] border-bd-strong bg-elevated p-3 text-xs text-tx-primary dsw-shadow-popover"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="font-semibold">{t("titlebar.islandTitle")}</span>
            <span className="shrink-0 text-[10.5px] text-tx-muted">
              {t("titlebar.islandLive", { count: String(total) })}
            </span>
          </div>

          {subagents.length > 0 && (
            <section>
              <h3 className="mb-1 flex items-center gap-1 text-[10.5px] font-medium text-tx-muted">
                <Bot className="h-3 w-3" aria-hidden="true" />
                <span>{t("titlebar.islandSubagents")}</span>
                <span className="font-mono tabular-nums">{subagentCount}</span>
              </h3>
              <div className="space-y-0.5">
                {subagents.map((sub) => (
                  <button
                    key={sub.childId}
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      openSubagentInspector(sub.rootSessionId, sub.childId);
                    }}
                    className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover cursor-pointer"
                  >
                    <Bot className="h-3.5 w-3.5 shrink-0 text-accent" strokeWidth={1.6} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-tx-primary">{sub.name}</span>
                      <span className="block truncate text-[10.5px] text-tx-muted">
                        {sub.modelId}
                      </span>
                    </span>
                    <LiveElapsedDuration
                      startedAt={sub.startedAt || sub.createdAt}
                      active
                      className="shrink-0 font-mono text-[10px] text-tx-muted tabular-nums"
                    />
                  </button>
                ))}
              </div>
            </section>
          )}

          {processes.length > 0 && (
            <section className={subagents.length > 0 ? "mt-2 border-t border-bd-subtle pt-2" : ""}>
              <h3 className="mb-1 flex items-center gap-1 text-[10.5px] font-medium text-tx-muted">
                <Terminal className="h-3 w-3" aria-hidden="true" />
                <span>{t("titlebar.islandProcesses")}</span>
                <span className="font-mono tabular-nums">{processCount}</span>
              </h3>
              <div className="space-y-0.5">
                {processes.map((process) => {
                  const body = (
                    <>
                      <Terminal className="h-3.5 w-3.5 shrink-0 text-tx-tertiary" strokeWidth={1.6} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-mono text-[11px] text-tx-secondary">
                          {process.command}
                        </span>
                        {process.owner ? (
                          <span className="block truncate text-[10.5px] text-tx-muted">
                            {t("jobs.ownerChild", { name: process.owner })}
                          </span>
                        ) : process.jobId ? (
                          <span className="block truncate font-mono text-[10.5px] text-tx-muted">
                            {process.jobId}
                          </span>
                        ) : null}
                      </span>
                      <LiveElapsedDuration
                        startedAt={process.startedAt}
                        active
                        className="shrink-0 font-mono text-[10px] text-tx-muted tabular-nums"
                      />
                    </>
                  );
                  return process.jobId ? (
                    <button
                      key={process.id}
                      type="button"
                      onClick={() => {
                        setOpen(false);
                        setActiveWorkbenchTab("tasks");
                      }}
                      className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover cursor-pointer"
                    >
                      {body}
                    </button>
                  ) : (
                    <div
                      key={process.id}
                      className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5"
                    >
                      {body}
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
};
