import React, { useMemo } from "react";
import {
  Activity,
  CheckCircle2,
  Clock3,
  FolderKanban,
  GitBranch,
  GitCompare,
  Loader2,
  X,
  XCircle,
} from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useTerminalStore } from "@/stores/useTerminalStore";
import { useI18n, type I18nKey } from "@/lib/i18n";
import { formatElapsedDuration, formatCacheHitRate } from "@/lib/agentHelpers";
import type { AssistantContentPart, DisplayEntry } from "@/types/ipc";

interface SessionPanelProps {
  onClose: () => void;
}

interface Operation {
  id: string;
  name: string;
  detail: string;
  status: "streamingArgs" | "running" | "done" | "error";
  durationMs?: number;
}

const TOOL_LABEL_KEYS: Record<string, I18nKey> = {
  read: "tool.read",
  write: "tool.write",
  edit: "tool.edit",
  grep: "tool.grep",
  find: "tool.find",
  ls: "tool.ls",
  bash: "tool.bash",
};

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(n);
}

function toolDetail(name: string, args: Record<string, unknown> | undefined): string {
  if (!args) return "";
  const value =
    name === "bash"
      ? args.command
      : name === "grep" || name === "find"
        ? args.pattern
        : args.path ?? args.title;
  return typeof value === "string" ? value : "";
}

function isGoalContinueEntry(entry: DisplayEntry): boolean {
  if (entry.kind !== "message" || entry.message.role !== "user") return false;
  return entry.message.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .some((part) => part.text.includes("<goal_continue"));
}

function toolCallParts(entry: DisplayEntry): AssistantContentPart[] {
  if (entry.kind !== "message" || entry.message.role !== "assistant") return [];
  return entry.message.content;
}

export const SessionPanel: React.FC<SessionPanelProps> = ({ onClose }) => {
  const current = useSessionStore((s) => s.current);
  const liveTools = useSessionStore((s) => s.liveTools);
  const liveInlineBash = useSessionStore((s) => s.liveInlineBash);
  const tabs = useTerminalStore((s) => s.tabs);
  const cwd = useWorkspaceStore((s) => s.cwd);
  const gitDiff = useWorkspaceStore((s) => s.gitDiff);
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

  const operations = useMemo(() => {
    const results = new Map<string, { isError: boolean; durationMs?: number }>();
    for (const entry of current?.linearEntries ?? []) {
      if (entry.kind === "message" && entry.message.role === "toolResult") {
        results.set(entry.message.toolCallId, {
          isError: entry.message.isError,
          durationMs: entry.message.details?.durationMs,
        });
      }
    }

    const list: Operation[] = [];
    const seen = new Set<string>();
    for (const entry of current?.linearEntries ?? []) {
      for (const part of toolCallParts(entry)) {
        if (part.type !== "toolCall") continue;
        seen.add(part.id);
        const result = results.get(part.id);
        list.push({
          id: part.id,
          name: part.name,
          detail: toolDetail(part.name, part.arguments),
          status: result ? (result.isError ? "error" : "done") : "running",
          durationMs: result?.durationMs,
        });
      }
    }
    for (const [id, tool] of Object.entries(liveTools)) {
      if (seen.has(id)) continue;
      list.push({
        id,
        name: tool.toolName,
        detail: toolDetail(tool.toolName, tool.arguments),
        status: tool.status,
        durationMs: tool.durationMs,
      });
    }
    return list.reverse();
  }, [current?.linearEntries, liveTools]);

  const backgroundTasks = useMemo(() => {
    const tasks: Array<{ id: string; label: string; detail?: string; status: Operation["status"] }> = [];
    for (const [id, tool] of Object.entries(liveTools)) {
      if (tool.status === "running" || tool.status === "streamingArgs") {
        tasks.push({
          id,
          label: tool.toolName,
          detail: toolDetail(tool.toolName, tool.arguments),
          status: tool.status,
        });
      }
    }
    if (liveInlineBash) {
      tasks.push({
        id: "inline-bash",
        label: t("session.panel.bash"),
        detail: liveInlineBash.command,
        status: "running",
      });
    }
    for (const tab of tabs) {
      if (!tab.exited && tab.cwd === cwd) {
        tasks.push({ id: tab.id, label: t("session.panel.terminal"), detail: tab.title, status: "running" });
      }
    }
    return tasks;
  }, [liveTools, liveInlineBash, tabs, cwd, t]);

  if (!current) return null;

  const contextPct = Math.min(100, Math.round(current.contextStats.usageRatio * 100));
  const gitFiles = gitDiff?.files ?? [];
  const branch = gitDiff?.branch;

  const sectionTitle = (icon: React.ReactNode, label: string) => (
    <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-tx-tertiary">
      {icon}
      <span>{label}</span>
    </div>
  );

  return (
    <aside className="absolute right-3 top-[54px] bottom-[120px] z-30 flex w-[330px] max-w-[calc(100%-24px)] flex-col overflow-hidden rounded-2xl border-[0.5px] border-bd-strong bg-elevated dsw-shadow-popover">
      <div className="flex shrink-0 items-center justify-between border-b-[0.5px] border-bd-subtle px-4 py-3">
        <div className="flex items-center gap-2 text-[13px] font-semibold text-tx-primary">
          <Activity className="h-4 w-4 text-accent" />
          {t("session.panel.title")}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg p-1 text-tx-tertiary hover:bg-hover hover:text-tx-primary"
          title={t("session.panel.close")}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3.5 text-xs">
        <div className="space-y-2 rounded-xl bg-surface/70 p-3">
          <div className="flex min-w-0 items-center gap-2">
            <FolderKanban className="h-4 w-4 shrink-0 text-tx-secondary" />
            <span className="shrink-0 font-medium text-tx-primary">PRAgent</span>
            <span className="truncate text-tx-muted" title={cwd}>
              · {cwd || t("session.panel.noWorkspace")}
            </span>
          </div>
          <div className="flex min-w-0 items-center gap-2 text-[11px] text-tx-muted">
            <GitBranch className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {branch || (gitDiff?.isGitRepo ? t("session.panel.gitRepo") : t("session.panel.notGitRepo"))}
            </span>
            <span className="shrink-0">· {t("session.panel.projectDir")}</span>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-1.5">
          {[
            [t("session.panel.turns"), String(metrics.turns)],
            [t("session.panel.steps"), String(metrics.steps)],
            [t("session.panel.tokens"), formatCompactTokens(metrics.totalTokens)],
          ].map(([label, value]) => (
            <div key={label} className="rounded-lg border-[0.5px] border-bd-subtle px-2 py-2">
              <div className="text-[10px] text-tx-muted">{label}</div>
              <div className="mt-0.5 font-mono text-[14px] font-semibold text-tx-primary">{value}</div>
            </div>
          ))}
        </div>

        <div>
          {sectionTitle(<GitCompare className="h-3.5 w-3.5" />, t("session.panel.gitChanges"))}
          {gitFiles.length === 0 ? (
            <div className="px-1 text-[11px] text-tx-muted">{t("session.panel.noGitChanges")}</div>
          ) : (
            <div className="space-y-1">
              {gitFiles.slice(0, 5).map((file) => (
                <div key={file.path} className="flex items-center gap-2 rounded-lg px-1 py-1">
                  <span className="w-3 shrink-0 font-mono text-[10px] text-accent">{file.status}</span>
                  <span className="truncate flex-1 font-mono text-[10px] text-tx-secondary" title={file.path}>
                    {file.path}
                  </span>
                  <span className="shrink-0 text-[10px] text-success">+{file.addedLines}</span>
                  <span className="shrink-0 text-[10px] text-danger">-{file.removedLines}</span>
                </div>
              ))}
              {gitFiles.length > 5 && (
                <div className="px-1 text-[10px] text-tx-muted">
                  {t("session.panel.moreFiles", { count: gitFiles.length - 5 })}
                </div>
              )}
            </div>
          )}
        </div>

        <div>
          {sectionTitle(<Loader2 className="h-3.5 w-3.5" />, t("session.panel.background"))}
          {backgroundTasks.length === 0 ? (
            <div className="px-1 text-[11px] text-tx-muted">{t("session.panel.noBackground")}</div>
          ) : (
            <div className="space-y-1">
              {backgroundTasks.map((task) => (
                <div key={task.id} className="flex items-center gap-2 rounded-lg bg-surface/70 px-2 py-1.5">
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                  <span className="truncate flex-1 text-[11px] text-tx-secondary" title={task.detail}>
                    {task.label}
                    {task.detail ? ` · ${task.detail}` : ""}
                  </span>
                  <span className="shrink-0 text-[10px] text-accent">{t("session.panel.running")}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div>
          {sectionTitle(<Clock3 className="h-3.5 w-3.5" />, t("session.panel.operations"))}
          {operations.length === 0 ? (
            <div className="px-1 text-[11px] text-tx-muted">{t("session.panel.noOperations")}</div>
          ) : (
            <div className="space-y-0.5">
              {operations.slice(0, 8).map((operation) => {
                const labelKey = TOOL_LABEL_KEYS[operation.name];
                const label = labelKey ? t(labelKey) : operation.name;
                return (
                  <div key={operation.id} className="flex items-center gap-2 rounded-lg px-1 py-1">
                    {operation.status === "error" ? (
                      <XCircle className="h-3.5 w-3.5 shrink-0 text-danger" />
                    ) : operation.status === "done" ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" />
                    ) : (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                    )}
                    <span className="truncate flex-1 text-[11px] text-tx-secondary" title={operation.detail}>
                      {label}
                      {operation.detail ? ` · ${operation.detail}` : ""}
                    </span>
                    {operation.durationMs !== undefined && (
                      <span className="shrink-0 font-mono text-[10px] text-tx-muted">
                        {formatElapsedDuration(operation.durationMs, locale)}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t-[0.5px] border-bd-subtle pt-3 text-[10px] text-tx-muted">
          <span>{t("session.panel.context", { pct: contextPct })}</span>
          <span>{t("session.panel.cache", { pct: formatCacheHitRate(metrics.cachePct) })}</span>
        </div>
      </div>
    </aside>
  );
};
