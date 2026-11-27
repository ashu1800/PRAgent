import React, { useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
} from "lucide-react";
import { useI18n, type I18nKey } from "@/lib/i18n";
import { useAppStore } from "@/stores/useAppStore";
import { ToolCard, type ToolCardProps } from "./ToolCard";

interface ToolCallGroupProps {
  calls: ToolCardProps[];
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
      case "exit_plan_mode":
        pushUnique(t("tool.verb.plan"));
        break;
      case "get_goal":
      case "create_goal":
      case "update_goal":
        pushUnique(t("tool.verb.goal"));
        break;
      default:
        pushUnique(t("tool.verb.other", { name: c.toolName }));
    }
  }
  return actions.join(locale === "zh-CN" ? "，" : ", ");
}

export function describeRunningCall(c: ToolCardProps, t: TranslateFn): string {
  const arg =
    c.toolName === "bash"
      ? typeof c.argumentsObj?.command === "string"
        ? c.argumentsObj.command
        : ""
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
            : typeof c.argumentsObj?.path === "string"
              ? c.argumentsObj.path
              : "";
  const verb =
    c.toolName === "bash"
      ? t("tool.running.bash")
      : c.toolName === "read"
        ? t("tool.running.read")
        : c.toolName === "edit"
          ? t("tool.running.edit")
          : c.toolName === "grep"
            ? t("tool.running.grep")
            : c.toolName === "find"
              ? t("tool.running.find")
              : c.toolName === "ls"
                ? t("tool.running.ls")
                : c.toolName === "exit_plan_mode"
                  ? t("tool.running.plan")
                  : c.toolName === "get_goal" ||
                      c.toolName === "create_goal" ||
                      c.toolName === "update_goal"
                    ? t("tool.running.goal")
                    : t("tool.running.write");
  return arg ? `${verb} · ${arg}` : verb;
}

export const ToolCallGroup: React.FC<ToolCallGroupProps> = ({ calls }) => {
  const groupToolCalls = useAppStore((s) => s.groupToolCalls);

  if (!groupToolCalls) {
    return (
      <>
        {calls.map((c) => (
          <ToolCard key={c.toolCallId} {...c} />
        ))}
      </>
    );
  }

  if (calls.length === 1) {
    return <ToolCard {...calls[0]} />;
  }

  const runningCall = calls.find(
    (c) => c.status === "running" || c.status === "streamingArgs"
  );
  const errorCount = calls.filter((c) => c.status === "error").length;

  return (
    <GroupedCallsInner
      calls={calls}
      runningCall={runningCall}
      errorCount={errorCount}
    />
  );
};

const GroupedCallsInner: React.FC<{
  calls: ToolCardProps[];
  runningCall?: ToolCardProps;
  errorCount: number;
}> = ({ calls, runningCall, errorCount }) => {
  const [open, setOpen] = useState(false);
  const { locale, t } = useI18n();

  const summary = runningCall
    ? describeRunningCall(runningCall, t)
    : summarizeCompletedCalls(calls, t, locale);
  const completedCount = calls.filter(
    (c) => c.status === "done" || c.status === "error"
  ).length;
  const totalDurationMs = calls.reduce((acc, c) => acc + (c.durationMs ?? 0), 0);

  return (
    <div className="my-0.5 flex flex-col">
      {/* DSH Fold Header matching ">_ 执行了命令，已读取图片，修改了文件" */}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="group flex items-center gap-1.5 py-0.5 px-1 -mx-1 rounded-lg text-[13px] leading-[24px] text-tx-tertiary hover:bg-hover hover:text-tx-secondary transition-colors self-start max-w-full cursor-pointer"
      >
        {runningCall ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin text-accent shrink-0" />
        ) : errorCount > 0 ? (
          <AlertCircle className="w-3.5 h-3.5 text-danger shrink-0" />
        ) : (
          <CheckCircle2 className="w-3.5 h-3.5 text-success shrink-0" />
        )}
        <span
          className={`truncate ${
            runningCall ? "text-tx-primary" : "text-tx-tertiary group-hover:text-tx-secondary"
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
        ) : errorCount > 0 ? (
          <span className="text-[11px] text-danger shrink-0">
            {t("tool.failedCount", { count: errorCount })}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 shrink-0 tabular-nums">
            <span className="inline-flex items-center rounded-full bg-success-bg px-1.5 py-0 text-[10px] leading-4 text-success">
              {t("tool.status.done")} · {calls.length}
            </span>
            {totalDurationMs > 0 && (
              <span className="text-[11px] text-tx-muted">{totalDurationMs}ms</span>
            )}
          </span>
        )}
        <span className="text-tx-muted opacity-50 group-hover:opacity-100 transition-opacity shrink-0">
          {open ? (
            <ChevronDown className="w-3.5 h-3.5" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5" />
          )}
        </span>
      </button>

      {open && (
        <div className="mt-1 mb-1 ml-[10px] pl-3 border-l-[0.5px] border-bd-strong flex flex-col gap-0.5">
          {calls.map((c) => (
            <ToolCard key={c.toolCallId} {...c} />
          ))}
        </div>
      )}
    </div>
  );
};
