import type { I18nKey } from "./i18n.ts";
import {
  bashCommandTitle,
  formatCompactToolName,
  parseMcpToolName,
  pickCompactToolArg,
} from "./agentHelpers.ts";
import { normalizeFileToolOp, toolFileDisplayPath } from "./fileRowMerge.ts";
import { isCodeRefactorWrite } from "./liveFileStats.ts";
import { TODO_WRITE_TOOL_NAME } from "./todoList.ts";
import type { ToolResultDetails } from "../types/ipc";
import { computerReceiptLabel, computerToolAction, isComputerInput, isComputerToolName } from "./computerTool.ts";

export type ToolSummaryTranslateFn = (
  key: I18nKey,
  vars?: Record<string, string | number>
) => string;

export interface ToolCallSummaryInput {
  toolName: string;
  argumentsObj?: Record<string, unknown>;
  status?: string;
  details?: ToolResultDetails;
}

const MAX_RUNNING_ARG_CHARS = 84;

function collapseSingleLine(raw: string, keepEnd = false): string {
  const maxChars = MAX_RUNNING_ARG_CHARS;
  const flat = raw.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  if (flat.length <= maxChars) return flat;
  const chars = Array.from(flat);
  if (chars.length <= maxChars) return flat;
  if (keepEnd) return `…${chars.slice(1 - maxChars).join("")}`;
  return `${chars.slice(0, maxChars - 1).join("").trimEnd()}…`;
}

const OTHER_TOOLS_SENTINEL = "__OTHER_TOOLS__";

function formatOtherToolsSummary(
  toolNames: readonly string[],
  t: ToolSummaryTranslateFn,
  locale: string
): string {
  const parsed = toolNames.map((raw) => ({ raw, mcp: parseMcpToolName(raw) }));
  const firstMcp = parsed[0]?.mcp;
  const sameMcpServer =
    firstMcp !== null &&
    firstMcp !== undefined &&
    parsed.every((p) => p.mcp?.server === firstMcp.server);

  const displayNames = parsed.map((p, idx) =>
    sameMcpServer && idx > 0 && p.mcp
      ? p.mcp.method
      : p.mcp
        ? `${p.mcp.server} · ${p.mcp.method}`
        : p.raw
  );

  if (displayNames.length === 1) {
    return t("tool.verb.other", { name: displayNames[0] });
  }
  if (displayNames.length === 2) {
    const sep = locale === "zh-CN" ? "、" : ", ";
    return t("tool.verb.other", { name: `${displayNames[0]}${sep}${displayNames[1]}` });
  }
  return t("tool.verb.otherMany", {
    first: displayNames[0],
    count: displayNames.length,
  });
}

/** Labels for specialized tools that would otherwise fall back to the raw tool name. */
export function subagentToolLabel(toolName: string, t: ToolSummaryTranslateFn): string | null {
  switch (toolName) {
    case "code_advisor":
      return t("tool.running.codeAdvisor");
    case "code_graph":
      return t("tool.running.codeGraph");
    case "code_debug":
      return t("tool.running.codeDebug");
    case "team_coordination":
      return t("tool.running.teamCoordination");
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
      // `wait_agent` waits for any new input (background jobs and user steering included),
      // so its label must not promise a subagent update.
      return t("tool.subagent.waitAgent");
    case "interrupt_agent":
      return t("tool.subagent.interrupt");
    default:
      return null;
  }
}

/** Summarizes completed tool calls into a compact single-line action label. */
export function summarizeCompletedCalls(
  calls: readonly ToolCallSummaryInput[],
  t: ToolSummaryTranslateFn,
  locale: string
): string {
  const actions: string[] = [];
  const otherToolNames: string[] = [];
  const pushUnique = (label: string) => {
    if (!actions.includes(label)) actions.push(label);
  };
  for (const c of calls) {
    if (isComputerToolName(c.toolName)) {
      const receipt = computerReceiptLabel(c.toolName, c.status, c.details);
      if (c.details?.status === "denied") pushUnique(t("computer.deniedSummary"));
      else if (receipt) pushUnique(t(receipt));
      else if (c.status === "error") pushUnique(t("tool.computer"));
      else pushUnique(t(isComputerInput(c.toolName) ? "computer.sentSummary" : "tool.verb.computer"));
      continue;
    }
    switch (c.toolName) {
      case TODO_WRITE_TOOL_NAME:
        pushUnique(t("tool.verb.todoList"));
        break;
      case "bash":
        pushUnique(t("tool.verb.bash"));
        break;
      case "read":
        pushUnique(t("tool.verb.read"));
        break;
      case "code_refactor":
        pushUnique(t(c.status !== "error" && isCodeRefactorWrite(c.details) ? "tool.verb.codeRefactor" : "tool.codeRefactor"));
        break;
      case "code_advisor":
        pushUnique(t("tool.verb.codeAdvisor"));
        break;
      case "code_graph":
        pushUnique(t("tool.verb.codeGraph"));
        break;
      case "code_debug":
        pushUnique(t("tool.verb.codeDebug"));
        break;
      case "team_coordination":
        pushUnique(t("tool.verb.teamCoordination"));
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
      case "record_verification":
        pushUnique(t("tool.verb.recordVerification"));
        break;
      case "exit_plan_mode":
        pushUnique(t("tool.verb.plan"));
        break;
      case "ask_user":
        pushUnique(t("question.title"));
        break;
      case "get_goal":
        pushUnique(t("tool.verb.getGoal"));
        break;
      case "create_goal":
        pushUnique(t("tool.verb.createGoal"));
        break;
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
      default: {
        const subagentLabel = subagentToolLabel(c.toolName, t);
        if (subagentLabel) {
          pushUnique(subagentLabel);
          break;
        }
        if (!otherToolNames.includes(c.toolName)) {
          otherToolNames.push(c.toolName);
        }
        pushUnique(OTHER_TOOLS_SENTINEL);
      }
    }
  }
  return actions
    .map((a) =>
      a === OTHER_TOOLS_SENTINEL ? formatOtherToolsSummary(otherToolNames, t, locale) : a
    )
    .join(locale === "zh-CN" ? "，" : ", ");
}

/** Describes the currently running tool call with a compact action verb and primary argument. */
export function describeRunningCall(
  c: ToolCallSummaryInput,
  t: ToolSummaryTranslateFn,
  cwd?: string | null
): string {
  if (c.toolName === TODO_WRITE_TOOL_NAME) return t("tool.running.todoList");
  if (c.toolName === "ask_user") return t("question.title");
  if (c.toolName === "code_refactor") return t("tool.running.codeRefactor");
  if (isComputerToolName(c.toolName)) {
    return computerToolAction(c.toolName, c.argumentsObj, t);
  }
  const fileOp = normalizeFileToolOp(c.toolName);
  const rawArg =
    fileOp
      ? // File tools must never preview body fields (`content`/`old_string`/`new_string`)
        // while streaming; show only the target path once that argument arrives.
        toolFileDisplayPath(c.argumentsObj ?? {}, cwd, c.details)
      : c.toolName === "bash"
      ? bashCommandTitle(c.argumentsObj) ||
        // Wait for `description`/`title` while args are still streaming so multi-line scripts don't flash before switching.
        (c.status === "streamingArgs"
          ? ""
          : typeof c.argumentsObj?.command === "string"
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
          : c.toolName === "get_goal"
           ? ""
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
                : c.toolName === "code_advisor"
                  ? typeof c.argumentsObj?.question === "string"
                    ? c.argumentsObj.question
                    : ""
                  : c.toolName === "code_graph" || c.toolName === "code_debug"
                    ? (() => {
                        const path = toolFileDisplayPath(c.argumentsObj ?? {}, cwd, c.details);
                        const line = typeof c.argumentsObj?.line === "number" ? `L${c.argumentsObj.line}` : "";
                        const column = c.toolName === "code_graph" && typeof c.argumentsObj?.column === "number"
                          ? `:${c.argumentsObj.column}`
                          : "";
                        if (path && line) return `${path} (${line}${column})`;
                        return path || `${line}${column}`;
                      })()
                    : c.toolName === "team_coordination"
                      ? typeof c.argumentsObj?.task_id === "string"
                        ? c.argumentsObj.task_id
                        : ""
                      : pickCompactToolArg(c.argumentsObj);
  // 与工具卡片一致，长目录优先省略，保留末尾文件名。
  const arg = collapseSingleLine(rawArg, Boolean(fileOp));
  const verb = (() => {
    switch (c.toolName) {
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
      case "record_verification":
        return t("tool.running.recordVerification");
      case "exit_plan_mode":
        return t("tool.running.plan");
      case "get_goal":
        return t("tool.verb.getGoal");
      case "create_goal":
        return t("tool.running.goal");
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
        return (
          subagentToolLabel(c.toolName, t) ??
          t("tool.running.other", { name: formatCompactToolName(c.toolName) })
        );
    }
  })();
  return arg ? `${verb} · ${arg}` : verb;
}
