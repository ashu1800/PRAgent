import React, { memo, useState } from "react";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Loader2,
} from "lucide-react";
import { useI18n, type I18nKey } from "@/lib/i18n";
import { bashCommandTitle, formatToolDuration } from "@/lib/agentHelpers";
import { markUserLayoutIntent } from "@/lib/layoutIntent";
import { isToolSummaryError } from "@/lib/processSegments";
import { useAppStore } from "@/stores/useAppStore";
import { ToolCard, type ToolCardProps } from "./ToolCard";
import { Collapse } from "@/components/ui/Collapse";

interface ToolCallGroupProps {
  calls: ToolCardProps[];
  awaitingFollowup?: boolean;
}

type TranslateFn = (key: I18nKey, vars?: Record<string, string | number>) => string;

export function summarizeCompletedCalls(
  calls: ToolCardProps[],
  t: TranslateFn,
  locale: string
): string {
  const actions: string[] = [];
  const pushUnique = (label: string) => {
    if (!actions.includes(label)) actions.push(label);
  };
  for (const c of calls) {
    switch (c.toolName) {
      case "bash":
        pushUnique(t("tool.verb.bash"));
        break;
      case "read":
        pushUnique(t("tool.verb.read"));
        break;
      case "edit":
        pushUnique(t("tool.verb.edit"));
        break;
      case "write":
        pushUnique(t("tool.verb.write"));
        break;
      case "grep":
        pushUnique(t("tool.verb.grep"));
        break;
      case "find":
        pushUnique(t("tool.verb.find"));
        break;
      case "ls":
        pushUnique(t("tool.verb.ls"));
        break;
      case "web_search":
        pushUnique(t("tool.verb.webSearch"));
        break;
      case "web_fetch":
        pushUnique(t("tool.verb.webFetch"));
        break;
      case "exit_plan_mode":
        pushUnique(t("tool.verb.plan"));
        break;
      case "ask_user":
        pushUnique(t("question.title"));
        break;
      case "get_goal":
      case "create_goal":
      case "update_goal":
        pushUnique(t("tool.verb.goal"));
        break;
      case "timeline_tree":
        pushUnique(t("tl.tool.verb.tree"));
        break;
      case "timeline_task_create":
        pushUnique(t("tl.tool.verb.taskCreate"));
        break;
      case "timeline_task_update":
        pushUnique(t("tl.tool.verb.taskUpdate"));
        break;
      case "timeline_pull":
        pushUnique(t("tl.tool.verb.pull"));
        break;
      case "timeline_read":
        pushUnique(t("tl.tool.verb.read"));
        break;
      case "timeline_reply":
        pushUnique(t("tl.tool.verb.reply"));
        break;
      default:
        pushUnique(t("tool.verb.other", { name: c.toolName }));
    }
  }
  return actions.join(locale === "zh-CN" ? "，" : ", ");
}

export function describeRunningCall(c: ToolCardProps, t: TranslateFn): string {
  if (c.toolName === "ask_user") return t("question.title");
  const arg =
    c.toolName === "bash"
      ? bashCommandTitle(c.argumentsObj) ||
        (typeof c.argumentsObj?.command === "string"
          ? c.argumentsObj.command
          : typeof c.argumentsObj?.job_id === "string"
            ? `job:${c.argumentsObj.job_id}`
            : "")
      : c.toolName === "grep" || c.toolName === "find"
        ? typeof c.argumentsObj?.pattern === "string"
          ? c.argumentsObj.pattern
          : ""
        : c.toolName === "exit_plan_mode"
          ? typeof c.argumentsObj?.title === "string"
            ? c.argumentsObj.title
            : ""
          : c.toolName === "create_goal"
            ? typeof c.argumentsObj?.objective === "string"
              ? c.argumentsObj.objective
              : ""
            : c.toolName === "web_search"
              ? typeof c.argumentsObj?.query === "string"
                ? c.argumentsObj.query
                : ""
              : c.toolName === "web_fetch"
                ? typeof c.argumentsObj?.url === "string"
                  ? c.argumentsObj.url
                  : ""
                : typeof c.argumentsObj?.path === "string"
                  ? c.argumentsObj.path
                  : "";
  const verb = (() => {
    switch (c.toolName) {
      case "bash":
        return t("tool.running.bash");
      case "read":
        return t("tool.running.read");
      case "edit":
        return t("tool.running.edit");
      case "write":
        return t("tool.running.write");
      case "grep":
        return t("tool.running.grep");
      case "find":
        return t("tool.running.find");
      case "ls":
        return t("tool.running.ls");
      case "web_search":
        return t("tool.running.webSearch");
      case "web_fetch":
        return t("tool.running.webFetch");
      case "exit_plan_mode":
        return t("tool.running.plan");
      case "get_goal":
      case "create_goal":
      case "update_goal":
        return t("tool.running.goal");
      case "timeline_tree":
        return t("tl.tool.running.tree");
      case "timeline_task_create":
        return t("tl.tool.running.taskCreate");
      case "timeline_task_update":
        return t("tl.tool.running.taskUpdate");
      case "timeline_pull":
        return t("tl.tool.running.pull");
      case "timeline_read":
        return t("tl.tool.running.read");
      case "timeline_reply":
        return t("tl.tool.running.reply");
      default:
        return t("tool.running.other", { name: c.toolName });
    }
  })();
  return arg ? `${verb} · ${arg}` : verb;
}

export function summarizeCallsDiff(
  calls: readonly ToolCardProps[]
): { addedLines: number; removedLines: number } | null {
  let addedLines = 0;
  let removedLines = 0;
  let hasDiff = false;
  for (const c of calls) {
    if (c.status === "error") continue;
    const added = c.details?.addedLines;
    const removed = c.details?.removedLines;
    if (typeof added === "number" && Number.isFinite(added)) {
      addedLines += Math.max(0, added);
      hasDiff = true;
    }
    if (typeof removed === "number" && Number.isFinite(removed)) {
      removedLines += Math.max(0, removed);
      hasDiff = true;
    }
  }
  if (!hasDiff || (addedLines === 0 && removedLines === 0)) return null;
  return { addedLines, removedLines };
}

export const CallsDiffStat: React.FC<{
  diff: { addedLines: number; removedLines: number } | null;
}> = ({ diff }) => {
  if (!diff) return null;
  return (
    <span className="inline-flex items-center gap-1 font-mono text-[11px] shrink-0 tabular-nums">
      {diff.addedLines > 0 && <span className="text-success">+{diff.addedLines}</span>}
      {diff.removedLines > 0 && <span className="text-danger">-{diff.removedLines}</span>}
    </span>
  );
};

export const ToolCallGroup: React.FC<ToolCallGroupProps> = memo(({ calls, awaitingFollowup = false }) => {
  const groupToolCalls = useAppStore((s) => s.groupToolCalls);

  if (!groupToolCalls) {
    return (
      <>
        {calls.map((c, idx) => (
          <ToolCard
            key={c.toolCallId}
            {...c}
            awaitingFollowup={awaitingFollowup && idx === calls.length - 1}
          />
        ))}
      </>
    );
  }

  if (calls.length === 1) {
    return <ToolCard key={calls[0].toolCallId} {...calls[0]} awaitingFollowup={awaitingFollowup} />;
  }

  const runningCall = calls.find(
    (c) => c.status === "running" || c.status === "streamingArgs"
  );
  const errorCount = calls.filter(isToolSummaryError).length;

  return (
    <GroupedCallsInner
      calls={calls}
      runningCall={runningCall}
      errorCount={errorCount}
      awaitingFollowup={awaitingFollowup && !runningCall}
    />
  );
});
ToolCallGroup.displayName = "ToolCallGroup";

const GroupedCallsInner: React.FC<{
  calls: ToolCardProps[];
  runningCall?: ToolCardProps;
  errorCount: number;
  awaitingFollowup: boolean;
}> = ({ calls, runningCall, errorCount, awaitingFollowup }) => {
  const [open, setOpen] = useState(false);
  const { locale, t } = useI18n();

  const summary = runningCall
    ? describeRunningCall(runningCall, t)
    : summarizeCompletedCalls(calls, t, locale);
  const completedCount = calls.filter(
    (c) => c.status === "done" || c.status === "error"
  ).length;
  const totalDurationMs = calls.reduce((acc, c) => acc + (c.durationMs ?? 0), 0);
  const diffStat = runningCall ? null : summarizeCallsDiff(calls);

  return (
    <div className="my-0.5 flex min-w-0 flex-col">
      {/* DSH Fold Header matching ">_ 执行了命令，已读取图片，修改了文件" */}
      <button
        type="button"
        onClick={() => {
          markUserLayoutIntent();
          setOpen((v) => !v);
        }}
        className="group flex items-center gap-1.5 py-0.5 px-1 -mx-1 rounded-lg text-[13px] leading-[24px] text-tx-tertiary hover:bg-hover hover:text-tx-secondary transition-colors self-start max-w-full cursor-pointer"
      >
        {runningCall || awaitingFollowup ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin text-accent shrink-0" />
        ) : errorCount > 0 ? (
          <AlertCircle className="w-3.5 h-3.5 text-danger shrink-0" />
        ) : null}
        <span
          className={`truncate ${
            runningCall || awaitingFollowup
              ? "text-tx-primary"
              : "text-tx-tertiary group-hover:text-tx-secondary"
          }`}
        >
          {summary}
        </span>
        {runningCall ? (
          <span className="inline-flex items-center rounded-full bg-accent-subtle px-1.5 py-0 text-[10px] leading-4 font-medium text-accent shrink-0 tabular-nums">
            {runningCall.status === "streamingArgs"
              ? t("tool.status.preparing")
              : t("tool.status.running")}{" "}
            · {t("tool.groupProgress", { done: completedCount, total: calls.length })}
          </span>
        ) : awaitingFollowup ? (
          <span className="inline-flex items-center rounded-full bg-accent-subtle px-1.5 py-0 text-[10px] leading-4 font-medium text-accent shrink-0">
            {t("session.status.waitingModel")}
          </span>
        ) : errorCount > 0 ? (
          <span className="text-[11px] text-danger shrink-0">
            {t("tool.failedCount", { count: errorCount })}
          </span>
        ) : totalDurationMs > 0 ? (
          <span className="text-[11px] text-tx-muted shrink-0 tabular-nums">
            {formatToolDuration(totalDurationMs)}
          </span>
        ) : null}
        <span className="text-tx-muted opacity-50 group-hover:opacity-100 transition-opacity shrink-0">
          {open ? (
            <ChevronDown className="w-3.5 h-3.5" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5" />
          )}
        </span>
        <CallsDiffStat diff={diffStat} />
      </button>

      <Collapse open={open}>
        <div className="mt-1 mb-1 ml-[10px] pl-3 border-l-[0.5px] border-bd-strong flex flex-col gap-0.5">
          {calls.map((c) => (
            <ToolCard key={c.toolCallId} {...c} />
          ))}
        </div>
      </Collapse>
    </div>
  );
};
