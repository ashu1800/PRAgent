import React, { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ChevronRight } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { formatToolDuration } from "@/lib/agentHelpers";
import { markUserLayoutIntent } from "@/lib/layoutIntent";
import { mergeFileToolCalls } from "@/lib/fileRowMerge";
import { resolveSummaryIconKind } from "@/lib/processIcon";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionLive, useSessionStore, type LiveToolExec } from "@/stores/useSessionStore";
import {
  findActiveThinkingIndex,
  isToolSummaryError,
  LIVE_PROCESS_ENTRY_ID,
  type ProcessSegment,
} from "@/lib/processSegments";
import { ProcessActionIcon } from "@/components/tools/ProcessActionIcon";
import { ToolCard, toolStopLabel, type ToolCardProps } from "@/components/tools/ToolCard";
import { ToolResultImages } from "@/components/tools/ToolResultImages";
import { Collapse } from "@/components/ui/Collapse";
import { LiveFileProgress } from "@/components/tools/LiveFileProgress";
import {
  CallsDiffStat,
  describeRunningCall,
  summarizeCallsDiff,
  summarizeCompletedCalls,
} from "@/components/tools/ToolCallGroup";
import {
  FlipDiffDigits,
  ProcessColumnContainer,
  RollingSummaryText,
  TextShimmer,
} from "@/components/chat/MotionPrimitives";
import { useCommandGroup } from "./commandTarget";
import { ThinkingBlock } from "./ThinkingBlock";
import type { PairedToolResult } from "./MessageBubble";

const EMPTY_THINKING_DURATIONS: Record<string, Record<number, number>> = {};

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
      ? [{ type: "text" as const, text: live?.output || interruptedText }]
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
    resultEntryId: paired?.entryId,
    missingResult: !paired && !live && status === "error",
    resultContent: paired?.content ?? live?.resultContent ?? fallbackResult,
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
  /** True when a live thinking block at the tail is actively streaming inside this process row. */
  liveThinkingActive?: boolean;
  liveThinkingStartedAt?: number;
}

/** One collapsible row for all thinking and tool calls between two pieces of text. */
export const ProcessSegmentRow: React.FC<ProcessSegmentRowProps> = React.memo(({
  segment,
  toolResultMap,
  latestAssistantId,
  runActiveOverride,
  awaitingFollowup = false,
  liveThinkingActive = false,
  liveThinkingStartedAt,
}) => {
  const [open, setOpen] = useState(false);
  const [showLiveSolo, setShowLiveSolo] = useState(() => liveThinkingActive);
  const [closingLiveItem, setClosingLiveItem] = useState<{
    key: string;
    thinking: string;
    startedAt?: number;
    durationMs?: number;
  } | null>(null);

  const soloSupersededByTool = !liveThinkingActive && segment.refs.some(
    (r) => r.entryId === LIVE_PROCESS_ENTRY_ID && r.part.type === "toolCall"
  );

  if (liveThinkingActive && !open && !showLiveSolo) {
    setShowLiveSolo(true);
  } else if ((open || soloSupersededByTool) && showLiveSolo) {
    setShowLiveSolo(false);
    if (closingLiveItem) {
      setClosingLiveItem(null);
    }
  }

  const { locale, t } = useI18n();
  const processLayout = useAppStore((s) => s.experience.processLayout);
  const hasUnpaired = segment.refs.some(
    (r) => r.part.type === "toolCall" && !toolResultMap[r.part.id]
  );
  const mainRunActive = useSessionStore(
    (s) => s.isRunning && s.runningSessionId === s.current?.sessionId
  );
  const liveTools = useSessionLive(
    (s) => s.liveTools,
    runActiveOverride === undefined && hasUnpaired && mainRunActive
  );
  const thinkingEntryIds = useMemo(() => {
    const ids = new Set<string>();
    for (const ref of segment.refs) {
      if (ref.part.type === "thinking") ids.add(ref.entryId);
    }
    return Array.from(ids);
  }, [segment.refs]);
  const thinkingDurationsByEntryId = useSessionStore(
    useShallow((s) => {
      if (thinkingEntryIds.length === 0) return EMPTY_THINKING_DURATIONS;
      const picked: Record<string, Record<number, number>> = {};
      for (const id of thinkingEntryIds) {
        const dur = s.thinkingDurationsByEntryId[id];
        if (dur !== undefined) picked[id] = dur;
      }
      return picked;
    })
  );
  const activeRun = runActiveOverride ?? mainRunActive;
  const liveThinking = useSessionLive((s) => {
    const parts = s.streaming?.parts;
    const part = parts?.[findActiveThinkingIndex(parts)];
    return part?.type === "thinking" ? part.thinking : undefined;
  }, liveThinkingActive);

  const { calls, thinkingChars, items, activeLiveItem } = useMemo(() => {
    let liveThinkingRefKey: string | null = null;
    if (liveThinkingActive) {
      for (let i = segment.refs.length - 1; i >= 0; i -= 1) {
        const candidate = segment.refs[i];
        if (candidate.entryId === LIVE_PROCESS_ENTRY_ID && candidate.part.type === "thinking") {
          liveThinkingRefKey = `${candidate.entryId}-${candidate.partIdx}`;
          break;
        }
      }
    }
    const nextCalls: ToolCardProps[] = [];
    let nextThinkingChars = 0;
    let foundLiveItem: {
      key: string;
      thinking: string;
      startedAt?: number;
      durationMs?: number;
    } | null = null;
    const nextItems: Array<{
      key: string;
      call?: ToolCardProps;
      thinking?: string;
      isStreaming?: boolean;
      startedAt?: number;
      durationMs?: number;
    }> = [];
    for (const ref of segment.refs) {
      const refKey = `${ref.entryId}-${ref.partIdx}`;
      if (ref.part.type === "thinking") {
        nextThinkingChars += ref.part.thinking.length;
        const isLiveItem = liveThinkingRefKey === refKey;
        const durationMs = thinkingDurationsByEntryId[ref.entryId]?.[ref.partIdx];
        const entryItem = {
          key: refKey,
          thinking: ref.part.thinking,
          isStreaming: isLiveItem,
          startedAt: isLiveItem ? liveThinkingStartedAt : undefined,
          durationMs,
        };
        if (isLiveItem) {
          foundLiveItem = {
            key: refKey,
            thinking: ref.part.thinking,
            startedAt: liveThinkingStartedAt,
            durationMs,
          };
        }
        nextItems.push(entryItem);
        continue;
      }
      const call = toolCardPropsFor(
        ref.part,
        toolResultMap[ref.part.id],
        liveTools[ref.part.id],
        activeRun,
        activeRun && ref.entryId === latestAssistantId,
        t("tool.interrupted")
      );
      nextCalls.push(call);
      nextItems.push({ key: ref.part.id, call });
    }
    return {
      calls: nextCalls,
      thinkingChars: nextThinkingChars,
      items: nextItems,
      activeLiveItem: foundLiveItem,
    };
  }, [
    segment.refs,
    liveThinkingActive,
    liveThinkingStartedAt,
    toolResultMap,
    liveTools,
    activeRun,
    latestAssistantId,
    thinkingDurationsByEntryId,
    t,
  ]);

  // 用 ref 记录最新实时思考快照，仅在 active -> inactive 退出瞬间冻结状态，
  // 避免在 render 期间同步 setState 导致每帧思考流双倍重渲染。
  const latestActiveLiveRef = useRef<typeof activeLiveItem>(null);
  const wasActiveLiveRef = useRef(false);
  useEffect(() => {
    if (activeLiveItem) {
      latestActiveLiveRef.current = { ...activeLiveItem, thinking: liveThinking ?? activeLiveItem.thinking };
      wasActiveLiveRef.current = true;
    } else if (wasActiveLiveRef.current) {
      wasActiveLiveRef.current = false;
      setClosingLiveItem(latestActiveLiveRef.current);
    }
  }, [activeLiveItem, liveThinking]);
  const soloLiveItem = activeLiveItem ?? closingLiveItem;

  const { locating, call: selected } = useCommandGroup(calls, setOpen, items);
  const mergedCallEntries = useMemo(() => mergeFileToolCalls(calls, selected?.toolCallId), [calls, selected]);
  const mergedCallMap = useMemo(() => {
    const firstCallById = new Map<string, (typeof mergedCallEntries)[number]>();
    const consumedSecondary = new Set<string>();
    for (const entry of mergedCallEntries) {
      if (entry.mergedCalls && entry.mergedCalls.length > 1) {
        const firstId = entry.mergedCalls[0].toolCallId;
        firstCallById.set(firstId, entry);
        for (let i = 1; i < entry.mergedCalls.length; i++) {
          consumedSecondary.add(entry.mergedCalls[i].toolCallId);
        }
      } else {
        firstCallById.set(entry.call.toolCallId, entry);
      }
    }
    return { firstCallById, consumedSecondary };
  }, [mergedCallEntries]);

  const displayItems = useMemo(() => {
    const out: Array<{
      key: string;
      call?: ToolCardProps;
      mergedFileCalls?: ToolCardProps[];
      thinking?: string;
      isStreaming?: boolean;
      startedAt?: number;
      durationMs?: number;
    }> = [];
    for (const item of items) {
      if (!item.call) {
        out.push(item);
        continue;
      }
      if (mergedCallMap.consumedSecondary.has(item.call.toolCallId)) {
        continue;
      }
      const merged = mergedCallMap.firstCallById.get(item.call.toolCallId);
      if (merged) {
        out.push({
          key: merged.key,
          call: merged.call,
          mergedFileCalls: merged.mergedCalls,
        });
      } else {
        out.push(item);
      }
    }
    return out;
  }, [items, mergedCallMap]);

  const runningCall = calls.find((c) => c.status === "running" || c.status === "streamingArgs");
  const errorCount = calls.filter(isToolSummaryError).length;
  const totalDurationMs = calls.reduce((acc, c) => acc + (c.durationMs ?? 0), 0);
  const diffStat = runningCall || awaitingFollowup || liveThinkingActive ? null : summarizeCallsDiff(calls);
  const isActive = Boolean(runningCall || awaitingFollowup || liveThinkingActive);
  const summaryIconKind = resolveSummaryIconKind({
    runningToolName: runningCall?.toolName,
    liveThinking: liveThinkingActive,
    awaitingFollowup,
    errorCount: isActive ? 0 : errorCount,
    toolNames: calls.map((c) => c.toolName),
    hasThinking: thinkingChars > 0,
  });
  // Live rows describe only the current operation; aggregated summaries and counters are for completed rows.
  const cwd = useWorkspaceStore((s) => runningCall ? s.cwd : undefined);
  const summary = runningCall
    ? describeRunningCall(runningCall, t, cwd)
    : liveThinkingActive || awaitingFollowup
      ? t("thinking.analyzing")
      : calls.length > 0
        ? thinkingChars > 0
          ? `${t("thinking.label")}${locale.startsWith("zh") ? "、" : ", "}${summarizeCompletedCalls(calls, t, locale)}`
          : summarizeCompletedCalls(calls, t, locale)
        : t("thinking.done", { count: thinkingChars });

  return (
    <div className="my-0.5 flex min-w-0 flex-col">
      <button
        type="button"
        onClick={() => {
          markUserLayoutIntent();
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        className="pragent-process-toggle group flex min-h-[28px]"
      >
        <ProcessActionIcon kind={summaryIconKind} active={isActive} />
        <span className={`truncate ${isActive ? "text-tx-primary" : ""}`}>
          <TextShimmer active={isActive} shimmerText={summary}>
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
        {calls.length > 0 &&
          (diffStat ? (
            <FlipDiffDigits added={diffStat.addedLines} removed={diffStat.removedLines} />
          ) : (
            <CallsDiffStat diff={diffStat} />
          ))}
        <span className="ml-auto shrink-0 text-[12px] tabular-nums text-tx-secondary">
          {runningCall?.status === "streamingArgs" ? (
            <span className="pragent-tool-status" data-tone="running">{t("tool.status.preparing")}</span>
          ) : !isActive && calls.length > 0 && (
            errorCount > 0 ? (
              <span className="pragent-tool-status" data-tone="error">
                {t(calls.some(toolStopLabel) ? "tool.incompleteCount" : "tool.failedCount", { count: errorCount })}
              </span>
            ) : totalDurationMs > 0 ? formatToolDuration(totalDurationMs) : null
          )}
        </span>
        <ChevronRight aria-hidden="true" className="pragent-process-chevron" />
      </button>
      <ToolResultImages calls={calls} />

      {showLiveSolo && soloLiveItem && !open && (
        <Collapse
          open={liveThinkingActive}
          durationMs={soloSupersededByTool || open ? 0 : 160}
          onExited={() => {
            setShowLiveSolo(false);
            setClosingLiveItem(null);
          }}
        >
          <div
            className={
              processLayout === "column"
                ? "mt-0.5"
                : "mt-1 ml-[10px] pl-3 border-l border-bd-subtle"
            }
          >
            <ThinkingBlock
              key={`solo-${soloLiveItem.key}`}
              thinking={liveThinking ?? soloLiveItem.thinking}
              isStreaming={liveThinkingActive}
              startedAt={soloLiveItem.startedAt}
              durationMs={soloLiveItem.durationMs}
              inProcessColumn={false}
              suppressHeader
              holdExpanded
            />
          </div>
        </Collapse>
      )}

      <Collapse open={open} durationMs={locating ? 0 : undefined}>
        <ProcessColumnContainer
          layout={processLayout}
          open={open}
          running={Boolean(runningCall || liveThinkingActive)}
          itemCount={displayItems.length}
        >
          {displayItems.map((item) => {
            const node = item.call ? (
              <ToolCard
                key={item.key}
                {...item.call}
                processColumn={processLayout === "column"}
                mergedFileCalls={item.mergedFileCalls}
              />
            ) : (
              <ThinkingBlock
                key={item.key}
                thinkingKey={item.key}
                thinking={(item.isStreaming ? liveThinking : undefined) ?? item.thinking ?? ""}
                isStreaming={Boolean(item.isStreaming)}
                startedAt={item.startedAt}
                durationMs={item.durationMs}
                inProcessColumn={processLayout === "column"}
                suppressHeader={Boolean(item.isStreaming)}
              />
            );
            return processLayout === "column" ? (
              <div
                key={item.key}
                className={`dsh-process-column-item ${item.isStreaming ? "py-2" : ""}`}
              >
                {node}
              </div>
            ) : (
              node
            );
          })}
        </ProcessColumnContainer>
      </Collapse>
    </div>
  );
});
