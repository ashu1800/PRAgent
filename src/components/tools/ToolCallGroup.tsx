import React, { memo, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useFollowupLabel } from "@/hooks/useWaitingWork";
import { formatToolDuration } from "@/lib/agentHelpers";
import { describeRunningCall, summarizeCompletedCalls } from "@/lib/toolSummary";
import { resolveSummaryIconKind } from "@/lib/processIcon";
import { markUserLayoutIntent } from "@/lib/layoutIntent";
import { mergeFileToolCalls } from "@/lib/fileRowMerge";
import { summarizeToolOutcomes, toolSkipReason } from "@/lib/processSegments";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { ProcessActionIcon } from "./ProcessActionIcon";
import { ToolCard, type ToolCardProps } from "./ToolCard";
import { ToolResultImages } from "./ToolResultImages";
import { LiveFileProgress } from "./LiveFileProgress";
import { useCommandGroup } from "@/components/chat/commandTarget";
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

export function ToolGroupStatus({ counts }: { counts: ReturnType<typeof summarizeToolOutcomes> }) {
  const { t } = useI18n();
  const labels = [
    counts.skipped && counts.completed && t("tool.completedCount", { count: counts.completed }),
    counts.skipped && t("tool.skippedCount", { count: counts.skipped }),
    counts.failed && t("tool.failedCount", { count: counts.failed }),
    counts.missed && t("tool.missedCount", { count: counts.missed }),
    counts.timeout && t("tool.timeoutCount", { count: counts.timeout }),
    counts.incomplete && t("tool.incompleteCount", { count: counts.incomplete }),
  ].filter(Boolean).join(" · ");
  const elapsed = counts.duration > 0 ? formatToolDuration(counts.duration) : "";
  if (!labels) return elapsed;
  const tone = counts.failed || counts.timeout ? "error" : counts.missed || counts.incomplete ? "aborted" : "skipped";
  return <span className="pragent-tool-status max-w-full" data-tone={tone}
    title={[labels, elapsed].filter(Boolean).join(" · ")}><span className="truncate">{labels}</span></span>;
}

export const ToolCallGroup: React.FC<ToolCallGroupProps> = memo(({ calls, awaitingFollowup = false }) => {
  const groupToolCalls = useAppStore((s) => s.groupToolCalls);

  if (!groupToolCalls || calls.length === 1) {
    return (
      <>
        {calls.map((c, idx) => (
          <React.Fragment key={c.toolCallId}>
            <ToolCard {...c} awaitingFollowup={awaitingFollowup && idx === calls.length - 1} />
            <ToolResultImages calls={[c]} />
          </React.Fragment>
        ))}
      </>
    );
  }

  const runningCall = calls.find(
    (c) => c.status === "running" || c.status === "streamingArgs"
  );

  return (
    <GroupedCallsInner
      calls={calls}
      runningCall={runningCall}
      awaitingFollowup={awaitingFollowup && !runningCall}
    />
  );
});
ToolCallGroup.displayName = "ToolCallGroup";

const GroupedCallsInner: React.FC<{
  calls: ToolCardProps[];
  runningCall?: ToolCardProps;
  awaitingFollowup: boolean;
}> = ({ calls, runningCall, awaitingFollowup }) => {
  const [open, setOpen] = useState(false);
  const { locating, call: selected } = useCommandGroup(calls, setOpen);
  const { locale, t } = useI18n();
  const processLayout = useAppStore((s) => s.experience.processLayout);
  const mergedEntries = useMemo(() => mergeFileToolCalls(calls, selected?.toolCallId), [calls, selected]);

  const cwd = useWorkspaceStore((s) => runningCall ? s.cwd : undefined);
  const followupLabel = useFollowupLabel(awaitingFollowup);
  const counts = useMemo(() => summarizeToolOutcomes(calls), [calls]);
  const summaryCalls = counts.skipped ? calls.filter((call) => !toolSkipReason(call)) : calls;
  const summary = runningCall
    ? describeRunningCall(runningCall, t, cwd)
    : awaitingFollowup
      ? followupLabel
      : summaryCalls.length ? summarizeCompletedCalls(summaryCalls, t, locale) : t("tool.status.skipped");
  const isRunning = Boolean(runningCall || awaitingFollowup);
  const diffStat = isRunning ? null : summarizeCallsDiff(calls);
  const summaryIconKind = resolveSummaryIconKind({
    runningToolName: runningCall?.toolName,
    awaitingFollowup,
    errorCount: isRunning ? 0 : counts.errorCount,
    toolNames: summaryCalls.map((c) => c.toolName),
    skipped: counts.skipped,
  });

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
        className="pragent-process-toggle group flex min-h-[28px]"
      >
        <ProcessActionIcon kind={summaryIconKind} active={isRunning} />
        <span className={`truncate ${isRunning ? "text-tx-primary" : ""}`}>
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
        {diffStat ? (
          <FlipDiffDigits added={diffStat.addedLines} removed={diffStat.removedLines} />
        ) : (
          <CallsDiffStat diff={diffStat} />
        )}
        <span className="ml-auto max-w-[55%] shrink-0 text-[12px] tabular-nums text-tx-secondary">
          {runningCall?.status === "streamingArgs" ? (
            <span className="pragent-tool-status" data-tone="running">{t("tool.status.preparing")}</span>
          ) : !isRunning && (
            <ToolGroupStatus counts={counts} />
          )}
        </span>
        <ChevronRight aria-hidden="true" className="pragent-process-chevron" />
      </button>
      <ToolResultImages calls={calls} />

      <Collapse open={open} durationMs={locating ? 0 : undefined}>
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
