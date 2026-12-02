import React, { useState } from "react";
import {
  AlertCircle,
  Atom,
  ChevronDown,
  ChevronRight,
  Loader2,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { formatToolDuration } from "@/lib/agentHelpers";
import { markUserLayoutIntent } from "@/lib/layoutIntent";
import { useSessionStore, type LiveToolExec } from "@/stores/useSessionStore";
import { isToolSummaryError, type ProcessSegment } from "@/lib/processSegments";
import { ToolCard, type ToolCardProps } from "@/components/tools/ToolCard";
import { Collapse } from "@/components/ui/Collapse";
import {
  CallsDiffStat,
  describeRunningCall,
  summarizeCallsDiff,
  summarizeCompletedCalls,
} from "@/components/tools/ToolCallGroup";
import { ThinkingBlock } from "./ThinkingBlock";
import type { PairedToolResult } from "./MessageBubble";

const EMPTY_LIVE_TOOLS: Record<string, LiveToolExec> = {};

type ToolCallPart = { id: string; name: string; arguments: Record<string, unknown> };

/** Shared status derivation for a persisted tool call (used by bubbles and merged rows). */
export function toolCardPropsFor(
  part: ToolCallPart,
  paired: PairedToolResult | undefined,
  live: LiveToolExec | undefined,
  activeRunInThisSession: boolean,
  canStillBeRunning: boolean,
  interruptedText: string
): ToolCardProps {
  const status: ToolCardProps["status"] = paired
    ? paired.isError
      ? "error"
      : "done"
    : activeRunInThisSession && live
      ? live.status
      : canStillBeRunning
        ? "running"
        : "error";
  const fallbackResult =
    !paired && status === "error"
      ? live?.resultContent ?? [{ type: "text" as const, text: live?.output || interruptedText }]
      : undefined;
  const liveArgs =
    live?.arguments && Object.keys(live.arguments).length > 0 ? live.arguments : undefined;
  return {
    toolCallId: part.id,
    toolName: part.name,
    argumentsObj: liveArgs ?? part.arguments,
    status,
    startedAt: live?.startedAt,
    durationMs: paired?.details?.durationMs ?? live?.durationMs,
    liveOutput: !paired && status !== "done" && status !== "error" ? live?.output : undefined,
    resultContent: paired?.content ?? fallbackResult,
    details: paired?.details ?? live?.details,
  };
}

interface ProcessSegmentRowProps {
  segment: ProcessSegment;
  toolResultMap: Record<string, PairedToolResult>;
  latestAssistantId?: string;
  /** Run state of the owning session when it is not the main one (subagent inspector). */
  runActiveOverride?: boolean;
  /** True when this trailing process row is waiting for the model's next turn. */
  awaitingFollowup?: boolean;
}

/** One collapsible row for all thinking and tool calls between two pieces of text. */
export const ProcessSegmentRow: React.FC<ProcessSegmentRowProps> = ({
  segment,
  toolResultMap,
  latestAssistantId,
  runActiveOverride,
  awaitingFollowup = false,
}) => {
  const [open, setOpen] = useState(false);
  const { locale, t } = useI18n();
  const hasUnpaired = segment.refs.some(
    (r) => r.part.type === "toolCall" && !toolResultMap[r.part.id]
  );
  const liveTools = useSessionStore((s) =>
    runActiveOverride === undefined &&
    hasUnpaired &&
    s.isRunning &&
    s.runningSessionId === s.current?.sessionId
      ? s.liveTools
      : EMPTY_LIVE_TOOLS
  );
  const mainRunActive = useSessionStore(
    (s) => s.isRunning && s.runningSessionId === s.current?.sessionId
  );
  const thinkingDurationsByEntryId = useSessionStore((s) => s.thinkingDurationsByEntryId);
  const activeRun = runActiveOverride ?? mainRunActive;

  const calls: ToolCardProps[] = [];
  let thinkingChars = 0;
  const items = segment.refs.map((ref) => {
    if (ref.part.type === "thinking") {
      thinkingChars += ref.part.thinking.length;
      return {
        key: `${ref.entryId}-${ref.partIdx}`,
        thinking: ref.part.thinking,
        durationMs: thinkingDurationsByEntryId[ref.entryId]?.[ref.partIdx],
      };
    }
    const call = toolCardPropsFor(
      ref.part,
      toolResultMap[ref.part.id],
      liveTools[ref.part.id],
      activeRun,
      activeRun && ref.entryId === latestAssistantId,
      t("tool.interrupted")
    );
    calls.push(call);
    return { key: ref.part.id, call };
  });

  const runningCall = calls.find((c) => c.status === "running" || c.status === "streamingArgs");
  const errorCount = calls.filter(isToolSummaryError).length;
  const completedCount = calls.filter((c) => c.status === "done" || c.status === "error").length;
  const totalDurationMs = calls.reduce((acc, c) => acc + (c.durationMs ?? 0), 0);
  const diffStat = runningCall ? null : summarizeCallsDiff(calls);
  const summary = runningCall
    ? describeRunningCall(runningCall, t)
    : calls.length > 0
      ? summarizeCompletedCalls(calls, t, locale)
      : t("thinking.done", { count: thinkingChars });

  return (
    <div className="my-0.5 flex flex-col">
      <button
        type="button"
        onClick={() => {
          markUserLayoutIntent();
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        className="group flex items-center gap-1.5 py-0.5 px-1 -mx-1 rounded-lg text-[13px] leading-[24px] text-tx-tertiary hover:bg-hover hover:text-tx-secondary transition-colors self-start max-w-full cursor-pointer"
      >
        {runningCall || awaitingFollowup ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin text-accent shrink-0" />
        ) : errorCount > 0 ? (
          <AlertCircle className="w-3.5 h-3.5 text-danger shrink-0" />
        ) : calls.length === 0 ? (
          <Atom className="w-3.5 h-3.5 text-accent/80 shrink-0" />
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
        ) : calls.length > 0 ? (
          errorCount > 0 ? (
            <span className="text-[11px] text-danger shrink-0">
              {t("tool.failedCount", { count: errorCount })}
            </span>
          ) : totalDurationMs > 0 ? (
            <span className="text-[11px] text-tx-muted shrink-0 tabular-nums">
              {formatToolDuration(totalDurationMs)}
            </span>
          ) : null
        ) : null}
        <span className="text-tx-muted opacity-50 group-hover:opacity-100 transition-opacity shrink-0">
          {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        </span>
        {calls.length > 0 && <CallsDiffStat diff={diffStat} />}
      </button>

      <Collapse open={open}>
        <div className="mt-1 mb-1 ml-[10px] pl-3 border-l-[0.5px] border-bd-strong flex flex-col gap-0.5">
          {items.map((item) =>
            item.call ? (
              <ToolCard key={item.key} {...item.call} />
            ) : (
              <ThinkingBlock
                key={item.key}
                thinking={item.thinking ?? ""}
                durationMs={item.durationMs}
              />
            )
          )}
        </div>
      </Collapse>
    </div>
  );
};
