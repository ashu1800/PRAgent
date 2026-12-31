import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronRight,
  Terminal,
  Check,
  ExternalLink,
  MessageSquarePlus,
  Search,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { openUrl } from "@tauri-apps/plugin-opener";
import { summarizeToolOutcomes, toolOutcome, toolSkipReason } from "@/lib/processSegments";
import { CommandTarget, useCommandTarget } from "@/components/chat/commandTarget";
import { copyWithFeedback, openFolderWithFeedback, sendCommandWithFeedback } from "@/lib/actionFeedback";
import { CopyCheckIcon } from "@/components/ui/CopyFeedback";
import { appToast } from "@/lib/toast";
import { appendComposerReference } from "@/lib/composerDraft";
import { formatByteSize, smartContextSnapshot } from "@/lib/contextStats";
import { useTerminalStore } from "@/stores/useTerminalStore";
import { normalizeWorkspacePathKey, toRelativeDisplayPath } from "@/lib/agentHelpers";
import { isCodeRefactorWrite, readCodeRefactorFiles } from "@/lib/liveFileStats";
import { extractToolFilePath, normalizeFileToolOp } from "@/lib/fileRowMerge";
import { resolveToolIconKind } from "@/lib/processIcon";
import { ProcessActionIcon } from "./ProcessActionIcon";
import type { ToolResultContentPart, ToolResultDetails } from "@/types/ipc";
import { DiffView } from "./DiffView";
import { TodoChecklist } from "@/components/todo/TodoChecklist";
import { Tooltip } from "@/components/ui/Tooltip";
import { FlipDiffDigits, SwappingText, TextShimmer } from "@/components/chat/MotionPrimitives";
import { LiveFileProgress } from "./LiveFileProgress";
import { formatProgress } from "@/lib/timeline";
import { TODO_WRITE_TOOL_NAME, summarizeTodoList } from "@/lib/todoList";
import { useAppStore } from "@/stores/useAppStore";
import { loadSessionToolText, useSessionStore } from "@/stores/useSessionStore";
import { useFollowupLabel } from "@/hooks/useWaitingWork";
import { useSubagentStore } from "@/stores/useSubagentStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useI18n } from "@/lib/i18n";
import { webSearchSources } from "@/lib/webSearch";
import { bashCommandTitle, formatCompactToolName, formatToolDuration, pickCompactToolArg } from "@/lib/agentHelpers";
import { markCollapseBusy, markUserLayoutIntent } from "@/lib/layoutIntent";
import { AnimatePresence, useIsPresent } from "motion/react";
import * as m from "motion/react-m";
import { durations } from "@/lib/motionTokens";
import { useMotionEnabled } from "@/lib/useMotionEnabled";
import { computerReceiptLabel, computerToolAction, isComputerInput, isComputerToolName } from "@/lib/computerTool";

// 仅在展开对应的工具结果时加载专用视图，普通编程会话不预载它们。
const TaskReceiptCard = React.lazy(() => import("@/components/timeline/TaskReceiptCard").then(m => ({ default: m.TaskReceiptCard })));
const ComputerToolResult = React.lazy(() => import("./ComputerToolResult").then(m => ({ default: m.ComputerToolResult })));

const MAX_RENDERED_OUTPUT_CHARS = 50_000;

// 多段日志也只拼接显示上限加一个字符，以便判断是否需要显示截断提示。
function previewOutput(parts?: ToolResultContentPart[], limit = MAX_RENDERED_OUTPUT_CHARS) {
  let text = "";
  let first = true;
  for (const part of parts ?? []) {
    if (part.type !== "text") continue;
    if (!first) text += "\n";
    first = false;
    text += part.text.slice(0, limit + 1 - text.length);
    if (text.length > limit) break;
  }
  return text;
}

/** 带按需加载标记的工具结果文本内容下标，按升序返回。 */
function lazyTextIndexes(
  content?: ToolResultContentPart[],
  details?: ToolResultDetails
): number[] {
  const meta = details?.lazyTextParts;
  if (!meta || !content) return [];
  const indexes: number[] = [];
  for (const key of Object.keys(meta)) {
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= content.length) continue;
    if (content[index]?.type !== "text") continue;
    indexes.push(index);
  }
  return indexes.sort((a, b) => a - b);
}

/** 用按需取回的全文替换懒加载文本段，其他内容段与下标保持不变。 */
function withLoadedTexts(
  content: ToolResultContentPart[],
  indexes: readonly number[],
  loaded: Record<string, string>
): ToolResultContentPart[] {
  let changed = false;
  const next = content.slice();
  for (const index of indexes) {
    const text = loaded[String(index)];
    if (text === undefined) continue;
    next[index] = { type: "text", text };
    changed = true;
  }
  return changed ? next : content;
}

/**
 * 按需拉取历史工具结果的完整文本。仅当卡片展开且条目带 `lazyTextParts` 标记时发请求，
 * 未加载或失败时保留 Rust 传来的末尾预览，不阻塞卡片其他信息。
 */
function useLazyToolText(
  content: ToolResultContentPart[] | undefined,
  details: ToolResultDetails | undefined,
  entryId: string | undefined,
  enabled: boolean
): { content?: ToolResultContentPart[]; loading: boolean } {
  const indexes = useMemo(() => lazyTextIndexes(content, details), [content, details]);
  const metaKey = useMemo(() => {
    if (indexes.length === 0) return "";
    const meta = details?.lazyTextParts;
    return `${entryId ?? ""}|${indexes.map((i) => `${i}:${meta?.[String(i)]?.totalChars ?? 0}`).join(",")}`;
  }, [indexes, details, entryId]);
  const [state, setState] = useState<{ key: string; texts: Record<string, string> } | null>(null);
  const loaded = metaKey !== "" && state?.key === metaKey;
  const canFetch = Boolean(enabled && entryId && metaKey !== "");

  useEffect(() => {
    if (!canFetch || loaded) return;
    const sessionId = useSessionStore.getState().current?.sessionId;
    if (!sessionId) {
      setState({ key: `${metaKey}|fallback`, texts: {} });
      return;
    }
    let active = true;
    const texts: Record<string, string> = {};
    let remaining = indexes.length;
    for (const index of indexes) {
      void loadSessionToolText(sessionId, entryId!, index).then(
        (text) => {
          if (!active) return;
          texts[String(index)] = text;
          remaining -= 1;
          if (remaining <= 0) setState({ key: metaKey, texts });
        },
        () => {
          if (!active) return;
          // 失败时回退到末尾预览；再次展开可重试。
          remaining -= 1;
          if (remaining <= 0) setState({ key: `${metaKey}|fallback`, texts });
        }
      );
    }
    return () => {
      active = false;
    };
  }, [canFetch, metaKey, entryId, loaded]);

  if (!content || metaKey === "") return { content, loading: false };
  if (loaded) {
    return { content: withLoadedTexts(content, indexes, state!.texts), loading: false };
  }
  const failed = state?.key === `${metaKey}|fallback`;
  return { content, loading: canFetch && !failed };
}

interface MergedFileCallRowProps {
  call: ToolCardProps;
  idx: number;
}

const MergedFileCallRow: React.FC<MergedFileCallRowProps> = memo(({ call, idx }) => {
  const { t } = useI18n();
  const hunks = call.toolName === "edit" || call.toolName === "write" ? call.details?.hunks : undefined;
  const lazy = useLazyToolText(call.resultContent, call.details, call.resultEntryId, !hunks?.length);
  const fcOutput = hunks?.length ? "" : call.liveOutput || previewOutput(lazy.content);
  return (
    <div className="text-[12px]">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 bg-surface text-[12px] text-tx-secondary font-mono">
        <span>
          #{idx + 1} · {call.toolName}
          {call.details?.shownLines ? ` (${call.details.shownLines})` : ""}
        </span>
        <div className="flex items-center gap-2">
          <FlipDiffDigits
            added={call.details?.addedLines}
            removed={call.details?.removedLines}
          />
          {call.durationMs !== undefined && (
            <span className="tabular-nums">{formatToolDuration(call.durationMs)}</span>
          )}
        </div>
      </div>
      {hunks?.length ? (
        <DiffView hunks={hunks} />
      ) : lazy.loading ? (
        <div className="px-4 py-2.5 text-[12px] text-tx-muted">{t("common.loading")}</div>
      ) : fcOutput ? (
        <pre tabIndex={0} className="pragent-tool-io px-4 py-2.5 max-h-[180px] overflow-y-auto font-mono leading-relaxed text-tx-secondary whitespace-pre-wrap [overflow-wrap:anywhere]">
          {fcOutput.length > MAX_RENDERED_OUTPUT_CHARS
            ? `${fcOutput.slice(0, MAX_RENDERED_OUTPUT_CHARS)}\n…`
            : fcOutput}
        </pre>
      ) : null}
    </div>
  );
});
MergedFileCallRow.displayName = "MergedFileCallRow";

// 只在用户展开后建立动效节点。退场期间使用上一次渲染的内容，避免重新处理大日志。
function ToolDetails({ children }: { children: React.ReactNode }) {
  const enabled = useMotionEnabled();
  const present = useIsPresent();
  return (
    <m.div
      inert={!present}
      aria-hidden={!present || undefined}
      className="min-w-0 overflow-hidden"
      initial={enabled ? { height: 0, opacity: 0 } : false}
      animate={{ height: "auto", opacity: 1 }}
      exit={enabled ? { height: 0, opacity: 0 } : undefined}
      transition={enabled ? {
        height: { duration: durations.standard / 1000, ease: [0.32, 0.72, 0, 1] },
        opacity: { duration: durations.standard / 1000, ease: [0.32, 0.72, 0, 1] },
      } : { duration: 0 }}
    >
      {children}
    </m.div>
  );
}

/** Both task-writing tools return the same `details.timeline` receipt payload. */
export const isTimelineTaskTool = (name: string): boolean =>
  name === "timeline_task_create" || name === "timeline_task_update";

function previewToolArgsJson(args: Record<string, unknown>, limit = 200): string {
  const sample: Record<string, unknown> = {};
  let count = 0;
  for (const [k, v] of Object.entries(args)) {
    sample[k] = typeof v === "string" && v.length > limit ? `${v.slice(0, limit)}…` : v;
    count += 1;
    if (count >= 6) break;
  }
  const json = JSON.stringify(sample);
  return json.length > limit ? `${json.slice(0, limit)}…` : json;
}

export interface ToolCardProps {
  toolCallId: string;
  toolName: string;
  argumentsObj: Record<string, unknown>;
  status: "streamingArgs" | "running" | "done" | "error";
  startedAt?: number;
  durationMs?: number;
  liveOutput?: string;
  resultEntryId?: string;
  missingResult?: boolean;
  resultContent?: ToolResultContentPart[];
  details?: ToolResultDetails;
  awaitingFollowup?: boolean;
  /** When inside a `process-column` layout card, apply 36px flat row & rotating chevron styling. */
  processColumn?: boolean;
  /** Merged consecutive/same-group file operations on the same normalized file path. */
  mergedFileCalls?: ToolCardProps[];
}

const stopLabels = {
  denied: "computer.denied", missing: "tool.status.missing", timeout: "tool.status.timeout", skipped: "tool.status.skipped",
  interrupted: "tool.status.interrupted", failed: null, miss: null, active: null, done: null, nonzero: null,
} as const;

function formatToolElapsed(ms: number): string {
  const sec = Math.max(0, ms / 1000);
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m${String(s).padStart(2, "0")}s`;
}

/** Leaf component owning the 100 ms tick for smooth tenths, so the running timer never re-renders the whole card. */
const ElapsedText: React.FC<{ startedAt: number }> = memo(({ startedAt }) => {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 100);
    return () => window.clearInterval(timer);
  }, []);

  return <>{formatToolElapsed(Math.max(0, nowMs - startedAt))}</>;
});
ElapsedText.displayName = "ElapsedText";

/**
 * Follow-up status on a finished tool group; names background jobs/subagents when
 * the run is parked on them instead of claiming it is waiting for the model.
 */
const AwaitingFollowupStatus: React.FC = memo(() => {
  const label = useFollowupLabel(true);
  return (
    <span className="pragent-tool-status" data-tone="running">
      {label}
    </span>
  );
});
AwaitingFollowupStatus.displayName = "AwaitingFollowupStatus";

export const ToolCard: React.FC<ToolCardProps> = memo(({
  toolCallId,
  toolName,
  argumentsObj,
  status,
  startedAt,
  durationMs,
  liveOutput,
  resultEntryId,
  missingResult,
  resultContent,
  details,
  awaitingFollowup = false,
  processColumn = false,
  mergedFileCalls,
}) => {
  const initialBashTitle = toolName === "bash" ? bashCommandTitle(argumentsObj) : undefined;
  const [expanded, setExpanded] = useState(
    status === "running" && toolName === "bash" && !initialBashTitle
  );
  const landing = React.useContext(CommandTarget);
  const excerpt = landing && landing.id === resultEntryId ? landing.excerpt : undefined;
  const commandButton = useCommandTarget(resultEntryId, setExpanded);
  const fallbackStartRef = useRef<number>(startedAt ?? Date.now());
  if (startedAt !== undefined && fallbackStartRef.current !== startedAt) {
    fallbackStartRef.current = startedAt;
  }

  const isMergedFile = Boolean(mergedFileCalls && mergedFileCalls.length > 1);
  const isCodeRefactor = toolName === "code_refactor";
  const isCodePathTool = toolName === "code_graph" || toolName === "code_debug";
  const codeRefactorFiles = isCodeRefactor ? readCodeRefactorFiles(details) : [];
  const codeRefactorFileCount = codeRefactorFiles.length;
  const effectiveRunning = isMergedFile
    ? mergedFileCalls!.some((c) => c.status === "running" || c.status === "streamingArgs")
    : status === "running" || status === "streamingArgs";
  const mergedOutcomes = isMergedFile ? summarizeToolOutcomes(mergedFileCalls!) : null;
  const call = { status, details, missingResult, toolName, resultContent };
  const outcome = toolOutcome(call);
  const isSkipped = outcome === "skipped";
  const effectiveAwaitingFollowup = isMergedFile
    ? mergedFileCalls!.some((c) => Boolean(c.awaitingFollowup))
    : awaitingFollowup && !isSkipped;
  const codeRefactorTotals = codeRefactorFiles.reduce(
    (totals, file) => ({
      addedLines:
        totals.addedLines +
        (typeof file.addedLines === "number" && Number.isFinite(file.addedLines)
          ? Math.max(0, file.addedLines)
          : 0),
      removedLines:
        totals.removedLines +
        (typeof file.removedLines === "number" && Number.isFinite(file.removedLines)
          ? Math.max(0, file.removedLines)
          : 0),
    }),
    { addedLines: 0, removedLines: 0 }
  );
  const mergedAdded = isMergedFile
    ? mergedFileCalls!.reduce((acc, c) => acc + (c.details?.addedLines ?? 0), 0)
    : isCodeRefactor && codeRefactorFileCount > 0
      ? codeRefactorTotals.addedLines
      : (details?.addedLines ?? 0);
  const mergedRemoved = isMergedFile
    ? mergedFileCalls!.reduce((acc, c) => acc + (c.details?.removedLines ?? 0), 0)
    : isCodeRefactor && codeRefactorFileCount > 0
      ? codeRefactorTotals.removedLines
      : (details?.removedLines ?? 0);
  const effectiveDurationMs = isMergedFile
    ? mergedFileCalls!.reduce((acc, c) => acc + (c.durationMs ?? 0), 0) || durationMs
    : durationMs;
  const isRunning = effectiveRunning;
  const isMiss = mergedOutcomes
    ? !isRunning && mergedOutcomes.missed > 0 && mergedOutcomes.errorCount === 0
    : outcome === "miss";
  const isError = mergedOutcomes ? !isRunning && mergedOutcomes.errorCount > 0
    : !isMiss && !isSkipped && (status === "error" || outcome === "failed" || outcome === "timeout");
  const snapshot = isError ? undefined : smartContextSnapshot(details);
  const stopLabel = isMergedFile ? null : stopLabels[outcome];
  const isComputer = isComputerToolName(toolName);
  const receipt = isComputer && computerReceiptLabel(toolName, status, details);
  const pending = useSessionStore((s) => isComputer && isRunning && s.pendingToolApproval?.toolCallId === toolCallId);

  const openFilePreview = useWorkspaceStore((s) => s.openFilePreview);
  const setActiveMainView = useAppStore((s) => s.setActiveMainView);
  const childId = typeof details?.childId === "string" ? details.childId : undefined;
  const currentSessionId = useSessionStore((s) => childId ? s.current?.sessionId : undefined);
  const childLiveInfo = useSubagentStore(useShallow((s) => {
    if (!childId || !currentSessionId) return undefined;
    const child = s.subagentTrees[currentSessionId]?.subagents.find((item) => item.childId === childId);
    return child && { status: child.status, rootSessionId: child.rootSessionId };
  }));
  const openSubagentInspector = useSubagentStore((s) => s.openSubagentInspector);
  const [copiedField, setCopiedField] = useState<"cmd" | "out" | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const { t } = useI18n();

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const handleCopyField = (kind: "cmd" | "out", value: string) => {
    void copyWithFeedback(value).then((ok) => {
      if (!ok) return;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      setCopiedField(kind);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedField((prev) => (prev === kind ? null : prev));
      }, 1500);
    });
  };

  const handleQuoteOutput = (value: string) => {
    appendComposerReference(`\`\`\`text\n${value}\n\`\`\``);
  };

  const handleLookupSmartContext = (id: string) => {
    appendComposerReference(t("tool.smartContext.lookupPrompt", { id }));
  };

  const handleSendToTerminal = (command: string) => {
    setActiveMainView("terminal");
    const termState = useTerminalStore.getState();
    const cwd = useWorkspaceStore.getState().cwd;
    const activeId = cwd && termState.activeByCwd.get(normalizeWorkspacePathKey(cwd));
    const activeTerm = termState.tabs.find((tab) => tab.id === activeId && !tab.exited);
    void sendCommandWithFeedback(command, activeTerm?.id);
  };

  const handleOpenFullLog = (fullPath: string) => {
    const curCwd = useWorkspaceStore.getState().cwd;
    // Windows 路径键使用反斜杠。只用规范化结果比较目录边界，打开时保留文件名大小写。
    const normFull = normalizeWorkspacePathKey(fullPath).replace(/\\/g, "/");
    const normCwd = normalizeWorkspacePathKey(curCwd ?? "").replace(/\\/g, "/");
    if (curCwd && (normCwd || curCwd === "/") && normFull.startsWith(`${normCwd}/`)) {
      const rel = fullPath.trim().replace(/\\/g, "/").slice(normCwd.length + 1);
      void openFilePreview(rel).then((result) => {
        if (result === "file") setActiveMainView("files");
        else if (result === null) appToast.error(t("files.openError", { path: rel }));
      });
      return;
    }
    const parent = fullPath.replace(/[\\/][^\\/]*$/, "") || fullPath;
    void openFolderWithFeedback(parent);
  };

  const fileOp = normalizeFileToolOp(toolName);
  const cwd = useWorkspaceStore((s) => (fileOp || isCodeRefactor || isCodePathTool) ? s.cwd : undefined);
  const refactorPath =
    codeRefactorFileCount === 1
      ? (codeRefactorFiles[0].recordedPath ?? codeRefactorFiles[0].path)
      : undefined;
  const rawPath = fileOp
    ? extractToolFilePath(argumentsObj, details)
    : isCodeRefactor
      ? (codeRefactorFileCount > 1
          ? undefined
          : typeof argumentsObj?.path === "string" ? argumentsObj.path : refactorPath)
      : typeof argumentsObj?.path === "string" ? argumentsObj.path : undefined;
  const pathArg = (fileOp || isCodeRefactor || isCodePathTool) && rawPath ? toRelativeDisplayPath(rawPath, cwd) : rawPath;
  const cmdArg = typeof argumentsObj?.command === "string" ? argumentsObj.command : undefined;
  const bashTitle = toolName === "bash" ? bashCommandTitle(argumentsObj) : undefined;
  const bashJobArg =
    toolName === "bash" && typeof argumentsObj?.job_id === "string"
      ? argumentsObj.job_id
      : undefined;
  const planTitleArg =
    typeof argumentsObj?.title === "string" ? argumentsObj.title : undefined;
  const questionTitle = toolName === "ask_user" && typeof argumentsObj?.question === "string"
    ? argumentsObj.question
    : undefined;
  const questionResult = toolName === "ask_user" ? details?.userQuestion : undefined;
  const webSearch = toolName === "web_search" ? details?.webSearch : undefined;
  const webSearchEngines = webSearch ? webSearchSources(webSearch.engine, webSearch.engines) : [];

  const toolIconKind = resolveToolIconKind(toolName);

  const isDone = status === "done";
  const titleLabel = (() => {
    if (toolName === "ask_user") return t("question.title");
    if (isComputer) return t("tool.computer");
    if (isRunning) {
      switch (toolName) {
        case "read":
          return t("tool.running.read");
        case "write":
          return t("tool.running.write");
        case "edit":
          return t("tool.running.edit");
        case "code_refactor":
          return t("tool.running.codeRefactor");
        case "code_advisor":
          return t("tool.running.codeAdvisor");
        case "code_graph":
          return t("tool.running.codeGraph");
        case "code_debug":
          return t("tool.running.codeDebug");
        case "team_coordination":
          return t("tool.running.teamCoordination");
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
        case "record_verification":
          return t("tool.running.recordVerification");
        case "exit_plan_mode":
          return t("tool.running.plan");
        case "get_goal":
        case "create_goal":
        case "update_goal":
          return t("tool.running.goal");
        case TODO_WRITE_TOOL_NAME:
          return t("tool.running.todoList");
        case "bash":
          return t("tool.running.bash");
        case "subagent":
          return t("tool.subagent.spawn");
        case "subagent_fork":
          return t("tool.subagent.fork");
        case "list_subagent_models":
          return t("tool.subagent.listModels");
        case "list_agents":
          return t("tool.subagent.listAgents");
        case "send_message":
          return t("tool.subagent.sendMessage");
        case "wait_agent":
          return t("tool.subagent.waitAgent");
        case "interrupt_agent":
          return t("tool.subagent.interrupt");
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
          return t("tool.running.other", { name: formatCompactToolName(toolName) });
      }
    }
    if (isDone) {
      switch (toolName) {
        case "read":
          return t("tool.verb.read");
        case "write":
          return t("tool.verb.write");
        case "edit":
          return t("tool.verb.edit");
        case "code_refactor":
          return isCodeRefactorWrite(details) ? t("tool.verb.codeRefactor") : t("tool.codeRefactor");
        case "code_advisor":
          return t("tool.verb.codeAdvisor");
        case "code_graph":
          return t("tool.verb.codeGraph");
        case "code_debug":
          return t("tool.verb.codeDebug");
        case "team_coordination":
          return t("tool.verb.teamCoordination");
        case "grep":
          return t("tool.verb.grep");
        case "find":
          return t("tool.verb.find");
        case "ls":
          return t("tool.verb.ls");
        case "web_search":
          return t("tool.verb.webSearch");
        case "web_fetch":
          return t("tool.verb.webFetch");
        case "record_verification":
          return t("tool.verb.recordVerification");
        case "exit_plan_mode":
          return t("tool.verb.plan");
        case "get_goal":
        case "create_goal":
        case "update_goal":
          return t("tool.verb.goal");
        case TODO_WRITE_TOOL_NAME:
          return t("tool.verb.todoList");
        case "bash":
          return t("tool.verb.bash");
        case "subagent":
          return t("tool.subagent.spawn");
        case "subagent_fork":
          return t("tool.subagent.fork");
        case "list_subagent_models":
          return t("tool.subagent.listModels");
        case "list_agents":
          return t("tool.subagent.listAgents");
        case "send_message":
          return t("tool.subagent.sendMessage");
        case "wait_agent":
          return t("tool.subagent.waitAgent");
        case "interrupt_agent":
          return t("tool.subagent.interrupt");
        case "timeline_tree":
          return t("tl.tool.verb.tree");
        case "timeline_task_create":
          return t("tl.tool.verb.taskCreate");
        case "timeline_task_update":
          return t("tl.tool.verb.taskUpdate");
        case "timeline_pull":
          return t("tl.tool.verb.pull");
        case "timeline_read":
          return t("tl.tool.verb.read");
        case "timeline_reply":
          return t("tl.tool.verb.reply");
        default:
          return t("tool.verb.other", { name: formatCompactToolName(toolName) });
      }
    }
    if (toolName === "code_refactor") return t("tool.codeRefactor");
    if (toolName === "code_advisor") return t("tool.codeAdvisor");
    if (toolName === "code_graph") return t("tool.codeGraph");
    if (toolName === "code_debug") return t("tool.codeDebug");
    if (toolName === "team_coordination") return t("tool.teamCoordination");
    return toolName === "read"
      ? t("tool.read")
      : toolName === "write"
        ? t("tool.write")
        : toolName === "edit"
          ? t("tool.edit")
          : toolName === "grep"
            ? t("tool.grep")
            : toolName === "find"
              ? t("tool.find")
              : toolName === "ls"
                ? t("tool.ls")
                : toolName === "web_search"
                  ? t("tool.webSearch")
                  : toolName === "web_fetch"
                    ? t("tool.webFetch")
                : toolName === "exit_plan_mode"
                  ? t("tool.plan")
                  : toolName === "get_goal" || toolName === "create_goal" || toolName === "update_goal"
                    ? t("tool.goal")
                    : toolName === TODO_WRITE_TOOL_NAME
                      ? t("tool.todoList")
                    : toolName === "subagent"
                      ? t("tool.subagent.spawn")
                      : toolName === "subagent_fork"
                        ? t("tool.subagent.fork")
                        : toolName === "list_subagent_models"
                          ? t("tool.subagent.listModels")
                          : toolName === "list_agents"
                            ? t("tool.subagent.listAgents")
                            : toolName === "send_message"
                              ? t("tool.subagent.sendMessage")
                              : toolName === "wait_agent"
                                ? t("tool.subagent.waitAgent")
                                : toolName === "interrupt_agent"
                                  ? t("tool.subagent.interrupt")
                                  : toolName === "timeline_tree"
                                    ? t("tl.tool.verb.tree")
                                    : toolName === "timeline_task_create"
                                      ? t("tl.tool.verb.taskCreate")
                                      : toolName === "timeline_task_update"
                                        ? t("tl.tool.verb.taskUpdate")
                                        : toolName === "timeline_pull"
                                        ? t("tl.tool.verb.pull")
                                        : toolName === "timeline_read"
                                          ? t("tl.tool.verb.read")
                                          : toolName === "timeline_reply"
                                            ? t("tl.tool.verb.reply")
                                            : toolName === "bash"
                                              ? t("tool.bash")
                                              : formatCompactToolName(toolName);
  })();

  const summaryText = useMemo(() => {
    if (toolName === "ask_user") return questionTitle || "…";
    if (isComputerToolName(toolName)) {
      const action = computerToolAction(toolName, argumentsObj, t);
      return details?.windowLabel ? `${action} · ${details.windowLabel}` : action;
    }
    if (toolName === "code_advisor") {
      return typeof argumentsObj?.question === "string" ? argumentsObj.question : "...";
    }
    if (toolName === "team_coordination") {
      const taskId = typeof argumentsObj?.task_id === "string" ? argumentsObj.task_id.trim() : "";
      return taskId || (isRunning ? "..." : "");
    }
    if (toolName === "code_refactor" && codeRefactorFileCount > 1) {
      return t("tool.codeRefactorFiles", { count: codeRefactorFileCount });
    }
    if (toolName === "bash") return bashTitle || cmdArg || (bashJobArg ? `job:${bashJobArg}` : "...");
    if (toolName === "grep") {
      const pat = typeof argumentsObj?.pattern === "string" ? argumentsObj.pattern : "";
      return pathArg ? `${pat} (${pathArg})` : pat || "...";
    }
    if (toolName === "find") {
      const pat = typeof argumentsObj?.pattern === "string" ? argumentsObj.pattern : "";
      return pathArg ? `${pat} @ ${pathArg}` : pat || "...";
    }
    if (toolName === "ls") {
      return pathArg || ".";
    }
    if (toolName === "record_verification") {
      return typeof argumentsObj?.summary === "string" ? argumentsObj.summary : "...";
    }
    if (toolName === "web_search") {
      const q = typeof argumentsObj?.query === "string" ? argumentsObj.query : "";
      const eng = details?.webSearch?.engine;
      return eng ? `${q} (${eng})` : q || "...";
    }
    if (toolName === "web_fetch") {
      const u = typeof argumentsObj?.url === "string" ? argumentsObj.url : "";
      return details?.webFetch?.title ? `${details.webFetch.title} · ${u}` : u || "...";
    }
    if (toolName === "exit_plan_mode") return planTitleArg || t("plan.reviewDefaultTitle");
    if (toolName === "create_goal") {
      return typeof argumentsObj?.objective === "string" ? argumentsObj.objective : "create";
    }
    if (toolName === "update_goal") {
      const act = typeof argumentsObj?.action === "string" ? argumentsObj.action : "update";
      return `${act}`;
    }
    if (toolName === "get_goal") return "inspect";
    if (toolName === TODO_WRITE_TOOL_NAME) {
      const list = details?.todoList?.todos;
      if (!list) return isRunning ? "…" : t("tool.noOutput");
      if (list.length === 0) return t("tool.todoListEmpty");
      const summary = summarizeTodoList(list);
      return t("tool.todoListSummary", {
        completed: summary.completed,
        total: summary.total,
      });
    }
    if (toolName === "subagent" || toolName === "subagent_fork") {
      const namePart =
        typeof details?.name === "string"
          ? details.name
          : typeof argumentsObj?.name === "string"
            ? argumentsObj.name
            : "";
      const descPart =
        typeof argumentsObj?.description === "string" ? argumentsObj.description : "";
      if (namePart && descPart) return `${namePart} — ${descPart}`;
      return descPart || namePart || "...";
    }
    if (toolName === "send_message" || toolName === "interrupt_agent") {
      const agent = typeof argumentsObj?.agent === "string" ? argumentsObj.agent : "";
      return agent || "...";
    }
    if (toolName === "wait_agent") {
      const ms = typeof argumentsObj?.timeout_ms === "number" ? argumentsObj.timeout_ms : 60000;
      return `${Math.round(ms / 1000)}s`;
    }
    if (toolName === "list_subagent_models") {
      const p = typeof argumentsObj?.provider === "string" ? argumentsObj.provider : "";
      const m = typeof argumentsObj?.model === "string" ? argumentsObj.model : "";
      return p && m ? `${p}/${m}` : p || "*";
    }
    if (toolName === "list_agents") {
      if (typeof details?.running === "number" && typeof details?.limit === "number") {
        return `${details.running}/${details.limit}`;
      }
      return "tree";
    }
    if (isTimelineTaskTool(toolName) && details?.timeline) {
      const rec = details.timeline;
      const before = `${formatProgress(rec.before)}%`;
      const after = `${formatProgress(rec.after)}%`;
      return `${rec.title} · ${before === after ? after : `${before} → ${after}`}`;
    }
    if (toolName === "timeline_tree") {
      return typeof argumentsObj?.title === "string"
        ? argumentsObj.title
        : typeof argumentsObj?.id === "string"
          ? argumentsObj.id
          : "tree";
    }
    if (toolName === "code_graph" || toolName === "code_debug") {
      const line = typeof argumentsObj?.line === "number" ? argumentsObj.line : undefined;
      const column = toolName === "code_graph" && typeof argumentsObj?.column === "number"
        ? argumentsObj.column
        : undefined;
      if (pathArg) {
        if (line === undefined) return pathArg;
        return column === undefined ? `${pathArg} (L${line})` : `${pathArg} (L${line}:${column})`;
      }
      if (line !== undefined) return column === undefined ? `L${line}` : `L${line}:${column}`;
    }
    if (pathArg) {
      if (toolName === "read" && details?.shownLines) {
        // Legacy encodings (GB18030, UTF-16, ...) are decoded by the backend; surface which one.
        const encoding =
          typeof details.encoding === "string" && details.encoding !== "utf-8"
            ? ` · ${details.encoding.toUpperCase()}`
            : "";
        return `${pathArg} (L${details.shownLines})${encoding}`;
      }
      return pathArg;
    }
    // 文件正文可能先于 path 到达。保留行数进度，不把代码或参数 JSON 当成文件名。
    if (fileOp) return "";
    if (Object.keys(argumentsObj).length === 0) return "...";
    const picked = pickCompactToolArg(argumentsObj);
    if (picked) return picked.length > 200 ? `${picked.slice(0, 200)}…` : picked;
    return previewToolArgsJson(argumentsObj, 200);
  }, [toolName, argumentsObj, details, questionTitle, fileOp, pathArg, codeRefactorFileCount, isRunning, t]);

  // 长目录优先省略，保留末尾的文件名和行号信息。
  const pathSplit = pathArg && summaryText.startsWith(pathArg)
    ? Math.max(pathArg.lastIndexOf("/"), pathArg.lastIndexOf("\\")) + 1
    : 0;

  // 折叠或渲染差异时不拼接原始日志。结构化的桌面结果仍需解析完整内容。
  const codeRefactorDiffs = isCodeRefactor
    ? codeRefactorFiles.filter((file) => Boolean(file.hunks?.length || file.diff))
    : [];
  const showDiff =
    ((toolName === "edit" || toolName === "write") && Boolean(details?.hunks?.length)) ||
    (isCodeRefactor && codeRefactorDiffs.length > 0);
  // 历史大结果默认只有末尾预览；展开时按需取回全文，复制/引用沿用同一份完整内容。
  const lazyResult = useLazyToolText(
    resultContent,
    details,
    resultEntryId,
    expanded && !isMergedFile && !showDiff
  );
  const lazyLoading = expanded && !isMergedFile && !showDiff && lazyResult.loading;
  const rawResultText = useMemo(() => {
    if (!expanded || isMergedFile || showDiff || lazyLoading) return "";
    return liveOutput || previewOutput(lazyResult.content, isComputer ? Infinity : MAX_RENDERED_OUTPUT_CHARS);
  }, [expanded, isMergedFile, showDiff, lazyLoading, liveOutput, lazyResult.content, isComputer]);
  // Keep the DOM node bounded; the store already caps live output at 2 MB and the full log is
  // reachable via details.fullOutputPath. Re-rendering multi-MB text every 250 ms is the issue.
  const outputTruncated = rawResultText.length > MAX_RENDERED_OUTPUT_CHARS;
  const resultText = outputTruncated
    ? rawResultText.slice(0, MAX_RENDERED_OUTPUT_CHARS)
    : rawResultText;

  const renderOutput = (raw: React.ReactNode) => isComputer && !isRunning && !lazyLoading ? (
    <React.Suspense fallback={<span role="status">{t("common.loading")}</span>}>
      <ComputerToolResult toolName={toolName} argumentsObj={argumentsObj} status={status} details={details} text={rawResultText} stopLabel={stopLabel}>
        {raw}
      </ComputerToolResult>
    </React.Suspense>
  ) : raw;

  const handleOpenInWorkbench = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!rawPath) return;
    const opened = await openFilePreview(rawPath);
    if (opened === "file") setActiveMainView("files");
    else if (opened === null) appToast.error(t("files.openError", { path: rawPath }));
  };

  return (
    <div data-tool-result={resultEntryId} className="@container/tool flex min-w-0 flex-col">
      {expanded && excerpt && !resultText.includes(excerpt) && (
        <pre data-match-excerpt className="my-1 whitespace-pre-wrap rounded-md bg-code p-2 text-xs text-tx-primary [overflow-wrap:anywhere]">…{excerpt}…</pre>
      )}
      <div
        className={`pragent-tool-row group/row relative flex min-w-0 items-center select-none transition-colors @max-[288px]/tool:flex-wrap @max-[288px]/tool:py-[5px] ${
          processColumn
            ? "min-h-[36px] -mx-[4px] rounded-md px-[4px]"
            : "min-h-[28px] -mx-[4px] rounded-lg px-[4px]"
        } ${expanded ? "text-tx-primary" : "text-tx-secondary hover:text-tx-primary"}`}
      >
        <button
          type="button"
          ref={commandButton}
          data-result-id={resultEntryId}
          aria-expanded={expanded}
          aria-label={titleLabel}
          aria-description={[summaryText, isMiss ? t("tool.status.missed") : stopLabel && t(stopLabel), details?.exitCode != null && `exit ${details.exitCode}`,
            effectiveDurationMs !== undefined && formatToolDuration(effectiveDurationMs)].filter(Boolean).join(" · ")}
          onClick={() => {
            markUserLayoutIntent();
            markCollapseBusy(durations.standard + 32);
            setExpanded((v) => !v);
          }}
          className={`absolute inset-0 rounded-lg cursor-pointer ${pathArg ? "@max-[288px]/tool:bottom-[29px]" : ""}`}
        />
        {/* 16px leading semantic status/tool icon (hidden on settled rows in processColumn mode) */}
        {(!processColumn || isRunning || effectiveAwaitingFollowup || isError || isSkipped) && (
          <ProcessActionIcon
            kind={
              effectiveAwaitingFollowup && !isRunning
                ? "thinking"
                : stopLabel
                  ? isSkipped ? "skipped" : "interrupt"
                  : isError
                    ? "error"
                    : toolIconKind
            }
            active={isRunning || effectiveAwaitingFollowup}
            className="pointer-events-none mr-[6px]"
          />
        )}

        {/* Title (13px, SwappingText + TextShimmer on active state) */}
        <span
          className={`pragent-tool-title pointer-events-none relative max-w-[45%] truncate text-[13px] leading-[24px] ${
            isRunning ? "text-tx-primary font-medium" : ""
          }`}
        >
          <TextShimmer active={isRunning} shimmerText={titleLabel}>
            <SwappingText text={titleLabel} />
          </TextShimmer>
        </span>

        {isMergedFile && (
          <span className="ml-1 inline-flex shrink-0 items-center rounded bg-elevated px-1 font-mono text-[12px] leading-4 text-tx-secondary">
            ×{mergedFileCalls!.length}
          </span>
        )}

        {/* 2x2px DSH dot separator */}
        {summaryText && (
          <span aria-hidden="true" className="mx-2 size-[2px] shrink-0 rounded-full bg-tx-muted @max-[288px]/tool:hidden" />
        )}

        {/* 窄列将摘要放到第二行，给文件路径和命令留出整行。 */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5 @max-[288px]/tool:order-last @max-[288px]/tool:flex-[0_0_100%]">
          {pathArg ? (
            <Tooltip content={pathArg}>
              <button
                type="button"
                onClick={handleOpenInWorkbench}
                aria-label={summaryText}
                className="relative z-10 flex min-w-0 text-left font-mono text-[12px] leading-[24px] underline decoration-dotted underline-offset-[3px] decoration-bd-strong hover:text-accent-ink hover:decoration-current cursor-pointer"
              >
                {pathSplit > 0 && <span className="truncate text-tx-secondary">{summaryText.slice(0, pathSplit)}</span>}
                <span className="max-w-full shrink-0 truncate">{summaryText.slice(pathSplit)}</span>
              </button>
            </Tooltip>
          ) : summaryText ? (
            <span
              className={`truncate leading-[24px] ${
                bashTitle ? "text-[13px]" : "font-mono text-[12px]"
              }`}
              title={summaryText}
            >
              {summaryText}
            </span>
          ) : null}

          {/* Live write/edit progress: streamed line count or +added/-removed lines */}
          {isRunning && (
            <LiveFileProgress
              toolName={toolName}
              argumentsObj={argumentsObj}
              className="ml-1 translate-y-[0.5px]"
            />
          )}

          {/* Diff +/- mono stat with 3D flip digits */}
          {(mergedAdded > 0 || mergedRemoved > 0) && (
            <FlipDiffDigits added={mergedAdded} removed={mergedRemoved} className="ml-1 translate-y-[0.5px]" />
          )}
        </div>

        {/* Exit code capsule, status badge & duration */}
        <div className="ml-2 flex max-w-full shrink-0 flex-wrap items-center justify-end gap-[6px] text-[12px] tabular-nums text-tx-secondary @max-[288px]/tool:ml-auto">
          {childId && childLiveInfo && (
            <span
              className="pragent-tool-status"
              data-tone={childLiveInfo.status}
            >
              {childLiveInfo.status === "running"
                ? t("subagent.status.running")
                : childLiveInfo.status === "completed"
                  ? t("subagent.status.completed")
                  : childLiveInfo.status === "error"
                    ? t("subagent.status.error")
                    : childLiveInfo.status === "aborted"
                      ? t("subagent.status.aborted")
                      : t("subagent.status.inactive")}
            </span>
          )}
          {childId && currentSessionId && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                openSubagentInspector(
                  childLiveInfo?.rootSessionId ?? currentSessionId,
                  childId
                );
              }}
              className="relative z-10 inline-flex min-h-[24px] items-center gap-1 rounded-full border border-bd-subtle bg-surface px-1.5 text-[11px] font-medium text-tx-secondary hover:border-accent/40 hover:text-accent-ink transition-colors cursor-pointer"
            >
              <ExternalLink className="w-2.5 h-2.5" />
              <span>{t("tool.subagent.inspect")}</span>
            </button>
          )}
          {pending ? (
            <span className="pragent-tool-status" data-tone="aborted">{t("approval.badge")}</span>
          ) : isRunning ? (
            <span className="pragent-tool-status" data-tone="running">
              {status === "streamingArgs"
                ? t("tool.status.preparing")
                : t("tool.status.running")}
              {` · `}
              <ElapsedText startedAt={startedAt ?? fallbackStartRef.current} />
            </span>
          ) : effectiveAwaitingFollowup ? (
            <AwaitingFollowupStatus />
          ) : null}

          {toolName === "bash" &&
          !isError &&
          !stopLabel &&
          details?.background === true &&
          details.status !== "failed" &&
          details.status !== "error" &&
          details.status !== "cancelled" &&
          details.status !== "aborted" ? (
            <span
              className="pragent-tool-status"
              data-tone={details.notifyOnComplete === false ? "aborted" : "completed"}
              data-bash-bg-callback={details.notifyOnComplete === false ? "silent" : "wake"}
            >
              {t(details.notifyOnComplete === false ? "tool.bash.bgSilent" : "tool.bash.bgWake")}
            </span>
          ) : stopLabel && !questionResult ? (
            <span className="pragent-tool-status" data-tone={isSkipped ? "skipped" : outcome === "timeout" ? "error" : "aborted"}>
              {t(stopLabel)}{details?.exitCode != null && ` · exit ${details.exitCode}`}
            </span>
          ) : details?.exitCode !== undefined && details.exitCode !== null ? (
            <span
              className="pragent-tool-status font-mono"
              data-tone={details.exitCode === 0 && !isError ? "completed" : "error"}
            >
              {details.exitCode === 0 && (isError ? t("tool.status.error") : <Check className="size-[13px]" />)}
              exit {details.exitCode}
            </span>
          ) : questionResult ? (
            <span className="pragent-tool-status">
              {t(questionResult.status === "cancelled" ? "question.cancelled" : "question.answered")}
            </span>
          ) : receipt ? (
            <span className="pragent-tool-status" data-tone={isError ? "error" : undefined}>{t(receipt)}</span>
          ) : isDone && isComputerInput(toolName) ? (
            <span className="pragent-tool-status">{t("computer.sent")}</span>
          ) : isMiss ? (
            <span className="pragent-tool-status" data-tone="aborted">
              {t("tool.status.missed")}
            </span>
          ) : !isRunning && !isError && status === "done" ? (
            <span className="pragent-tool-status" data-tone="completed">
              <Check className="size-[13px]" />
              {t("tool.status.done")}
            </span>
          ) : isError ? (
            <span className="pragent-tool-status" data-tone="error">
              {t("tool.status.error")}
            </span>
          ) : null}

          {effectiveDurationMs !== undefined && <span>{formatToolDuration(effectiveDurationMs)}</span>}
          <ChevronRight aria-hidden="true" className="pragent-process-chevron" />
        </div>
      </div>

      <AnimatePresence initial={false}>
        {expanded && <ToolDetails>
          <div className={`pragent-tool-detail mb-2 min-w-0 overflow-hidden ${
            processColumn ? "mt-0" : "mt-1 ml-[22px]"
          }`}>
            {isSkipped ? (
              <p className="whitespace-pre-wrap break-words px-4 py-3 text-sm text-tx-secondary">
                {toolSkipReason(call) === "queuedUserMessage" ? t("tool.skippedQueuedMessage") : resultText || t("tool.status.skipped")}
              </p>
            ) : questionResult ? (
              <div className="space-y-2 px-4 py-3 text-sm text-tx-primary">
                <p className="whitespace-pre-wrap break-words font-medium">{questionTitle}</p>
                {questionResult.status === "cancelled" ? (
                  <p className="text-tx-secondary">{t("question.cancelled")}</p>
                ) : (
                  <div className="space-y-1 whitespace-pre-wrap break-words text-tx-secondary">
                    {(questionResult.optionLabels ?? (questionResult.optionLabel ? [questionResult.optionLabel] : [])).map(
                      (label, index) => <p key={`${label}-${index}`}>{label}</p>
                    )}
                    {questionResult.text && <p>{questionResult.text}</p>}
                  </div>
                )}
              </div>
            ) : toolName === TODO_WRITE_TOOL_NAME && !isError ? (
              <div className="bg-canvas p-3" data-todo-tool-card="true">
                {details?.todoList?.todos?.length ? (
                  <TodoChecklist todos={details.todoList.todos} />
                ) : (
                  <div className="text-[12px] text-tx-muted">
                    {t(details?.todoList ? "tool.todoListEmpty" : "tool.noOutput")}
                  </div>
                )}
              </div>
            ) : isTimelineTaskTool(toolName) && details?.timeline && !isError ? (
              <div className="p-2 bg-canvas">
                <React.Suspense fallback={<span role="status">{t("taskEvidence.loading")}</span>}>
                  <TaskReceiptCard receipt={details.timeline} />
                </React.Suspense>
              </div>
            ) : toolName === "web_search" && webSearch && !isError ? (
              <div className="divide-y-[0.5px] divide-bd-subtle bg-canvas text-[12px]">
                <div className="flex items-center justify-between gap-2 px-4 py-2 text-[11px] text-tx-muted">
                  <span className="min-w-0 break-words">
                    {t("tool.webSearch.meta", {
                      engine: webSearch.engine,
                      count: webSearch.results.length,
                    })}
                    {webSearchEngines.length > 1
                      ? ` · ${t("tool.webSearch.sources", { sources: webSearchEngines.join(" + ") })}`
                      : ""}
                    {webSearch.fallbackFrom
                      ? ` · ${t("settings.webSearchFallbackTag", { from: webSearch.fallbackFrom })}`
                      : ""}
                    {webSearch.cached ? ` · ${t("tool.webSearch.cached")}` : ""}
                  </span>
                </div>
                {webSearch.lowRelevanceWarning && (
                  <div role="alert" className="bg-warning-bg px-4 py-2 text-[11.5px] text-warning">
                    {t("tool.webSearch.lowRelevanceWarning")}
                  </div>
                )}
                {webSearch.results.length === 0 ? (
                  <div className="px-4 py-3 text-tx-muted">{t("tool.noOutput")}</div>
                ) : (
                  <div className="divide-y-[0.5px] divide-bd-subtle max-h-[260px] overflow-y-auto">
                    {webSearch.results.map((item, idx) => {
                      const safeUrl = /^https?:\/\//i.test(item.url) ? item.url : null;
                      const source = webSearchSources(item.sourceEngine, webSearch.ranking?.[idx]?.sources).join(" + ");
                      return (
                        <div key={`${item.url}-${idx}`} className="px-4 py-2.5 space-y-0.5 hover:bg-hover/60">
                          <div className="flex min-w-0 items-start gap-1.5">
                            <div className="min-w-0 flex-1">
                              {safeUrl ? (
                                <button
                                  type="button"
                                  onClick={() => void openUrl(safeUrl).catch(() => appToast.error(t("composer.openLinkFailed")))}
                                  className="inline-flex max-w-full items-center gap-1.5 text-left text-[12.5px] font-medium text-accent hover:underline cursor-pointer"
                                >
                                  <span className="truncate">{item.title}</span>
                                  <ExternalLink className="h-3 w-3 shrink-0" />
                                </button>
                              ) : (
                                <div className="truncate text-[12.5px] font-medium text-tx-primary">
                                  {item.title}
                                </div>
                              )}
                            </div>
                            {source && (
                              <span className="mt-0.5 shrink-0 rounded-[4px] bg-surface px-1.5 py-0.5 text-[11px] text-tx-muted">
                                {t("tool.webSearch.sources", { sources: source })}
                              </span>
                            )}
                          </div>
                          <div className="truncate font-mono text-[11px] text-tx-muted">
                            {item.url}
                            {item.publishedAt ? ` · ${item.publishedAt}` : ""}
                          </div>
                          {item.snippet && (
                            <p className="text-[11.5px] leading-relaxed text-tx-secondary line-clamp-2">
                              {item.snippet}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : isMergedFile ? (
              <div className="divide-y-[0.5px] divide-bd-strong">
                {mergedFileCalls!.map((fc, idx) => (
                  <MergedFileCallRow key={fc.toolCallId} call={fc} idx={idx} />
                ))}
              </div>
            ) : isCodeRefactor && codeRefactorDiffs.length > 0 ? (
              <div className="divide-y-[0.5px] divide-bd-strong">
                {codeRefactorDiffs.map((file, idx) => {
                  const rawFilePath = file.recordedPath ?? file.path;
                  const displayPath = toRelativeDisplayPath(rawFilePath, cwd) || rawFilePath;
                  return (
                    <div key={`${rawFilePath}-${idx}`} className="text-[12px]">
                      <div className="flex items-center justify-between gap-2 bg-surface px-3 py-1.5 font-mono text-[12px] text-tx-secondary">
                        <span className="min-w-0 [overflow-wrap:anywhere]" title={displayPath}>
                          {displayPath}
                        </span>
                        <span className="pragent-diff-stat font-medium">
                          <span className="text-[var(--diff-add-ink)]">+{file.addedLines ?? 0}</span>
                          <span className="text-[var(--diff-del-ink)]">−{file.removedLines ?? 0}</span>
                        </span>
                      </div>
                      {file.hunks?.length ? (
                        <DiffView hunks={file.hunks} />
                      ) : file.diff ? (
                        <pre
                          tabIndex={0}
                          className="pragent-tool-io max-h-80 overflow-auto whitespace-pre-wrap px-4 py-2.5 font-mono leading-relaxed text-tx-primary [overflow-wrap:anywhere]"
                        >
                          {file.diff}
                        </pre>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : showDiff && details?.hunks ? (
              <DiffView hunks={details.hunks} />
            ) : renderOutput(
              <div className="pragent-tool-io divide-y divide-bd-subtle font-mono text-tx-primary">
                {!isComputer && (cmdArg || bashJobArg) && (
                  <div className="pragent-tool-band pragent-tool-command">
                    <span className="pragent-tool-io-label">IN</span>
                    <span tabIndex={0} className="pragent-tool-stream whitespace-pre-wrap font-medium">
                      {cmdArg ?? `job:${bashJobArg}`}
                    </span>
                    {cmdArg && (
                      <div className="pragent-tool-actions">
                        <Tooltip content={t("tool.copyCommand")}>
                          <button
                            type="button"
                            onClick={() => handleCopyField("cmd", cmdArg)}
                            aria-label={t("tool.copyCommand")}
                          >
                            <CopyCheckIcon copied={copiedField === "cmd"} size={12} />
                          </button>
                        </Tooltip>
                        <Tooltip content={t("tool.runInTerminal")}>
                          <button
                            type="button"
                            onClick={() => handleSendToTerminal(cmdArg)}
                            aria-label={t("tool.runInTerminal")}
                          >
                            <Terminal className="h-3 w-3" />
                          </button>
                        </Tooltip>
                      </div>
                    )}
                  </div>
                )}
                {toolName === "exit_plan_mode" && typeof argumentsObj?.plan === "string" && (
                  <div className="pragent-tool-band">
                    <span className="pragent-tool-io-label" data-tone="plan">PLAN</span>
                    <pre tabIndex={0} className="pragent-tool-stream whitespace-pre-wrap">
                      {argumentsObj.plan}
                    </pre>
                  </div>
                )}
                <div className="pragent-tool-band">
                  <span className="pragent-tool-io-label" data-tone={isError && !stopLabel ? "error" : undefined}>OUT</span>
                  {resultText && (
                    <div className="pragent-tool-actions">
                      <Tooltip content={t("tool.quoteOutput")}>
                        <button
                          type="button"
                          onClick={() => handleQuoteOutput(resultText)}
                          aria-label={t("tool.quoteOutput")}
                        >
                          <MessageSquarePlus className="h-3 w-3" />
                        </button>
                      </Tooltip>
                      <Tooltip content={t("tool.copyOutput")}>
                        <button
                          type="button"
                          onClick={() => handleCopyField("out", resultText)}
                          aria-label={t("tool.copyOutput")}
                        >
                          <CopyCheckIcon copied={copiedField === "out"} size={12} />
                        </button>
                      </Tooltip>
                    </div>
                  )}
                  <div tabIndex={0} className="pragent-tool-stream">
                    <pre className="whitespace-pre-wrap">
                      {lazyLoading
                        ? t("common.loading")
                        : resultText || (isRunning ? t("tool.running") : t("tool.noOutput"))}
                    </pre>
                    {outputTruncated && (
                      <div className="mt-2 pt-1.5 border-t border-bd-subtle text-[12px] leading-[18px] text-tx-secondary">
                        {t("tool.outputTruncated", { limit: MAX_RENDERED_OUTPUT_CHARS.toLocaleString() })}
                      </div>
                    )}
                    {details?.fullOutputPath && (
                      <div className="mt-2 pt-1.5 border-t border-bd-subtle text-[12px] leading-[18px] text-tx-secondary">
                        <button
                          type="button"
                          onClick={() => handleOpenFullLog(details.fullOutputPath!)}
                          className="flex max-w-full items-start gap-1 text-left text-accent-ink hover:underline cursor-pointer"
                          title={details.fullOutputPath}
                        >
                          <ExternalLink className="mt-[3px] size-[12px] shrink-0" />
                          <span className="min-w-0">{t("tool.openFullLog")}: {details.fullOutputPath}</span>
                        </button>
                      </div>
                    )}
                    {snapshot && (
                      <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-bd-subtle pt-1.5 text-[12px] leading-[18px] text-tx-secondary">
                        <span>
                          {snapshot.previewBytes < snapshot.originalBytes
                            ? t("tool.smartContext.shrunk", {
                                original: formatByteSize(snapshot.originalBytes),
                                preview: formatByteSize(snapshot.previewBytes),
                              })
                            : t("tool.smartContext.indexed", { size: formatByteSize(snapshot.indexedBytes) })}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleLookupSmartContext(snapshot.id)}
                          className="inline-flex items-center gap-1 text-accent-ink hover:underline cursor-pointer"
                        >
                          <Search className="size-3" aria-hidden="true" />
                          {t("tool.smartContext.lookup")}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </ToolDetails>}
      </AnimatePresence>
    </div>
  );
});
ToolCard.displayName = "ToolCard";
