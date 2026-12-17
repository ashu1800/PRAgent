import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronRight,
  ChevronDown,
  Terminal,
  Check,
  ExternalLink,
  Copy,
  MessageSquarePlus,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { safeCopyText } from "@/lib/clipboard";
import { api } from "@/lib/tauri";
import { appToast } from "@/lib/toast";
import { appendComposerReference } from "@/lib/composerDraft";
import { useTerminalStore } from "@/stores/useTerminalStore";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import { resolveToolIconKind } from "@/lib/processIcon";
import { ProcessActionIcon } from "./ProcessActionIcon";
import type { ToolResultContentPart, ToolResultDetails } from "@/types/ipc";
import { DiffView } from "./DiffView";
import { TaskReceiptCard } from "@/components/timeline/TaskReceiptCard";
import { TodoChecklist } from "@/components/todo/TodoChecklist";
import { Tooltip } from "@/components/ui/Tooltip";
import { FlipDiffDigits, SwappingText, TextShimmer } from "@/components/chat/MotionPrimitives";
import { LiveFileProgress } from "./LiveFileProgress";
import { formatProgress } from "@/lib/timeline";
import { TODO_WRITE_TOOL_NAME, summarizeTodoList } from "@/lib/todoList";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useSubagentStore } from "@/stores/useSubagentStore";
import { BUILTIN_TIMELINE_PLUGIN_ID, pluginApi, TIMELINE_TOOL_TAB_ID } from "@/lib/plugins";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useI18n } from "@/lib/i18n";
import { bashCommandTitle, formatCompactToolName, formatToolDuration, pickCompactToolArg } from "@/lib/agentHelpers";
import { markUserLayoutIntent } from "@/lib/layoutIntent";
import { computerToolAction, isComputerToolName } from "@/lib/computerTool";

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
  resultContent?: ToolResultContentPart[];
  details?: ToolResultDetails;
  awaitingFollowup?: boolean;
  /** When inside a `process-column` layout card, apply 36px flat row & rotating chevron styling. */
  processColumn?: boolean;
  /** Merged consecutive/same-group file operations on the same normalized file path. */
  mergedFileCalls?: ToolCardProps[];
}

function formatToolElapsed(ms: number): string {
  const sec = Math.max(0, ms / 1000);
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m${String(s).padStart(2, "0")}s`;
}

/** Leaf component owning the 250 ms tick, so the running timer never re-renders the whole card. */
const ElapsedText: React.FC<{ startedAt: number }> = memo(({ startedAt }) => {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, []);

  return <>{formatToolElapsed(Math.max(0, nowMs - startedAt))}</>;
});
ElapsedText.displayName = "ElapsedText";

export const ToolCard: React.FC<ToolCardProps> = memo(({
  toolName,
  argumentsObj,
  status,
  startedAt,
  durationMs,
  liveOutput,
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
  const fallbackStartRef = useRef<number>(startedAt ?? Date.now());
  if (startedAt !== undefined && fallbackStartRef.current !== startedAt) {
    fallbackStartRef.current = startedAt;
  }

  const isMergedFile = Boolean(mergedFileCalls && mergedFileCalls.length > 1);
  const effectiveRunning = isMergedFile
    ? mergedFileCalls!.some((c) => c.status === "running" || c.status === "streamingArgs")
    : status === "running" || status === "streamingArgs";
  const effectiveError = isMergedFile
    ? mergedFileCalls!.some((c) => c.status === "error") && !effectiveRunning
    : status === "error";
  const effectiveAwaitingFollowup = isMergedFile
    ? mergedFileCalls!.some((c) => Boolean(c.awaitingFollowup))
    : awaitingFollowup;
  const mergedAdded = isMergedFile
    ? mergedFileCalls!.reduce((acc, c) => acc + (c.details?.addedLines ?? 0), 0)
    : (details?.addedLines ?? 0);
  const mergedRemoved = isMergedFile
    ? mergedFileCalls!.reduce((acc, c) => acc + (c.details?.removedLines ?? 0), 0)
    : (details?.removedLines ?? 0);
  const effectiveDurationMs = isMergedFile
    ? mergedFileCalls!.reduce((acc, c) => acc + (c.durationMs ?? 0), 0) || durationMs
    : durationMs;
  const isRunning = effectiveRunning;
  const isError = effectiveError;

  const openFilePreview = useWorkspaceStore((s) => s.openFilePreview);
  const setActiveMainView = useAppStore((s) => s.setActiveMainView);
  const currentSessionId = useSessionStore((s) => s.current?.sessionId);
  const subagentTree = useSubagentStore((s) =>
    currentSessionId ? s.subagentTrees[currentSessionId] : undefined
  );
  const openSubagentInspector = useSubagentStore((s) => s.openSubagentInspector);
  const openTimelineTask = (treeId: string) => {
    setActiveMainView(TIMELINE_TOOL_TAB_ID);
    const sid = useSessionStore.getState().current?.sessionId;
    if (!sid) return;
    void pluginApi
      .uiCall(BUILTIN_TIMELINE_PLUGIN_ID, sid, "focusTree", { sessionId: sid, treeId })
      .catch(() => {});
  };
  const [copiedField, setCopiedField] = useState<"cmd" | "out" | null>(null);
  const { t } = useI18n();

  const handleCopyField = (kind: "cmd" | "out", value: string) => {
    void safeCopyText(value).then((ok) => {
      if (!ok) return;
      setCopiedField(kind);
      window.setTimeout(() => {
        setCopiedField((prev) => (prev === kind ? null : prev));
      }, 1500);
    });
  };

  const handleQuoteOutput = (value: string) => {
    appendComposerReference(`\`\`\`text\n${value}\n\`\`\``);
  };

  const handleSendToTerminal = (command: string) => {
    setActiveMainView("terminal");
    const termState = useTerminalStore.getState();
    const activeTerm = termState.tabs.find(
      (tab) => tab.id === termState.activeTabId && !tab.exited
    );
    if (activeTerm) {
      void api.terminalWrite(activeTerm.id, command).catch(() => {});
    } else {
      void safeCopyText(command);
      appToast.info(t("code.copied"));
    }
  };

  const handleOpenFullLog = (fullPath: string) => {
    const curCwd = useWorkspaceStore.getState().cwd;
    const normFull = normalizeWorkspacePathKey(fullPath);
    const normCwd = curCwd ? normalizeWorkspacePathKey(curCwd) : "";
    if (curCwd && normCwd && normFull.startsWith(`${normCwd}/`)) {
      const rel = fullPath.replace(/\\/g, "/").slice(curCwd.replace(/\\/g, "/").replace(/\/+$/, "").length).replace(/^\/+/, "");
      void openFilePreview(rel).then((result) => {
        if (result === "file") setActiveMainView("files");
      });
      return;
    }
    const parent = fullPath.replace(/[\\/][^\\/]*$/, "") || fullPath;
    void api.workspaceOpenDir(parent).catch(() => {});
  };

  const pathArg = typeof argumentsObj?.path === "string" ? argumentsObj.path : undefined;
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
  const childId = typeof details?.childId === "string" ? details.childId : undefined;
  const childLiveInfo = childId
    ? subagentTree?.subagents.find((s) => s.childId === childId)
    : undefined;

  const toolIconKind = resolveToolIconKind(toolName);

  const isDone = status === "done";
  const titleLabel = (() => {
    if (toolName === "ask_user") return t("question.title");
    if (isComputerToolName(toolName)) {
      return isRunning
        ? t("tool.running.computer")
        : isDone
          ? t("tool.verb.computer")
          : t("tool.computer");
    }
    if (isRunning) {
      switch (toolName) {
        case "read":
          return t("tool.running.read");
        case "write":
          return t("tool.running.write");
        case "edit":
          return t("tool.running.edit");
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
      const window = typeof argumentsObj?.window === "string" ? argumentsObj.window : "";
      return window ? `${action} · ${window}` : action;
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
    if (Object.keys(argumentsObj).length === 0) return "...";
    const picked = pickCompactToolArg(argumentsObj);
    if (picked) return picked.length > 200 ? `${picked.slice(0, 200)}…` : picked;
    // `write` carries whole file bodies in `content`; avoid multi-MB serialization for a compact badge.
    return previewToolArgsJson(argumentsObj, 200);
  }, [toolName, argumentsObj, details, questionTitle, t]);

  const MAX_RENDERED_OUTPUT_CHARS = 50_000;
  const rawResultText =
    liveOutput ||
    (resultContent || [])
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n");
  // Keep the DOM node bounded; the store already caps live output at 2 MB and the full log is
  // reachable via details.fullOutputPath. Re-rendering multi-MB text every 250 ms is the issue.
  const outputTruncated = rawResultText.length > MAX_RENDERED_OUTPUT_CHARS;
  const resultText = outputTruncated
    ? rawResultText.slice(0, MAX_RENDERED_OUTPUT_CHARS)
    : rawResultText;

  const handleOpenInWorkbench = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!pathArg) return;
    const opened = await openFilePreview(pathArg);
    if (opened === "file") {
      setActiveMainView("files");
    }
  };

  return (
    <div className="flex min-w-0 flex-col">
      {/* DSH ToolRow: 24px single-line borderless disclosure row */}
      <div
        className={`group/row relative flex items-center select-none transition-colors ${
          processColumn
            ? "min-h-[36px] py-1.5 px-0 mx-0 rounded-none"
            : "min-h-[24px] py-0.5 px-1 -mx-1 rounded-lg hover:bg-hover"
        } ${
          expanded ? "text-tx-primary" : "text-tx-tertiary hover:text-tx-secondary"
        }`}
      >
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={titleLabel}
          onClick={() => {
            markUserLayoutIntent();
            setExpanded((v) => !v);
          }}
          className="absolute inset-0 rounded-lg cursor-pointer"
        />
        {/* 16px leading semantic status/tool icon (hidden on settled rows in processColumn mode) */}
        {(!processColumn || isRunning || effectiveAwaitingFollowup || isError) && (
          <ProcessActionIcon
            kind={
              effectiveAwaitingFollowup && !isRunning
                ? "thinking"
                : isError
                  ? "error"
                  : toolIconKind
            }
            active={isRunning || effectiveAwaitingFollowup}
            className="pointer-events-none mr-1.5"
          />
        )}

        {/* Title (13px, SwappingText + TextShimmer on active state) */}
        <span
          className={`pointer-events-none relative text-[13px] leading-[24px] shrink-0 ${
            isRunning ? "text-tx-primary font-medium" : ""
          }`}
        >
          <TextShimmer active={isRunning} shimmerText={titleLabel}>
            <SwappingText text={titleLabel} />
          </TextShimmer>
        </span>

        {isMergedFile && (
          <span className="ml-1 inline-flex items-center rounded px-1 py-0 text-[10px] leading-4 font-mono text-tx-muted bg-elevated shrink-0">
            ×{mergedFileCalls!.length}
          </span>
        )}

        {/* 2x2px DSH dot separator */}
        <span className="w-[2px] h-[2px] rounded-[1px] bg-tx-muted mx-2 shrink-0" />

        {/* Summary / dotted-underline file link */}
        <div className="flex-1 min-w-0 flex items-center gap-1.5">
          {pathArg ? (
            <Tooltip content={pathArg}>
              <button
                type="button"
                onClick={handleOpenInWorkbench}
                className="relative z-10 truncate text-left text-[13px] leading-[24px] underline decoration-dotted underline-offset-[3px] decoration-current hover:text-tx-primary cursor-pointer max-w-full"
              >
                {summaryText}
              </button>
            </Tooltip>
          ) : (
            <span
              className={`truncate leading-[24px] ${
                bashTitle ? "text-[13px]" : "font-mono text-[12px]"
              } ${isError ? "text-danger" : ""}`}
              title={summaryText}
            >
              {summaryText}
            </span>
          )}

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
        <div className="flex items-center gap-1.5 ml-2 shrink-0">
          {childId && childLiveInfo && (
            <span
              className={`inline-flex items-center rounded-full px-1.5 py-0 text-[10px] leading-4 font-medium ${
                childLiveInfo.status === "running"
                  ? "bg-accent-subtle text-accent"
                  : childLiveInfo.status === "completed"
                    ? "bg-success-bg text-success"
                    : childLiveInfo.status === "error"
                      ? "bg-danger-bg text-danger"
                      : "bg-elevated text-tx-muted"
              }`}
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
              className="relative z-10 inline-flex items-center gap-1 rounded-full border border-bd-subtle bg-surface px-1.5 py-0 text-[10px] leading-4 font-medium text-tx-secondary hover:border-accent/40 hover:text-accent transition-colors cursor-pointer"
            >
              <ExternalLink className="w-2.5 h-2.5" />
              <span>{t("tool.subagent.inspect")}</span>
            </button>
          )}
          {isRunning ? (
            <span className="inline-flex items-center rounded-full bg-accent-subtle px-1.5 py-0 text-[10px] leading-4 font-medium text-accent tabular-nums">
              {status === "streamingArgs"
                ? t("tool.status.preparing")
                : t("tool.status.running")}
              {` · `}
              <ElapsedText startedAt={startedAt ?? fallbackStartRef.current} />
            </span>
          ) : effectiveAwaitingFollowup ? (
            <span className="inline-flex items-center rounded-full bg-accent-subtle px-1.5 py-0 text-[10px] leading-4 font-medium text-accent">
              {t("session.status.waitingModel")}
            </span>
          ) : null}

          {details?.exitCode !== undefined && details.exitCode !== null ? (
            <span
              className={`inline-flex items-center gap-0.5 font-mono text-[10.5px] leading-4 ${
                details.exitCode === 0
                  ? "text-tx-muted"
                  : "rounded-full bg-danger-bg px-1.5 py-0 text-[10px] text-danger"
              }`}
            >
              {details.exitCode === 0 && <Check className="w-2.5 h-2.5 text-success/80" />}
              exit {details.exitCode}
            </span>
          ) : questionResult ? (
            <span className="rounded-full bg-surface px-1.5 text-[10px] leading-4 text-tx-secondary">
              {t(questionResult.status === "cancelled" ? "question.cancelled" : "question.answered")}
            </span>
          ) : !isRunning && !isError && status === "done" ? (
            <span className="inline-flex items-center gap-0.5 text-[11px] leading-4 text-tx-muted/85">
              <Check className="w-3 h-3 text-success/80" />
              {t("tool.status.done")}
            </span>
          ) : isError ? (
            <span className="inline-flex items-center rounded-full bg-danger-bg px-1.5 py-0 text-[10px] leading-4 text-danger">
              {t("tool.status.error")}
            </span>
          ) : null}

          {effectiveDurationMs !== undefined && (
            <span className="text-[11px] text-tx-muted tabular-nums">
              {formatToolDuration(effectiveDurationMs)}
            </span>
          )}

          <span className="text-tx-muted opacity-50 group-hover/row:opacity-100 transition-opacity">
            {processColumn ? (
              <ChevronRight
                className={`w-3.5 h-3.5 transition-transform duration-150 ${
                  expanded ? "rotate-90" : ""
                }`}
              />
            ) : expanded ? (
              <ChevronDown className="w-3.5 h-3.5" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5" />
            )}
          </span>
        </div>
      </div>

      {/* DSH Expanded Card (16px radius, 0.5px border, --dsw-bg-code) */}
      {expanded && (
        <div className="my-1 ml-1 overflow-hidden rounded-2xl border-[0.5px] border-bd-strong bg-code">
          {questionResult ? (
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
              <TaskReceiptCard receipt={details.timeline} onOpenTask={openTimelineTask} />
            </div>
          ) : toolName === "web_search" && details?.webSearch && !isError ? (
            <div className="divide-y-[0.5px] divide-bd-subtle bg-canvas text-[12px]">
              <div className="flex items-center justify-between gap-2 px-4 py-2 text-[11px] text-tx-muted">
                <span>
                  {t("tool.webSearch.meta", {
                    engine: details.webSearch.engine,
                    count: details.webSearch.results.length,
                  })}
                  {details.webSearch.fallbackFrom
                    ? ` · ${t("settings.webSearchFallbackTag", { from: details.webSearch.fallbackFrom })}`
                    : ""}
                </span>
              </div>
              {details.webSearch.results.length === 0 ? (
                <div className="px-4 py-3 text-tx-muted">{t("tool.noOutput")}</div>
              ) : (
                <div className="divide-y-[0.5px] divide-bd-subtle max-h-[260px] overflow-y-auto">
                  {details.webSearch.results.map((item, idx) => {
                    const safeUrl = /^https?:\/\//i.test(item.url) ? item.url : null;
                    return (
                      <div key={`${item.url}-${idx}`} className="px-4 py-2.5 space-y-0.5 hover:bg-hover/60">
                        {safeUrl ? (
                          <button
                            type="button"
                            onClick={() => void openUrl(safeUrl).catch(() => {})}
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
                        <div className="truncate font-mono text-[10.5px] text-tx-muted">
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
              {mergedFileCalls!.map((fc, idx) => {
                const fcOutput =
                  fc.liveOutput ||
                  fc.resultContent
                    ?.filter((p) => p.type === "text")
                    .map((p) => p.text)
                    .join("\n");
                return (
                  <div key={fc.toolCallId} className="text-[12px]">
                    <div className="flex items-center justify-between gap-2 px-3 py-1.5 bg-surface/60 text-[11px] text-tx-secondary font-mono">
                      <span>
                        #{idx + 1} · {fc.toolName}
                        {fc.details?.shownLines ? ` (${fc.details.shownLines})` : ""}
                      </span>
                      <div className="flex items-center gap-2">
                        <FlipDiffDigits
                          added={fc.details?.addedLines}
                          removed={fc.details?.removedLines}
                        />
                        {fc.durationMs !== undefined && (
                          <span className="text-tx-muted">{formatToolDuration(fc.durationMs)}</span>
                        )}
                      </div>
                    </div>
                    {(fc.toolName === "edit" || fc.toolName === "write") &&
                    fc.details?.hunks &&
                    fc.details.hunks.length > 0 ? (
                      <DiffView hunks={fc.details.hunks} />
                    ) : fcOutput ? (
                      <pre className="px-4 py-2.5 max-h-[180px] overflow-y-auto font-mono text-[11.5px] text-tx-secondary whitespace-pre-wrap break-words">
                        {fcOutput.length > MAX_RENDERED_OUTPUT_CHARS
                          ? `${fcOutput.slice(0, MAX_RENDERED_OUTPUT_CHARS)}\n…`
                          : fcOutput}
                      </pre>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : (toolName === "edit" || toolName === "write") &&
          details?.hunks &&
          details.hunks.length > 0 ? (
            <DiffView hunks={details.hunks} />
          ) : (
            <div className="divide-y-[0.5px] divide-bd-subtle/80 text-[12px] font-mono">
              {(cmdArg || bashJobArg) && (
                <div className="group/in relative grid grid-cols-[max-content_1fr_auto] items-start gap-x-3 px-4 py-2.5 max-h-[120px] overflow-y-auto">
                  <span className="mt-0.5 rounded-[5px] bg-elevated px-1.5 py-0 font-mono text-[10px] leading-4 font-semibold tracking-wide text-tx-tertiary border-[0.5px] border-bd-subtle select-none">
                    IN
                  </span>
                  <span className="text-tx-primary whitespace-pre-wrap break-all">
                    {cmdArg ?? `job:${bashJobArg}`}
                  </span>
                  {cmdArg && (
                    <div className="flex items-center gap-1 opacity-70 group-hover/in:opacity-100 transition-opacity shrink-0">
                      <Tooltip content={t("tool.copyCommand")}>
                        <button
                          type="button"
                          onClick={() => handleCopyField("cmd", cmdArg)}
                          aria-label={t("tool.copyCommand")}
                          className="grid h-5 w-5 place-items-center rounded text-tx-muted hover:bg-hover hover:text-tx-primary cursor-pointer"
                        >
                          {copiedField === "cmd" ? (
                            <Check className="h-3 w-3 text-success" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                        </button>
                      </Tooltip>
                      <Tooltip content={t("tool.runInTerminal")}>
                        <button
                          type="button"
                          onClick={() => handleSendToTerminal(cmdArg)}
                          aria-label={t("tool.runInTerminal")}
                          className="grid h-5 w-5 place-items-center rounded text-tx-muted hover:bg-hover hover:text-accent cursor-pointer"
                        >
                          <Terminal className="h-3 w-3" />
                        </button>
                      </Tooltip>
                    </div>
                  )}
                </div>
              )}
              {toolName === "exit_plan_mode" && typeof argumentsObj?.plan === "string" && (
                <div className="grid grid-cols-[max-content_1fr] gap-x-3 px-4 py-2.5 max-h-[260px] overflow-y-auto">
                  <span className="mt-0.5 self-start rounded-[5px] bg-warning-bg px-1.5 py-0 font-mono text-[10px] leading-4 font-semibold tracking-wide text-warning border-[0.5px] border-warning/25 select-none">
                    PLAN
                  </span>
                  <pre className="text-tx-primary whitespace-pre-wrap break-words leading-relaxed">
                    {argumentsObj.plan}
                  </pre>
                </div>
              )}
              <div className="group/out relative grid grid-cols-[max-content_1fr] gap-x-3 px-4 py-2.5 max-h-[220px] overflow-y-auto">
                <span
                  className={`mt-0.5 self-start rounded-[5px] px-1.5 py-0 font-mono text-[10px] leading-4 font-semibold tracking-wide border-[0.5px] select-none ${
                    isError
                      ? "bg-danger-bg text-danger border-danger/25"
                      : "bg-elevated text-tx-tertiary border-bd-subtle"
                  }`}
                >
                  OUT
                </span>
                <div className="min-w-0">
                  {resultText && (
                    <div className="float-right ml-2 mb-1 opacity-70 group-hover/out:opacity-100 transition-opacity">
                      <Tooltip content={t("tool.quoteOutput")}>
                        <button
                          type="button"
                          onClick={() => handleQuoteOutput(resultText)}
                          aria-label={t("tool.quoteOutput")}
                          className="grid h-5 w-5 place-items-center rounded bg-elevated/80 text-tx-muted hover:bg-hover hover:text-accent cursor-pointer"
                        >
                          <MessageSquarePlus className="h-3 w-3" />
                        </button>
                      </Tooltip>
                      <Tooltip content={t("tool.copyOutput")}>
                        <button
                          type="button"
                          onClick={() => handleCopyField("out", resultText)}
                          aria-label={t("tool.copyOutput")}
                          className="grid h-5 w-5 place-items-center rounded bg-elevated/80 text-tx-muted hover:bg-hover hover:text-tx-primary cursor-pointer"
                        >
                          {copiedField === "out" ? (
                            <Check className="h-3 w-3 text-success" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                        </button>
                      </Tooltip>
                    </div>
                  )}
                  <pre className="text-tx-primary whitespace-pre-wrap break-words leading-relaxed">
                    {resultText || (isRunning ? t("tool.running") : t("tool.noOutput"))}
                  </pre>
                  {outputTruncated && (
                    <div className="mt-2 pt-1.5 border-t-[0.5px] border-bd-subtle text-[11px] text-tx-muted">
                      {t("tool.outputTruncated")}
                    </div>
                  )}
                  {details?.fullOutputPath && (
                    <div className="mt-2 pt-1.5 border-t-[0.5px] border-bd-subtle text-[11px] text-tx-muted">
                      <button
                        type="button"
                        onClick={() => handleOpenFullLog(details.fullOutputPath!)}
                        className="inline-flex items-center gap-1 text-accent hover:underline cursor-pointer"
                        title={details.fullOutputPath}
                      >
                        <ExternalLink className="h-3 w-3 shrink-0" />
                        <span>{t("tool.openFullLog")}: {details.fullOutputPath}</span>
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
ToolCard.displayName = "ToolCard";
