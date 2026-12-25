import type { I18nKey } from "./i18n";
import type {
  ComputerUseFallbackReason,
  ComputerUseSettings,
  ComputerUseStatus,
  ComputerUseStatusEvent,
  ComputerUseStatusMode,
  ComputerUseStatusPhase,
  DesktopProfile,
  DisplayEntry,
  ToolResultDetails,
  ToolResultContentPart,
} from "../types/ipc";
import type { PendingToolApproval, SessionRunState } from "../stores/sessionRunState";

export type ComputerToolTranslate = (
  key: I18nKey,
  vars?: Record<string, string | number>
) => string;

export function isWindowsDesktop(): boolean {
  return typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
}

export function isMacDesktop(): boolean {
  return typeof navigator !== "undefined" && /Mac|Darwin/i.test(navigator.userAgent);
}

export function isDesktopComputerUseSupported(): boolean {
  return isWindowsDesktop() || isMacDesktop();
}

export function isComputerCommand(text: string): boolean {
  return /^\/computer(?:\s|$)/u.test(text.trim());
}

export type ComputerUseIssue =
  | "computerUse.unavailable.notWindows"
  | "computerUse.unavailable.planMode";

export function computerUseIssue(input: {
  windows: boolean;
  planMode: boolean;
}): ComputerUseIssue | null {
  if (!input.windows) return "computerUse.unavailable.notWindows";
  if (input.planMode) return "computerUse.unavailable.planMode";
  return null;
}

export interface ComputerRunInfo {
  active: boolean;
  waitingApproval: boolean;
  target: string | null;
  toolName: string | null;
  args: Record<string, unknown> | undefined;
  /** 宿主推送的任务级状态；没有该事件时为 null，前端不推测模式或模型。 */
  status: ComputerUseStatusEvent | null;
}

const INACTIVE_COMPUTER_RUN: ComputerRunInfo = {
  active: false,
  waitingApproval: false,
  target: null,
  toolName: null,
  args: undefined,
  status: null,
};

export interface ObservingComputerTask {
  sessionId: string;
  status: ComputerUseStatusEvent;
}

// 同一状态事件复用对象引用，配 Composer 的 useShallow，避免其他会话的普通流式更新重绘输入框。
const observingTaskCache = new WeakMap<ComputerUseStatusEvent, ObservingComputerTask>();

export function computerUseModeKey(mode: ComputerUseStatusMode): I18nKey {
  return `computerUse.mode.${mode}` as I18nKey;
}

export function computerUsePhaseKey(phase: ComputerUseStatusPhase): I18nKey {
  return `computerUse.phase.${phase}` as I18nKey;
}

export function computerUseReasonKey(reason: ComputerUseFallbackReason): I18nKey {
  return `computerUse.reason.${reason}` as I18nKey;
}

/** 只拼接宿主提供的实际路由，不从此配置或会话推断。 */
export function computerUseRouteLabel(status: Pick<ComputerUseStatus, "provider" | "modelId">): string | null {
  const provider = status.provider?.trim();
  const modelId = status.modelId?.trim();
  if (provider && modelId) return `${provider} / ${modelId}`;
  return provider || modelId || null;
}

/** 同一 run 只接收递增 seq；ended 后同一任务不再复活，旧 run 或迟到事件直接丢弃。 */
export function applyComputerUseStatus(
  state: SessionRunState,
  event: ComputerUseStatusEvent
): SessionRunState {
  if (!state.isRunning || state.runId !== event.runId) return state;
  const previous = state.computerUse;
  if (previous && previous.runId === event.runId) {
    if (event.seq <= previous.seq) return state;
    if (previous.taskId === event.taskId && previous.phase === "ended") return state;
  }
  if (event.phase === "steering") {
    // 旧生成不会再有 messageEnd；丢弃预览，保留实际执行中的动作与回执。
    const liveTools = Object.fromEntries(
      Object.entries(state.liveTools).filter(([, tool]) => tool.status !== "streamingArgs"),
    );
    return { ...state, computerUse: event, liveTools, streaming: null, retryInfo: null };
  }
  return { ...state, computerUse: event };
}

/** 其他会话仍在持续采集时必须保持可见，即使当前打开的会话不是它。 */
export function observingComputerTasks(
  runStates: Record<string, { isRunning: boolean; computerUse?: ComputerUseStatusEvent | null }>,
  currentSessionId: string | null
): ObservingComputerTask[] {
  const tasks: ObservingComputerTask[] = [];
  for (const [sessionId, run] of Object.entries(runStates)) {
    if (sessionId === currentSessionId || !run.isRunning) continue;
    const status = run.computerUse;
    if (status && status.phase !== "ended" && status.observing) {
      let task = observingTaskCache.get(status);
      if (!task || task.sessionId !== sessionId) {
        task = { sessionId, status };
        observingTaskCache.set(status, task);
      }
      tasks.push(task);
    }
  }
  return tasks;
}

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
  const statusRecord = run.computerUse && run.computerUse.runId === run.runId ? run.computerUse : null;
  if (statusRecord?.phase === "ended") return INACTIVE_COMPUTER_RUN;
  const status = statusRecord;
  const computerTools = Object.values(run.liveTools).filter((tool) => isComputerToolName(tool.toolName));
  const explicit = Boolean(status) || computerTools.length > 0 || isComputerCommand(latestUserText(current.linearEntries) ?? "");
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
  if (status) {
    // 状态事件接管目标：省略 windowLabel 时清空旧标签，不回退到旧工具记录。
    target = status.windowLabel?.trim() || null;
  } else if (approval) {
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
    status,
  };
}

export function isComputerPointTool(name: string): boolean {
  return name === "computer_click" || name === "computer_scroll" || name === "computer_drag";
}

export function isComputerInput(name: string): boolean {
  return isComputerPointTool(name) || name === "computer_type" || name === "computer_key";
}

export function isComputerToolName(name: string): boolean {
  return (
    isComputerInput(name) ||
    name === "cua_repl" ||
    name === "computer_launch_app" ||
    name === "computer_activate_window" ||
    name === "computer_windows" ||
    name === "computer_observe" ||
    name === "computer_inspect"
  );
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
    case "cua_repl": return t("approval.computer.cuaRepl");
    case "computer_launch_app": return t("approval.computer.launchApp", { app: typeof args?.app === "string" ? args.app : "…" });
    case "computer_activate_window": return t("approval.computer.activateWindow");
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
  // 按轮补充的图只随本次审批到达，不在会话历史中。绑定不符不能改用旧图。
  if (approval.computerFrame) {
    const { window, observationId, width, height, data } = approval.computerFrame;
    if (window !== token || observationId !== approval.observationId || !data ||
        !pixel(width) || !width || !pixel(height) || !height) return;
    return { entryId: observationId, part: { type: "image", mimeType: "image/jpeg", data }, index: 0, width, height };
  }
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
  if (approval.computerAuthorization || (toolName === "cua_repl" && args?.allowScreenshots === true)) {
    return computerAuthorizationIssue(approval);
  }
  if (toolName === "computer_windows" || toolName === "cua_repl" || toolName === "computer_launch_app") return null;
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

/** 确认接收方或展示端点时只接受合法 http/https URL，并只保留协议、主机和端口（origin）。 */
export function sanitizeComputerUseEndpoint(endpoint: string): string {
  const raw = endpoint.trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.origin;
  } catch {
    return "";
  }
}

/** 宿主的单次采集/截图授权说明是否完整；arguments 和工具名本身不是授权依据。 */
export function computerAuthorizationIssue(approval: PendingToolApproval): I18nKey | null {
  const authorization = approval.computerAuthorization;
  if (!authorization) return "approval.computer.auth.invalid";
  if (authorization.scope === "replScreenshot") {
    if (approval.toolName !== "cua_repl" || approval.arguments?.allowScreenshots !== true ||
        typeof approval.arguments.code !== "string" || !approval.arguments.code.trim()) {
      return "approval.computer.auth.invalid";
    }
  } else {
    if (approval.toolName !== "computer_observe" ||
        (authorization.scope !== "continuous" && authorization.scope !== "screenshot")) {
      return "approval.computer.auth.invalid";
    }
    if (!approval.windowLabel?.trim()) return "approval.computer.auth.noTarget";
  }
  if (!authorization.provider.trim() || !authorization.modelId.trim()) return "approval.computer.auth.noRecipient";
  if (!sanitizeComputerUseEndpoint(authorization.endpoint)) return "approval.computer.auth.noEndpoint";
  return null;
}

export interface ComputerUseRecipient {
  /** 是否为专用模型；false 表示沿用当前对话模型。 */
  dedicated: boolean;
  available: boolean;
  provider: string;
  providerName: string;
  modelId: string;
  modelName: string;
  endpoint: string;
  supportsImage: boolean;
  desktopProfile: DesktopProfile;
}

/** 从已解析供应商中确定桌面任务的数据接收方；缺失信息时明确标为不可用，不改投。 */
export function resolveComputerUseRecipient(input: {
  computerUse?: ComputerUseSettings;
  providers: ReadonlyArray<{
    id: string;
    name: string;
    baseUrl: string;
    models: ReadonlyArray<{
      id: string;
      name: string;
      baseUrl?: string;
      supportsImage?: boolean;
      desktopProfile?: DesktopProfile;
    }>;
  }>;
  fallback?: { provider?: string; modelId?: string };
}): ComputerUseRecipient | null {
  const configuredProvider = input.computerUse?.modelProvider?.trim() || "";
  const configuredModelId = input.computerUse?.modelId?.trim() || "";
  const dedicated = Boolean(configuredProvider || configuredModelId);
  const providerId = dedicated ? configuredProvider : input.fallback?.provider?.trim() || "";
  const modelId = dedicated ? configuredModelId : input.fallback?.modelId?.trim() || "";
  if (!providerId && !modelId) return null;
  const provider = input.providers.find((item) => item.id === providerId);
  const model = provider?.models.find((item) => item.id === modelId);
  const endpoint = sanitizeComputerUseEndpoint(model?.baseUrl || provider?.baseUrl || "");
  return {
    dedicated,
    available: Boolean(provider && model),
    provider: providerId,
    providerName: provider?.name || providerId,
    modelId,
    modelName: model?.name || modelId,
    endpoint,
    supportsImage: Boolean(model?.supportsImage),
    desktopProfile: model?.desktopProfile ?? "readOnly",
  };
}

/** 接收方身份：供应商、端点和模型共同决定数据去向。 */
export function computerUseRecipientKey(recipient: ComputerUseRecipient | null): string {
  if (!recipient) return "";
  return JSON.stringify([recipient.available, recipient.provider, recipient.endpoint, recipient.modelId]);
}

/** 输入行保留提交时的回执，后续读数只说明证据是否相符，不改写先前动作。 */
export function computerReceiptLabel(
  toolName: string,
  status: string | undefined,
  details?: ToolResultDetails
): I18nKey | null {
  if (isComputerInput(toolName) && details?.actionId) {
    if (details.actionState === "unknown") return "computer.unknown";
    if (details.actionState === "blocked") return "computer.blocked";
    if (status === "done" && details.actionState === "verified") return "computer.verified";
  }
  const review = details?.desktopReview;
  if (status !== "done" || !review?.actionId || (toolName !== "computer_inspect" && toolName !== "computer_observe")) return null;
  if (toolName === "computer_inspect" && review.source === "uia") {
    if (review.status === "verified") return "computer.readbackMatched";
    if (review.status === "refuted") return "computer.readbackMismatch";
  }
  return "computer.unverified";
}

/** 宿主自动读回只作为原输入行的额外摘要：须同窗、同动作、UIA 且 verified，不改写已发送状态。 */
export function computerHostReadback(
  toolName: string,
  status: string,
  details: ToolResultDetails | undefined,
  window: unknown
): I18nKey | null {
  if (status !== "done" || !isComputerInput(toolName)) return null;
  if (details?.actionState !== "sent" || !details.actionId?.trim()) return null;
  const read = details.desktopRead;
  if (!read || read.source !== "host" || read.toolName !== "computer_inspect") return null;
  const inputWindow = typeof window === "string" ? window.trim() : "";
  const readWindow = typeof read.data?.window === "string" ? read.data.window.trim() : "";
  if (!inputWindow || readWindow !== inputWindow) return null;
  const review = read.details?.desktopReview;
  if (!review || review.actionId !== details.actionId) return null;
  if (review.source !== "uia" || review.needsFrame !== false) return null;
  return review.status === "verified" ? "computer.hostReadback.verified" : null;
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
