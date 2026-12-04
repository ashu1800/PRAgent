import React, { memo, useMemo, useState } from "react";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Loader2,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { formatToolDuration } from "@/lib/agentHelpers";
import { describeRunningCall, summarizeCompletedCalls } from "@/lib/toolSummary";
import { markUserLayoutIntent } from "@/lib/layoutIntent";
import { mergeFileToolCalls } from "@/lib/fileRowMerge";
import { isToolSummaryError } from "@/lib/processSegments";
import { useAppStore } from "@/stores/useAppStore";
import { ToolCard, type ToolCardProps } from "./ToolCard";
import { LiveFileProgress } from "./LiveFileProgress";
import { Collapse } from "@/components/ui/Collapse";
import {
  FlipDiffDigits,
  ProcessColumnContainer,
  RollingSummaryText,
  TextShimmer,
} from "@/components/chat/MotionPrimitives";

export { describeRunningCall, summarizeCompletedCalls };

interface ToolCallGroupProps {
  calls: ToolCardProps[];
  awaitingFollowup?: boolean;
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
  const processLayout = useAppStore((s) => s.experience.processLayout);
  const mergedEntries = useMemo(() => mergeFileToolCalls(calls), [calls]);

  const summary = runningCall
    ? describeRunningCall(runningCall, t)
    : summarizeCompletedCalls(calls, t, locale);
  const completedCount = calls.filter(
    (c) => c.status === "done" || c.status === "error"
  ).length;
  const totalDurationMs = calls.reduce((acc, c) => acc + (c.durationMs ?? 0), 0);
  const diffStat = runningCall ? null : summarizeCallsDiff(calls);
  const isRunning = Boolean(runningCall || awaitingFollowup);

  return (
    <div className="my-0.5 flex min-w-0 flex-col">
      {/* DSH Fold Header matching ">_ 执行了命令，已读取图片，修改了文件" */}
      <button
        type="button"
        aria-expanded={open}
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
            isRunning
              ? "text-tx-primary"
              : "text-tx-tertiary group-hover:text-tx-secondary"
          }`}
        >
          <TextShimmer active={isRunning} shimmerText={summary}>
            <RollingSummaryText text={summary} />
          </TextShimmer>
        </span>
        {runningCall && (
          <LiveFileProgress
            toolName={runningCall.toolName}
            argumentsObj={runningCall.argumentsObj}
            className="ml-1"
          />
        )}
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
        {diffStat ? (
          <FlipDiffDigits added={diffStat.addedLines} removed={diffStat.removedLines} className="ml-0.5" />
        ) : (
          <CallsDiffStat diff={diffStat} />
        )}
      </button>

      <Collapse open={open}>
        <ProcessColumnContainer
          layout={processLayout}
          open={open}
          running={Boolean(runningCall)}
          itemCount={mergedEntries.length}
        >
          {mergedEntries.map((entry) => {
            const card = (
              <ToolCard
                key={entry.key}
                {...entry.call}
                processColumn={processLayout === "column"}
                mergedFileCalls={entry.mergedCalls}
              />
            );
            return processLayout === "column" ? (
              <div key={entry.key} className="dsh-process-column-item">
                {card}
              </div>
            ) : (
              card
            );
          })}
        </ProcessColumnContainer>
      </Collapse>
    </div>
  );
};
