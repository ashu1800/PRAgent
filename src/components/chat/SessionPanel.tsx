import React, { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  Bot,
  ChevronDown,
  ExternalLink,
  FolderKanban,
  GitBranch,
  GitCompare,
  Loader2,
  OctagonX,
} from "lucide-react";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useI18n } from "@/lib/i18n";
import { formatElapsedDuration, formatCacheHitRate } from "@/lib/agentHelpers";
import { formatContextTokens, getContextBreakdown } from "@/lib/contextStats";
import type { DisplayEntry } from "@/types/ipc";

interface BackgroundTask {
  id: string;
  command: string;
  startedAt?: number;
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(n);
}

function isGoalContinueEntry(entry: DisplayEntry): boolean {
  if (entry.kind !== "message" || entry.message.role !== "user") return false;
  return entry.message.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .some((part) => part.text.includes("<goal_continue"));
}

export const SessionPanel: React.FC = () => {
  const current = useSessionStore((s) => s.current);
  const liveTools = useSessionStore((s) => s.liveTools);
  const liveInlineBash = useSessionStore((s) => s.liveInlineBash);
  const subagentTree = useSessionStore((s) =>
    s.current?.sessionId ? s.subagentTrees[s.current.sessionId] : undefined
  );
  const openSubagentInspector = useSessionStore((s) => s.openSubagentInspector);
  const interruptSubagent = useSessionStore((s) => s.interruptSubagent);
  const cwd = useWorkspaceStore((s) => s.cwd);
  const gitDiff = useWorkspaceStore((s) => s.gitDiff);
  const sessionStatusOpen = useAppStore((s) => s.sessionStatusOpen);
  const setSessionStatusOpen = useAppStore((s) => s.setSessionStatusOpen);
  const hasActiveConversation = Boolean(
    current?.linearEntries.some(
      (entry) => entry.kind === "message" && entry.message.role === "user"
    )
  );
  const { locale, t } = useI18n();

  const metrics = useMemo(() => {
    let turns = 0;
    let steps = 0;
    let totalIn = 0;
    let totalOut = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    for (const entry of current?.linearEntries ?? []) {
      if (entry.kind !== "message") continue;
      if (entry.message.role === "user") {
        if (!isGoalContinueEntry(entry)) turns += 1;
      } else if (entry.message.role === "assistant") {
        steps += 1;
        const usage = entry.message.usage;
        if (usage) {
          totalIn += usage.input;
          totalOut += usage.output;
          cacheRead += usage.cacheRead;
          cacheWrite += usage.cacheWrite;
        }
      } else if (entry.message.role === "toolResult") {
        steps += 1;
      }
    }
    const totalTokens = totalIn + totalOut + cacheRead + cacheWrite;
    const cachePct = totalIn + cacheRead > 0 ? (cacheRead / (totalIn + cacheRead)) * 100 : 0;
    return { turns, steps, totalTokens, cachePct };
  }, [current?.linearEntries]);

  const backgroundTasks = useMemo(() => {
    const tasks: BackgroundTask[] = [];
    for (const [id, tool] of Object.entries(liveTools)) {
      if (tool.status === "running" && tool.toolName === "bash") {
        tasks.push({
          id,
          command:
            typeof tool.arguments.command === "string"
              ? tool.arguments.command
              : tool.output || "bash",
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

  useEffect(() => {
    if (!hasActiveConversation && sessionStatusOpen) {
      setSessionStatusOpen(false);
    }
  }, [hasActiveConversation, sessionStatusOpen, setSessionStatusOpen]);

  if (!current || !sessionStatusOpen || !hasActiveConversation) return null;

  const contextStats = current?.contextStats;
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
  const workspaceName = cwd
    ? cwd.split(/[\\/]/).filter(Boolean).pop() || cwd
    : t("session.panel.noWorkspace");
  const contextRows = [
    {
      key: "messages",
      label: t("stats.ctxConversation"),
      color: "bg-accent",
      tokens: breakdown.messagesTokens,
      pct: breakdown.messagesPct,
    },
    {
      key: "tools",
      label: t("stats.ctxToolsDef"),
      color: "bg-warning",
      tokens: breakdown.toolsTokens,
      pct: breakdown.toolsPct,
    },
    {
      key: "system",
      label: t("stats.ctxSystemPrompt"),
      color: "bg-success",
      tokens: breakdown.systemPromptTokens,
      pct: breakdown.systemPromptPct,
    },
    {
      key: "free",
      label: t("stats.ctxFreeSpace"),
      color: "bg-hover-solid",
      tokens: breakdown.freeTokens,
      pct: breakdown.freePct,
    },
  ];
  const gitFiles = gitDiff?.files ?? [];
  const branch = gitDiff?.branch;

  const sectionCard = (
    icon: React.ReactNode,
    label: string,
    count: number | undefined,
    children: React.ReactNode
  ) => (
    <section className="rounded-xl border-[0.5px] border-bd-strong bg-elevated p-3 shadow-sm">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-tx-secondary">
          {icon}
          <span className="truncate">{label}</span>
        </div>
        {count !== undefined && count > 0 && (
          <span className="shrink-0 rounded-full bg-hover px-1.5 py-0.5 font-mono text-[9px] text-tx-tertiary">
            {count}
          </span>
        )}
      </div>
      {children}
    </section>
  );

  return (
    <aside className="absolute right-2 top-0 z-30 flex h-full w-[300px] shrink-0 flex-col bg-transparent px-2.5 pb-3 pt-2.5 select-none">
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto text-xs">
        <div className="rounded-xl border-[0.5px] border-bd-strong bg-elevated p-3 shadow-sm">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[11px] font-medium text-tx-secondary">
              {t("session.panel.title")}
            </span>
            <ChevronDown className="h-3 w-3 text-tx-muted" />
          </div>
          <div className="flex items-start gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent">
              <FolderKanban className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[10px] text-tx-muted">
                {t("session.panel.thisComputer")}
              </div>
              <div className="mt-0.5 truncate text-[12px] font-semibold text-tx-primary" title={cwd}>
                {workspaceName}
              </div>
              <div className="mt-0.5 truncate font-mono text-[9px] text-tx-muted" title={cwd}>
                {cwd || t("session.panel.noWorkspace")}
              </div>
            </div>
          </div>
          <div className="mt-2.5 flex min-w-0 items-center gap-1.5 border-t-[0.5px] border-bd-subtle pt-2 text-[10px] text-tx-muted">
            <GitBranch className="h-3 w-3 shrink-0" />
            <span className="truncate">
              {branch || (gitDiff?.isGitRepo ? t("session.panel.gitRepo") : t("session.panel.notGitRepo"))}
            </span>
            <span className="shrink-0 text-tx-tertiary/60">·</span>
            <span className="shrink-0">{t("session.panel.projectDir")}</span>
          </div>
        </div>

        <section className="rounded-xl border-[0.5px] border-bd-strong bg-elevated p-3 shadow-sm">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] font-medium text-tx-secondary">
                {t("session.panel.contextLabel")}
              </span>
              <span className="rounded-full bg-hover px-1.5 py-0.5 font-mono text-[9px] text-tx-tertiary">
                {t("session.panel.contextUsed", { pct: contextPct })}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-[9px] text-tx-muted tabular-nums">
                {formatContextTokens(contextStats?.estimatedTokens ?? 0)} /{" "}
                {formatContextTokens(contextStats?.contextWindow ?? 0)}
              </span>
              <ChevronDown className="h-3 w-3 text-tx-muted" />
            </div>
          </div>
          {(contextStats?.estimatedTokens ?? 0) === 0 ? (
            <p className="mt-2 text-[10px] text-tx-muted">
              {t("session.panel.contextEmpty")}
            </p>
          ) : (
            <>
          <div className="mt-2.5 flex h-1.5 w-full items-center gap-[2px] overflow-hidden rounded-full bg-hover-solid/80">
            {contextRows.map(
              (row) =>
                row.tokens > 0 && (
                  <div
                    key={row.key}
                    className={`h-full rounded-full ${row.color}`}
                    style={{ width: `${row.pct}%`, minWidth: "3px" }}
                  />
                )
            )}
          </div>
          <div className="mt-2.5 space-y-1.5">
            {contextRows.map((row) => (
              <div key={row.key} className="flex items-center justify-between gap-2 text-[10px]">
                <div className="flex min-w-0 items-center gap-1.5 text-tx-secondary">
                  <span className={`h-2 w-2 shrink-0 rounded-[2px] ${row.color}`} />
                  <span className="truncate">{row.label}</span>
                </div>
                <div className="flex shrink-0 items-center gap-2 font-mono tabular-nums">
                  <span className="text-tx-primary">{formatContextTokens(row.tokens)}</span>
                  <span className="w-9 text-right text-tx-muted">{row.pct.toFixed(1)}%</span>
                </div>
              </div>
            ))}
          </div>
          <div className="mt-2.5 flex items-center justify-between border-t-[0.5px] border-bd-subtle pt-2 text-[10px] text-tx-muted">
            <span>{t("session.panel.cacheLabel")}</span>
            <span className="font-mono tabular-nums text-tx-secondary">
              {formatCacheHitRate(metrics.cachePct)}%
            </span>
          </div>
            </>
          )}
        </section>

        <div className="grid grid-cols-3 overflow-hidden rounded-xl border-[0.5px] border-bd-strong bg-elevated shadow-sm">
          {[
            [t("session.panel.turns"), String(metrics.turns)],
            [t("session.panel.steps"), String(metrics.steps)],
            [t("session.panel.tokens"), formatCompactTokens(metrics.totalTokens)],
          ].map(([label, value], index) => (
            <div
              key={label}
              className={`px-2.5 py-2.5 ${index > 0 ? "border-l-[0.5px] border-bd-subtle" : ""}`}
            >
              <div className="text-[10px] text-tx-muted">{label}</div>
              <div className="mt-1 font-mono text-[18px] font-semibold leading-none tabular-nums text-tx-primary">
                {value}
              </div>
            </div>
          ))}
        </div>

        {sectionCard(
          <GitCompare className="h-3.5 w-3.5" />,
          t("session.panel.gitChanges"),
          gitFiles.length,
          gitFiles.length === 0 ? (
            <div className="flex items-start gap-2 rounded-lg bg-surface/60 px-2.5 py-2">
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" />
              <div>
                <div className="text-[11px] text-tx-secondary">{t("session.panel.noGitChanges")}</div>
                <div className="mt-0.5 text-[10px] text-tx-muted">{t("session.panel.noGitChangesHint")}</div>
              </div>
            </div>
          ) : (
            <div className="space-y-1">
              {gitFiles.slice(0, 5).map((file) => (
                <div key={file.path} className="flex items-center gap-2 rounded-lg px-0.5 py-1">
                  <span className="w-4 shrink-0 rounded bg-accent/10 px-1 py-0.5 text-center font-mono text-[9px] font-medium text-accent">
                    {file.status}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-tx-secondary" title={file.path}>
                    {file.path}
                  </span>
                  <span className="shrink-0 font-mono text-[9px] text-success">+{file.addedLines}</span>
                  <span className="shrink-0 font-mono text-[9px] text-danger">-{file.removedLines}</span>
                </div>
              ))}
              {gitFiles.length > 5 && (
                <div className="px-0.5 pt-0.5 text-[10px] text-tx-muted">
                  {t("session.panel.moreFiles", { count: gitFiles.length - 5 })}
                </div>
              )}
            </div>
          )
        )}

        {sectionCard(
          <Loader2 className="h-3.5 w-3.5" />,
          t("session.panel.background"),
          backgroundTasks.length,
          backgroundTasks.length === 0 ? (
            <div className="flex items-start gap-2 rounded-lg bg-surface/60 px-2.5 py-2">
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" />
              <div>
                <div className="text-[11px] text-tx-secondary">{t("session.panel.noBackground")}</div>
                <div className="mt-0.5 text-[10px] text-tx-muted">{t("session.panel.noBackgroundHint")}</div>
              </div>
            </div>
          ) : (
            <div className="space-y-1.5">
              {backgroundTasks.map((task) => {
                const elapsed =
                  task.startedAt !== undefined
                    ? formatElapsedDuration(Math.max(0, nowMs - task.startedAt), locale)
                    : "";
                return (
                  <div key={task.id} className="rounded-lg border-[0.5px] border-bd-subtle bg-surface/60 px-2.5 py-2">
                    <div className="flex items-center gap-2">
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                      <span
                        className="min-w-0 flex-1 truncate font-mono text-[10px] text-tx-secondary"
                        title={task.command}
                      >
                        {task.command}
                      </span>
                      {elapsed && (
                        <span className="shrink-0 rounded bg-accent/10 px-1.5 py-0.5 font-mono text-[9px] text-accent tabular-nums">
                          {elapsed}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )
        )}

        {subagentTree && subagentTree.subagents.length > 0 && (
          <section className="rounded-xl border-[0.5px] border-bd-strong bg-elevated p-3 shadow-sm">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-tx-secondary">
                <Bot className="h-3.5 w-3.5 shrink-0 text-accent" />
                <span className="truncate">{t("subagent.panel.title")}</span>
              </div>
              <span className="shrink-0 rounded-full bg-accent-subtle px-2 py-0.5 text-[10px] font-mono font-medium text-accent tabular-nums">
                {t("subagent.panel.capacity", {
                  running: subagentTree.running,
                  limit: subagentTree.limit,
                })}
              </span>
            </div>
            <div className="space-y-1.5">
              {subagentTree.subagents.map((sub) => {
                const isChildRunning = sub.status === "running";
                const statusBadgeClass =
                  sub.status === "running"
                    ? "bg-accent-subtle text-accent"
                    : sub.status === "completed"
                      ? "bg-success-bg text-success"
                      : sub.status === "error"
                        ? "bg-danger-bg text-danger"
                        : "bg-elevated text-tx-muted border border-bd-subtle";
                const statusLabel =
                  sub.status === "running"
                    ? t("subagent.status.running")
                    : sub.status === "completed"
                      ? t("subagent.status.completed")
                      : sub.status === "error"
                        ? t("subagent.status.error")
                        : sub.status === "aborted"
                          ? t("subagent.status.aborted")
                          : t("subagent.status.inactive");
                // Current epoch only: resume resets startedAt. Unknown end (history) => no label.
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
                      // Keys from the nested interrupt button must reach that button.
                      if (e.target !== e.currentTarget) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openSubagentInspector(sub.rootSessionId, sub.childId);
                      }
                    }}
                    className="group rounded-lg border-[0.5px] border-bd-subtle bg-surface/70 px-2.5 py-2 hover:border-accent/40 hover:bg-hover/60 transition-colors cursor-pointer"
                  >
                    <div className="flex items-center gap-2">
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        {isChildRunning ? (
                          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-accent" />
                        ) : (
                          <span
                            className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                              sub.status === "completed"
                                ? "bg-success"
                                : sub.status === "error"
                                  ? "bg-danger"
                                  : "bg-tx-muted"
                            }`}
                          />
                        )}
                        <span className="truncate font-mono text-[11px] font-semibold text-tx-primary">
                          {sub.name}
                        </span>
                        <span className="shrink-0 rounded border border-bd-subtle bg-canvas px-1 py-0 text-[9px] text-tx-muted">
                          {sub.mode === "fork"
                            ? t("subagent.mode.fork")
                            : t("subagent.mode.spawn")}
                        </span>
                      </div>
                      {elapsedLabel && (
                        <span
                          className={`shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[10px] leading-none tabular-nums ${
                            isChildRunning ? "bg-accent/10 text-accent" : "bg-canvas text-tx-muted"
                          }`}
                        >
                          {elapsedLabel}
                        </span>
                      )}
                      {isChildRunning && (
                        <>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void interruptSubagent(sub.rootSessionId, sub.childId);
                            }}
                            title={t("subagent.panel.interrupt")}
                            aria-label={t("subagent.panel.interrupt")}
                            className="-my-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-danger hover:bg-danger-bg transition-colors cursor-pointer"
                          >
                            <OctagonX className="h-[18px] w-[18px]" />
                          </button>
                        </>
                      )}
                    </div>
                    <div className="mt-1 flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-[10px] text-tx-tertiary" title={sub.label}>
                        {sub.label}
                      </span>
                      <span className={`shrink-0 rounded-full px-1.5 py-0 text-[9px] leading-4 font-medium ${statusBadgeClass}`}>
                        {statusLabel}
                      </span>
                      <ExternalLink className="h-2.5 w-2.5 shrink-0 text-tx-muted opacity-0 group-hover:opacity-100 transition-opacity" />
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </aside>
  );
};
