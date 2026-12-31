import { isComputerToolName } from "./computerTool.ts";

export type ProcessIconKind =
  | "thinking"
  | "edit"
  | "write"
  | "read"
  | "bash"
  | "grep"
  | "find"
  | "ls"
  | "web"
  | "question"
  | "verify"
  | "plan"
  | "goal"
  | "subagent"
  | "fork"
  | "cpu"
  | "users"
  | "send"
  | "clock"
  | "interrupt"
  | "skipped"
  | "timeline"
  | "todo"
  | "computer"
  | "error";

const SUMMARY_ICON_PRIORITY: readonly ProcessIconKind[] = [
  "edit",
  "write",
  "question",
  "verify",
  "plan",
  "goal",
  "bash",
  "web",
  "subagent",
  "fork",
  "todo",
  "computer",
  "timeline",
  "read",
  "grep",
  "find",
  "ls",
  "send",
  "clock",
  "interrupt",
  "cpu",
  "users",
];

/** Maps a tool name to its semantic leading icon kind. */
export function resolveToolIconKind(toolName: string): ProcessIconKind {
  switch (toolName) {
    case "ask_user":
      return "question";
    case "read":
    case "timeline_read":
      return "read";
    case "write":
      return "write";
    case "edit":
      return "edit";
    case "grep":
      return "grep";
    case "find":
      return "find";
    case "ls":
      return "ls";
    case "exit_plan_mode":
      return "plan";
    case "get_goal":
    case "create_goal":
    case "update_goal":
      return "goal";
    case "subagent":
      return "subagent";
    case "subagent_fork":
      return "fork";
    case "list_subagent_models":
      return "cpu";
    case "list_agents":
      return "users";
    case "send_message":
      return "send";
    case "wait_agent":
      return "clock";
    case "interrupt_agent":
      return "interrupt";
    case "web_search":
    case "web_fetch":
      return "web";
    case "record_verification":
      return "verify";
    case "todo_write":
      return "todo";
    default:
      if (isComputerToolName(toolName)) return "computer";
      if (toolName.startsWith("timeline_")) return "timeline";
      return "bash";
  }
}

/**
 * Picks the leading icon for a process summary or tool group row.
 * Active steps always reflect the live operation (`runningToolName` or `liveThinking`);
 * settled multi-step rows prioritize file edits/writes over commands and reads.
 */
export function resolveSummaryIconKind(opts: {
  runningToolName?: string;
  liveThinking?: boolean;
  awaitingFollowup?: boolean;
  errorCount?: number;
  skipped?: number;
  toolNames?: readonly string[];
  hasThinking?: boolean;
}): ProcessIconKind {
  if (opts.runningToolName) {
    return resolveToolIconKind(opts.runningToolName);
  }
  if (opts.liveThinking || opts.awaitingFollowup) {
    return "thinking";
  }
  if ((opts.errorCount ?? 0) > 0) {
    return "error";
  }
  if (opts.toolNames && opts.toolNames.length > 0) {
    const kinds = new Set(opts.toolNames.map(resolveToolIconKind));
    for (const preferred of SUMMARY_ICON_PRIORITY) {
      if (kinds.has(preferred)) return preferred;
    }
    return resolveToolIconKind(opts.toolNames[0]);
  }
  if (opts.skipped) return "skipped";
  if (opts.hasThinking) {
    return "thinking";
  }
  return "thinking";
}
