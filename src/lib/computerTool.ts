import type { I18nKey } from "./i18n";
import type { DisplayEntry, ToolResultDetails, ToolResultContentPart } from "../types/ipc";
import type { PendingToolApproval, SessionRunState } from "../stores/sessionRunState";

export type ComputerToolTranslate = (
  key: I18nKey,
  vars?: Record<string, string | number>
) => string;

export function isWindowsDesktop(): boolean {
  return typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
}

export function isComputerCommand(text: string): boolean {
  return /^\/computer(?:\s|$)/u.test(text.trim());
}

export type ComputerUseIssue =
  | "computerUse.unavailable.notWindows"
  | "computerUse.unavailable.readOnly"
  | "computerUse.unavailable.planMode";

export function computerUseIssue(input: {
  windows: boolean;
  permissionMode: string;
  planMode: boolean;
}): ComputerUseIssue | null {
  if (!input.windows) return "computerUse.unavailable.notWindows";
  if (input.permissionMode === "readOnly") return "computerUse.unavailable.readOnly";
  if (input.planMode) return "computerUse.unavailable.planMode";
  return null;
}

export interface ComputerRunInfo {
  active: boolean;
  waitingApproval: boolean;
  target: string | null;
  toolName: string | null;
  args: Record<string, unknown> | undefined;
}

const INACTIVE_COMPUTER_RUN: ComputerRunInfo = {
  active: false,
  waitingApproval: false,
  target: null,
  toolName: null,
  args: undefined,
};

const latestUserCache = new WeakMap<readonly DisplayEntry[], string | null>();

function latestUserText(entries: readonly DisplayEntry[]): string | null {
  const cached = latestUserCache.get(entries);
  if (cached !== undefined) return cached;
  let text: string | null = null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.kind !== "message" || entry.message.role !== "user") continue;
    text = entry.message.content
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    break;
  }
  latestUserCache.set(entries, text);
  return text;
}

/** 运行中的 Computer Use 摘要：显式命令或已出现桌面工具都视为桌面任务。 */
export function computerRunInfo(
  current: { linearEntries: readonly DisplayEntry[] } | null,
  run: SessionRunState | undefined,
  running: boolean
): ComputerRunInfo {
  if (!current || !run || !run.isRunning || !running) return INACTIVE_COMPUTER_RUN;
  const computerTools = Object.values(run.liveTools).filter((tool) => isComputerToolName(tool.toolName));
  const explicit = computerTools.length > 0 || isComputerCommand(latestUserText(current.linearEntries) ?? "");
  if (!explicit) return INACTIVE_COMPUTER_RUN;
  const pending = run.pendingToolApproval;
  const approval = pending && isComputerToolName(pending.toolName) ? pending : null;
  const ordered = [...computerTools].sort(
    (a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0)
  );
  const activeTool = approval
    ? null
    : ordered.find((tool) => tool.status === "running" || tool.status === "streamingArgs") ?? null;
  const tokenOf = (args: Record<string, unknown> | undefined) => {
    const token = args?.window;
    return typeof token === "string" && token.trim() ? token.trim() : null;
  };
  const labelOf = (tool: { details?: { windowLabel?: string } }) =>
    typeof tool.details?.windowLabel === "string" && tool.details.windowLabel ? tool.details.windowLabel : null;
  const labelForToken = (token: string | null) => {
    if (!token) return null;
    const match = ordered.find((tool) => tokenOf(tool.arguments) === token && labelOf(tool));
    return match ? labelOf(match) : null;
  };
  let target: string | null = null;
  if (approval) {
    target = approval.windowLabel || labelForToken(tokenOf(approval.arguments));
  } else if (activeTool) {
    target = labelOf(activeTool) ?? labelForToken(tokenOf(activeTool.arguments));
  } else {
    target = ordered[0] ? labelOf(ordered[0]) : null;
  }
  return {
    active: true,
    waitingApproval: Boolean(approval),
    target,
    toolName: approval?.toolName ?? activeTool?.toolName ?? null,
    args: approval?.arguments ?? activeTool?.arguments,
  };
}

export function isComputerPointTool(name: string): boolean {
  return name === "computer_click" || name === "computer_scroll" || name === "computer_drag";
}

export function isComputerInput(name: string): boolean {
  return isComputerPointTool(name) || name === "computer_type" || name === "computer_key";
}

export function isComputerToolName(name: string): boolean {
  return isComputerInput(name) || name === "computer_windows" || name === "computer_observe" || name === "computer_inspect";
}

const keys = ["Enter", "Tab", "Escape", "Backspace", "Delete", "Up", "Down", "Left", "Right", "Ctrl+A", "Ctrl+Z"];
export function keyName(key: unknown) {
  return typeof key === "string" ? keys.find((k) => k.toLowerCase() === key.trim().toLowerCase()) : undefined;
}

function pixel(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

/** 审批卡和过程行共用，摘要不包含输入原文或窗口令牌。 */
export function computerToolAction(
  toolName: string,
  args: Record<string, unknown> | undefined,
  t: ComputerToolTranslate
): string {
  const { x, y, toX, toY, delta, key, text } = args ?? {};
  switch (toolName) {
    case "computer_windows": return t("approval.computer.windows");
    case "computer_observe": return t("approval.computer.observe");
    case "computer_inspect": return t("approval.computer.inspect");
    case "computer_type": return t("approval.computer.type", { count: typeof text === "string" ? [...text].length : "…" });
    case "computer_key": return t("approval.computer.key", { key: keyName(key) ?? "…" });
    case "computer_click":
    case "computer_scroll":
      if (!pixel(x) || !pixel(y)) return t("tool.computer");
      if (toolName === "computer_click") return t("approval.computer.click", { x, y });
      if (typeof delta !== "number" || !Number.isInteger(delta) || !delta || Math.abs(delta) > 20) return t("tool.computer");
      return t(delta > 0 ? "approval.computer.scrollUp" : "approval.computer.scrollDown", { x, y, count: Math.abs(delta) });
    case "computer_drag":
      if (!pixel(x) || !pixel(y) || !pixel(toX) || !pixel(toY)) return t("tool.computer");
      return t("approval.computer.drag", { x, y, toX, toY });
    default: return toolName;
  }
}

export interface ComputerScreenshot {
  entryId: string;
  part: Extract<ToolResultContentPart, { type: "image" }>;
  index: number;
  width: number;
  height: number;
}

export function computerPayload(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** 只查当前会话分支。不同会话可能共用同一窗口令牌，不能回退到同名或更早的截图。 */
export function findComputerScreenshot(
  entries: readonly DisplayEntry[],
  approval: PendingToolApproval
): ComputerScreenshot | undefined {
  const token = approval.arguments.window;
  if (!approval.observationId || typeof token !== "string") return;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.kind !== "message" || entry.message.role !== "toolResult") continue;
    const result = entry.message;
    if (result.toolName !== "computer_observe" || result.isError) continue;
    const meta = computerPayload(result.content.find((p) => p.type === "text")?.text ?? "");
    if (!meta || meta.window !== token.trim()) continue;
    const { width, height } = meta;
    const index = result.content.findIndex((p) => p.type === "image");
    const part = result.content[index];
    if (result.details?.observationId !== approval.observationId || meta.coordinateSpace !== "screenshot" ||
        !pixel(width) || !width || !pixel(height) || !height || part?.type !== "image" ||
        (part.mimeType !== "image/jpeg" && part.mimeType !== "image/png")) return;
    return { entryId: entry.id, part, index, width, height };
  }
}

export function computerApprovalIssue(approval: PendingToolApproval, shot?: ComputerScreenshot): I18nKey | null {
  const { toolName, arguments: args } = approval;
  if (toolName === "computer_windows") return null;
  if (!approval.windowLabel || typeof args.window !== "string" || !args.window.trim()) return "approval.computer.noWindow";
  if (isComputerPointTool(toolName)) {
    if (!shot) return "approval.computer.noImage";
    if (!pixel(args.x) || !pixel(args.y) || args.x >= shot.width || args.y >= shot.height) return "approval.computer.outside";
    if (toolName === "computer_drag") {
      if (!pixel(args.toX) || !pixel(args.toY) || args.toX >= shot.width || args.toY >= shot.height) return "approval.computer.outside";
      if (args.x === args.toX && args.y === args.toY) return "approval.computer.samePoint";
    }
    if (toolName === "computer_scroll" && (typeof args.delta !== "number" || !Number.isInteger(args.delta) || !args.delta || Math.abs(args.delta) > 20)) return "approval.computer.invalidScroll";
  }
  if (toolName === "computer_type" && (typeof args.text !== "string" || !args.text || [...args.text].length > 2000 || /\p{Cc}/u.test(args.text))) return "approval.computer.invalidText";
  if (toolName === "computer_key" && !keyName(args.key)) return "approval.computer.invalidKey";
  return null;
}

/** 仅成功的 observe/inspect 展示变化提示；变化不等于任务成功。 */
export function computerDesktopChangeHint(
  toolName: string,
  status: string,
  details?: ToolResultDetails
): I18nKey | null {
  if (status !== "done" || (toolName !== "computer_observe" && toolName !== "computer_inspect")) return null;
  if (details?.desktopChange === "changed") return "computer.desktopChange.changed";
  if (details?.desktopChange === "unchanged") return "computer.desktopChange.unchanged";
  return null;
}
