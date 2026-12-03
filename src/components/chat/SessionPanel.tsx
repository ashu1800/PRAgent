import React, { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  Bot,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitBranch,
  Loader2,
  OctagonX,
  RefreshCw,
} from "lucide-react";
import { FileTypeIcon } from "@/components/ui/FileTypeIcon";
import { Tooltip } from "@/components/ui/Tooltip";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useBashJobs } from "@/hooks/useBashJobs";
import { useI18n } from "@/lib/i18n";
import {
  bashCommandTitle,
  compactDiffFileLabels,
  formatCacheHitRate,
  formatElapsedDuration,
  toRelativeDisplayPath,
} from "@/lib/agentHelpers";
import { formatContextTokens, getContextBreakdown } from "@/lib/contextStats";
import { formatUsd } from "@/lib/modelPricing";
import { summarizeSessionPanelMetrics } from "@/lib/sessionMetrics";

interface BackgroundTask {
  id: string;
  command: string;
  startedAt?: number;
  /** Set for a background shell job; clicking the row opens its job panel. */
  jobId?: string;
  /** Subagent name that owns the job, when it was spawned by a child session. */
  owner?: string | null;
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(n);
}

const CARD_CLASS =
  "rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] px-3 py-2.5";

export const SessionPanel: React.FC = () => {
  const sessionStatusOpen = useAppStore((s) => s.sessionStatusOpen);
  const sessionPanelFits = useAppStore((s) => s.sessionPanelFits);
  const hasSession = useSessionStore((s) => Boolean(s.current));
  const hasActiveConversation = useSessionStore((s) =>
    Boolean(
      s.current?.linearEntries.some(
        (entry) => entry.kind === "message" && entry.message.role === "user"
      )
    )
  );
  if (!sessionStatusOpen || !sessionPanelFits || !hasSession || !hasActiveConversation) {
    return null;
  }
  return <SessionPanelBody />;
};

const SessionPanelBody: React.FC = () => {
  // SessionPanelBody only mounts while a session is open, so these are non-null in practice.
  const sessionId = useSessionStore((s) => s.current?.sessionId)!;
  const linearEntries = useSessionStore((s) => s.current?.linearEntries);
  const contextStats = useSessionStore((s) => s.current?.contextStats);
  const liveTools = useSessionStore((s) => s.liveTools);
  const liveInlineBash = useSessionStore((s) => s.liveInlineBash);
  const sessionModifiedFiles = useSessionStore((s) => s.sessionModifiedFiles);
  const subagentTree = useSessionStore((s) => s.subagentTrees[sessionId]);
  const openSubagentInspector = useSessionStore((s) => s.openSubagentInspector);
  const interruptSubagent = useSessionStore((s) => s.interruptSubagent);
  const bundle = useConfigStore((s) => s.bundle);
  const cwd = useWorkspaceStore((s) => s.cwd);
  const projectCwd = useWorkspaceStore((s) => s.projectCwd);
  const worktree = useSessionStore((s) => s.current?.worktree);
  const gitDiff = useWorkspaceStore((s) => s.gitDiff);
  const refreshGitDiff = useWorkspaceStore((s) => s.refreshGitDiff);
  const runActive = useSessionStore(
    (s) => s.isRunning && s.runningSessionId === sessionId
  );
  // Long commands move to the runner's job registry, so `liveTools` stops reporting them.
  const bashJobs = useBashJobs(sessionId, runActive);
  const setActiveWorkbenchTab = useAppStore((s) => s.setActiveWorkbenchTab);
  const { locale, t } = useI18n();

  const [envOpen, setEnvOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(true);
  const [outputsOpen, setOutputsOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [refreshingGit, setRefreshingGit] = useState(false);

  const handleRefreshGit = async () => {
    if (refreshingGit) return;
    setRefreshingGit(true);
    try {
      await refreshGitDiff();
    } finally {
      setRefreshingGit(false);
    }
  };

  const metrics = useMemo(
    () => summarizeSessionPanelMetrics(linearEntries, bundle?.resolvedProviders),
    [linearEntries, bundle?.resolvedProviders]
  );

  const backgroundTasks = useMemo(() => {
    const tasks: BackgroundTask[] = [];
    for (const [id, tool] of Object.entries(liveTools)) {
      if (tool.status === "running" && tool.toolName === "bash") {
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
    if (bashJobs) {
      for (const job of bashJobs.jobs) {
        tasks.push({
          id: job.jobId,
          command: job.command,
          // `elapsedMs` was measured at `fetchedAt`; deriving the start keeps the timer
          // ticking between 1s polls instead of jumping once per refresh.
          startedAt: bashJobs.fetchedAt - job.elapsedMs,
          jobId: job.jobId,
          owner: job.agentName,
        });
      }
    }
    return tasks;
  }, [liveTools, liveInlineBash, bashJobs]);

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

  const contextPct = contextStats
    ? Math.min(100, Math.round(contextStats.usageRatio * 100))
    : 0;
  const breakdown = contextStats
    ? getContextBreakdown(contextStats)
    : {
        systemPromptTokens: 0,
        toolsTokens: 0,
        messagesTokens: 0,
        freeTokens: 0,
        systemPromptPct: 0,
        toolsPct: 0,
        messagesPct: 0,
        freePct: 100,
      };
  const workspaceName = projectCwd
    ? projectCwd.split(/[\\/]/).filter(Boolean).pop() || projectCwd
    : t("session.panel.noWorkspace");

  const contextRows = [
    {
      key: "messages",
      label: t("stats.ctxConversation"),
      colorVar: "var(--ui-data-blue)",
      tokens: breakdown.messagesTokens,
      pct: breakdown.messagesPct,
      used: true,
    },
    {
      key: "system",
      label: t("stats.ctxSystemPrompt"),
      colorVar: "var(--ui-data-orange)",
      tokens: breakdown.systemPromptTokens,
      pct: breakdown.systemPromptPct,
      used: true,
    },
    {
      key: "tools",
      label: t("stats.ctxToolsDef"),
      colorVar: "var(--ui-data-green)",
      tokens: breakdown.toolsTokens,
      pct: breakdown.toolsPct,
      used: true,
    },
    {
      key: "free",
      label: t("stats.ctxFreeSpace"),
      colorVar: "var(--ui-data-gray)",
      tokens: breakdown.freeTokens,
      pct: breakdown.freePct,
      used: false,
    },
  ];

  const isGitRepo = Boolean(gitDiff?.isGitRepo);
  const gitFiles = gitDiff?.files ?? [];
  const branch = gitDiff?.branch;
  const sessionDiffStats = useMemo(() => {
    const map = new Map<string, { added: number; removed: number }>();
    for (const entry of linearEntries ?? []) {
      if (entry.kind !== "message" || entry.message.role !== "toolResult") continue;
      const { toolName, isError, details } = entry.message;
      if (isError || (toolName !== "edit" && toolName !== "write")) continue;
      const rawPath = typeof details?.path === "string" ? details.path : "";
      if (!rawPath) continue;
      const key = toRelativeDisplayPath(rawPath, cwd).toLowerCase();
      const added = typeof details?.addedLines === "number" ? Math.max(0, details.addedLines) : 0;
      const removed = typeof details?.removedLines === "number" ? Math.max(0, details.removedLines) : 0;
      const prev = map.get(key) ?? { added: 0, removed: 0 };
      map.set(key, { added: prev.added + added, removed: prev.removed + removed });
    }
    return map;
  }, [linearEntries, cwd]);

  const rawDiffRows = useMemo(() => {
    if (!isGitRepo) return [];
    if (gitFiles.length > 0) {
      return gitFiles.map((f) => ({
        key: f.path,
        relPath: toRelativeDisplayPath(f.path, cwd),
        addedLines: f.addedLines,
        removedLines: f.removedLines,
      }));
    }
    return sessionModifiedFiles.map((filePath) => {
      const relPath = toRelativeDisplayPath(filePath, cwd);
      const stat = sessionDiffStats.get(relPath.toLowerCase()) ?? { added: 0, removed: 0 };
      return {
        key: filePath,
        relPath,
        addedLines: stat.added,
        removedLines: stat.removed,
      };
    });
  }, [isGitRepo, gitFiles, sessionModifiedFiles, sessionDiffStats, cwd]);

  const totalAddedLines = useMemo(
    () => rawDiffRows.reduce((acc, r) => acc + r.addedLines, 0),
    [rawDiffRows]
  );
  const totalRemovedLines = useMemo(
    () => rawDiffRows.reduce((acc, r) => acc + r.removedLines, 0),
    [rawDiffRows]
  );

  const visibleDiffRows = useMemo(() => {
    const slice = rawDiffRows.slice(0, 6);
    const labels = compactDiffFileLabels(slice.map((r) => r.relPath));
    return slice.map((r, i) => ({ ...r, label: labels[i] ?? r.relPath }));
  }, [rawDiffRows]);
  const outputCount = rawDiffRows.length;
  const runningTaskCount = backgroundTasks.length + runningSubagents;
  const totalTasks = backgroundTasks.length + (subagentTree?.subagents.length ?? 0);

  return (
    <aside className="flex h-full w-[var(--ui-details-w)] shrink-0 flex-col bg-canvas px-[14px] pb-3 pt-2.5 select-none">
      <div className="min-h-0 flex-1 space-y-[10px] overflow-y-auto text-[12px]">
        {/* Environment Card */}
        <section className={CARD_CLASS}>
          <button
            type="button"
            onClick={() => setEnvOpen((v) => !v)}
            aria-expanded={envOpen}
            className="flex w-full items-center justify-between gap-2 text-left cursor-pointer"
          >
            <span className="flex items-center gap-1 font-medium text-tx-primary">
              <span>{t("session.panel.title")}</span>
              {envOpen ? (
                <ChevronDown className="h-3.5 w-3.5 text-tx-tertiary" strokeWidth={1.5} />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-tx-tertiary" strokeWidth={1.5} />
              )}
            </span>
            <span className="truncate text-[12px] text-tx-secondary" title={projectCwd}>
              {workspaceName}
            </span>
          </button>

          {envOpen && (
            <div className="mt-2.5 space-y-1.5 border-t border-bd-subtle pt-2 text-[11px]">
              <div className="truncate font-mono text-tx-secondary" title={cwd}>
                {cwd || t("session.panel.noWorkspace")}
              </div>
              <div className="flex items-center gap-1.5 text-tx-muted">
                <GitBranch className="h-3 w-3 shrink-0" strokeWidth={1.5} />
                <span className="truncate">
                  {branch || (gitDiff?.isGitRepo ? t("session.panel.gitRepo") : t("session.panel.notGitRepo"))}
                </span>
                <span>·</span>
                <span className="shrink-0">{t(worktree ? "worktree.label" : "session.panel.projectDir")}</span>
              </div>
            </div>
          )}
        </section>

        {/* Context Card */}
        <section className={CARD_CLASS}>
          <button
            type="button"
            onClick={() => setContextOpen((v) => !v)}
            aria-expanded={contextOpen}
            className="flex w-full items-center justify-between gap-2 text-left cursor-pointer"
          >
            <span className="flex items-center gap-1 font-medium text-tx-primary">
              <span>{t("session.panel.contextLabel")}</span>
              {contextOpen ? (
                <ChevronDown className="h-3.5 w-3.5 text-tx-tertiary" strokeWidth={1.5} />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-tx-tertiary" strokeWidth={1.5} />
              )}
            </span>
            {!contextOpen && (
              <span className="font-mono text-[11px] text-tx-muted tabular-nums">
                {contextPct}%
              </span>
            )}
          </button>

          {contextOpen && (
            <div className="mt-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-medium text-tx-primary">
                  {t("session.panel.contextUsed", { pct: contextPct })}
                </span>
                <span className="font-mono text-[11px] text-tx-muted tabular-nums">
                  {formatContextTokens(contextStats?.estimatedTokens ?? 0)} /{" "}
                  {formatContextTokens(contextStats?.contextWindow ?? 0)}
                </span>
              </div>

              {(contextStats?.estimatedTokens ?? 0) === 0 ? (
                <p className="mt-2 text-[11px] text-tx-muted">
                  {t("session.panel.contextEmpty")}
                </p>
              ) : (
                <>
                  <div className="mt-2 flex h-[6px] w-full items-center gap-[2px] overflow-hidden rounded-full bg-[var(--ui-track)]">
                    {contextRows
                      .filter((r) => r.used && r.tokens > 0)
                      .map((row) => (
                        <div
                          key={row.key}
                          className="h-full first:rounded-l-full last:rounded-r-full"
                          style={{
                            width: `${row.pct}%`,
                            minWidth: "3px",
                            backgroundColor: row.colorVar,
                          }}
                        />
                      ))}
                  </div>

                  <div className="mt-2.5 space-y-1.5">
                    {contextRows.map((row) => (
                      <div key={row.key} className="flex items-center justify-between gap-2 text-[11.5px]">
                        <div className="flex min-w-0 items-center gap-2 text-tx-secondary">
                          <span
                            className="h-2 w-2 shrink-0 rounded-[2px]"
                            style={{ backgroundColor: row.colorVar }}
                          />
                          <span className="truncate">{row.label}</span>
                        </div>
                        <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums">
                          <span className="text-tx-primary">{formatContextTokens(row.tokens)}</span>
                          <span className="w-10 text-right text-tx-muted">{row.pct.toFixed(1)}%</span>
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="mt-2.5 space-y-1 border-t border-bd-subtle pt-2 text-[11px] text-tx-muted">
                    <div className="flex items-center justify-between">
                      <span>{t("session.panel.cacheLabel")}</span>
                      <span className="font-mono tabular-nums text-tx-secondary">
                        {formatCacheHitRate(metrics.cachePct)}%
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span>{t("session.panel.spentLabel")}</span>
                      <span className="font-mono tabular-nums text-tx-secondary">
                        {formatUsd(metrics.totalCostUsd)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span>
                        {t("session.panel.turns")} · {t("session.panel.steps")} · {t("session.panel.tokens")}
                      </span>
                      <span className="font-mono tabular-nums text-tx-secondary">
                        {metrics.turns} · {metrics.steps} · {formatCompactTokens(metrics.totalTokens)}
                      </span>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </section>

        {/* Outputs / Git Changes Card */}
        <section className={CARD_CLASS}>
          <div className="flex w-full items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setOutputsOpen((v) => !v)}
                aria-expanded={outputsOpen}
                className="flex items-center gap-1 text-left font-medium text-tx-primary cursor-pointer"
              >
                <span>{t("session.panel.gitChanges")}</span>
                {outputsOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 text-tx-tertiary" strokeWidth={1.5} />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 text-tx-tertiary" strokeWidth={1.5} />
                )}
              </button>
              {cwd && (
                <Tooltip content={t("session.panel.refreshGitChanges")} wrapperClassName="inline-flex">
                  <button
                    type="button"
                    onClick={() => void handleRefreshGit()}
                    disabled={refreshingGit}
                    aria-label={t("session.panel.refreshGitChanges")}
                    className="flex h-5 w-5 items-center justify-center rounded-md text-tx-muted hover:bg-hover hover:text-tx-primary disabled:opacity-50 transition-colors cursor-pointer"
                  >
                    <RefreshCw
                      className={`h-3 w-3 ${refreshingGit ? "animate-spin text-accent" : ""}`}
                      strokeWidth={1.75}
                    />
                  </button>
                </Tooltip>
              )}
            </div>
            {outputCount > 0 ? (
              <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
                <span className="text-success">+{totalAddedLines}</span>
                <span className="text-danger">-{totalRemovedLines}</span>
              </span>
            ) : (
              <span className="font-mono text-[11px] text-tx-muted tabular-nums">0</span>
            )}
          </div>

          {outputsOpen && (
            <div className="mt-2">
              {!isGitRepo ? (
                <div className="text-[11px] text-tx-muted">
                  {cwd ? t("session.panel.notGitRepo") : t("session.panel.noWorkspace")}
                </div>
              ) : visibleDiffRows.length === 0 ? (
                <div className="flex items-center gap-2 text-[11px] text-tx-muted">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" strokeWidth={1.5} />
                  <span>{t("session.panel.noGitChanges")}</span>
                </div>
              ) : (
                <div className="space-y-1">
                  {visibleDiffRows.map((row) => (
                    <button
                      key={row.key}
                      type="button"
                      onClick={() => setActiveWorkbenchTab("changes")}
                      className="flex w-full min-w-0 items-center gap-2 rounded-[var(--ui-radius-pill)] px-1 py-0.5 text-left hover:bg-hover transition-colors cursor-pointer"
                    >
                      <FileTypeIcon filename={row.label} size={14} />
                      <span
                        className="min-w-0 flex-1 truncate font-mono text-[11px] text-tx-secondary"
                        title={row.relPath}
                      >
                        {row.label}
                      </span>
                      <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] tabular-nums">
                        <span className="text-success">+{row.addedLines}</span>
                        <span className="text-danger">-{row.removedLines}</span>
                      </span>
                    </button>
                  ))}
                  {outputCount > 6 && (
                    <div className="px-1 pt-0.5 text-[10.5px] text-tx-muted">
                      {t("session.panel.moreFiles", { count: outputCount - 6 })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Background Tasks & Subagents Card */}
        <section className={CARD_CLASS}>
          <button
            type="button"
            onClick={() => setTasksOpen((v) => !v)}
            aria-expanded={tasksOpen}
            className="flex w-full items-center justify-between gap-2 text-left cursor-pointer"
          >
            <span className="flex items-center gap-1 font-medium text-tx-primary">
              <span>{t("session.panel.background")}</span>
              {tasksOpen ? (
                <ChevronDown className="h-3.5 w-3.5 text-tx-tertiary" strokeWidth={1.5} />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-tx-tertiary" strokeWidth={1.5} />
              )}
            </span>
            <span className="flex items-center gap-1.5 font-mono text-[11px] text-tx-muted tabular-nums">
              {runningTaskCount > 0 && (
                <Loader2 className="h-3 w-3 animate-spin text-accent" />
              )}
              <span>{totalTasks}</span>
            </span>
          </button>

          {tasksOpen && (
            <div className="mt-2 space-y-1.5">
              <button type="button" onClick={() => setActiveWorkbenchTab("tasks")}
                className="inline-flex min-h-8 items-center gap-1.5 rounded-md px-2 text-tx-secondary hover:bg-hover hover:text-tx-primary focus-visible:ring-1 focus-visible:ring-accent">
                <ExternalLink aria-hidden="true" className="size-3.5" />{t("jobs.open")}
              </button>
              {totalTasks === 0 ? (
                <div className="text-[11px] text-tx-muted">
                  <div>{t("session.panel.noBackground")}</div>
                  <div className="mt-0.5 text-[10.5px] opacity-80">
                    {t("session.panel.noBackgroundHint")}
                  </div>
                </div>
              ) : (
                <>
                  {backgroundTasks.map((task) => {
                    const elapsed =
                      task.startedAt !== undefined
                        ? formatElapsedDuration(Math.max(0, nowMs - task.startedAt), locale)
                        : "";
                    const ownerLine = task.owner
                      ? `${t("jobs.ownerChild", { name: task.owner })} · ${task.jobId}`
                      : task.jobId;
                    const rowTitle = ownerLine
                      ? `${task.command} · ${ownerLine}`
                      : task.command;
                    const body = (
                      <>
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                        <span
                          className="min-w-0 flex-1 truncate font-mono text-[11px] text-tx-secondary"
                          title={rowTitle}
                        >
                          {task.command}
                        </span>
                        {elapsed && (
                          <span className="shrink-0 font-mono text-[10px] text-tx-muted tabular-nums">
                            {elapsed}
                          </span>
                        )}
                      </>
                    );
                    const rowClass =
                      "flex w-full items-center gap-2 rounded-[var(--ui-radius-pill)] bg-surface/60 px-2 py-1.5 text-left";
                    // A background shell job outlives its tool turn; its stop/output live in
                    // the workbench's shell jobs panel, so the row is the way there.
                    return task.jobId ? (
                      <button
                        key={task.id}
                        type="button"
                        onClick={() => setActiveWorkbenchTab("tasks")}
                        className={`${rowClass} hover:bg-hover transition-colors cursor-pointer`}
                      >
                        {body}
                      </button>
                    ) : (
                      <div key={task.id} className={rowClass}>
                        {body}
                      </div>
                    );
                  })}

                  {subagentTree?.subagents.map((sub) => {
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
                          <div className="truncate text-[11.5px] font-medium text-tx-primary">
                            {sub.name}
                          </div>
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
                </>
              )}
            </div>
          )}
        </section>
      </div>
    </aside>
  );
};
