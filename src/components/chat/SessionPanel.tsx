import React, { useEffect, useMemo, useState } from "react";
import {
  Activity,
  CheckCircle2,
  FolderKanban,
  GitBranch,
  GitCompare,
  Loader2,
  MoreHorizontal,
  PanelRight,
} from "lucide-react";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useI18n } from "@/lib/i18n";
import { formatElapsedDuration, formatCacheHitRate } from "@/lib/agentHelpers";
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
  const cwd = useWorkspaceStore((s) => s.cwd);
  const gitDiff = useWorkspaceStore((s) => s.gitDiff);
  const workbenchOpen = useAppStore((s) => s.workbenchOpen);
  const setWorkbenchOpen = useAppStore((s) => s.setWorkbenchOpen);
  const setTreeModalOpen = useAppStore((s) => s.setTreeModalOpen);
  const openSettings = useAppStore((s) => s.openSettings);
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

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (backgroundTasks.length === 0) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [backgroundTasks.length]);

  if (!current) return null;

  const contextPct = Math.min(100, Math.round(current.contextStats.usageRatio * 100));
  const gitFiles = gitDiff?.files ?? [];
  const branch = gitDiff?.branch;

  const sectionCard = (
    icon: React.ReactNode,
    label: string,
    count: number | undefined,
    children: React.ReactNode
  ) => (
    <section className="rounded-xl border-[0.5px] border-bd-subtle bg-surface/40 p-3">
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
    <aside className="hidden h-full w-[256px] shrink-0 flex-col bg-sidebar px-2.5 pb-2 select-none md:flex">
      <div className="flex h-[46px] shrink-0 items-center justify-between px-2 pt-1">
        <div className="flex items-center gap-2 text-[14px] font-semibold text-tx-primary">
          <Activity className="h-4 w-4 text-accent" />
          {t("session.panel.title")}
        </div>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => setTreeModalOpen(true)}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
            title={`${t("header.treeTooltip")} (${current.totalEntries})`}
            aria-label={t("header.treeTooltip")}
          >
            <GitBranch className="h-[15px] w-[15px] text-accent" />
          </button>
          <button
            type="button"
            onClick={() => openSettings("models")}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
            title={t("header.settingsTooltip")}
            aria-label={t("header.settingsTooltip")}
          >
            <MoreHorizontal className="h-[15px] w-[15px]" />
          </button>
          <button
            type="button"
            onClick={() => setWorkbenchOpen(!workbenchOpen)}
            className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
              workbenchOpen
                ? "bg-hover text-accent"
                : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
            }`}
            title={t("header.workbenchTooltip")}
            aria-label={t("header.workbenchTooltip")}
          >
            <PanelRight className="h-[15px] w-[15px]" />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-0.5 pb-3 pt-2 text-xs">
        <div className="rounded-xl border-[0.5px] border-bd-subtle bg-surface/60 p-3">
          <div className="flex items-start gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent">
              <FolderKanban className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="text-[12px] font-semibold text-tx-primary">PRAgent</span>
                <span className="rounded bg-hover px-1 py-0.5 font-mono text-[8px] font-semibold tracking-wide text-tx-tertiary">
                  PI-CORE
                </span>
              </div>
              <div className="mt-0.5 truncate text-[10px] text-tx-muted" title={cwd}>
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

        <div className="grid grid-cols-3 overflow-hidden rounded-xl border-[0.5px] border-bd-subtle bg-surface/60">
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
      </div>

      <div className="shrink-0 border-t-[0.5px] border-bd-subtle px-3 pb-3 pt-3">
        <div className="flex items-center justify-between text-[10px] text-tx-muted">
          <span>{t("session.panel.contextLabel")}</span>
          <span className="font-mono tabular-nums text-tx-secondary">{contextPct}%</span>
        </div>
        <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-hover">
          <div
            className={`h-full rounded-full transition-all ${
              contextPct > 85 ? "bg-danger" : contextPct > 65 ? "bg-warning" : "bg-accent"
            }`}
            style={{ width: `${contextPct}%` }}
          />
        </div>
        <div className="mt-2 flex items-center justify-between text-[10px] text-tx-muted">
          <span>{t("session.panel.cacheLabel")}</span>
          <span className="font-mono tabular-nums text-tx-secondary">
            {formatCacheHitRate(metrics.cachePct)}%
          </span>
        </div>
      </div>
    </aside>
  );
};
