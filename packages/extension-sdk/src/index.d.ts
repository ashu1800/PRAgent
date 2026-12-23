/**
 * @pragent/extension-sdk
 *
 * 一次性命令（runExtension）和双向常驻服务（runService）的 Node.js 入口。
 */

/** PRAgent 当前接受的 manifest apiVersion。 */
export const PLUGIN_API_VERSION: 1;
/** 固定 manifest 文件名。 */
export const PLUGIN_MANIFEST_FILE: "plugin.json";
/** 固定预打包入口文件名。 */
export const PLUGIN_BUNDLE_FILE: "bundle.mjs";
/** 声明富面板时必须提供的文件名。 */
export const PLUGIN_UI_FILE: "ui.html";

/** 宿主与 SDK 共用的边界值；未注明时单位为字节。 */
export const LIMITS: Readonly<{
  requestLineBytes: number;
  requestArgsBytes: number;
  requestCommandChars: number;
  requestInputs: number;
  requestInputKeyChars: number;
  requestInputValueBytes: number;
  requestInputsBytes: number;
  responseBytes: number;
  resultMessageBytes: number;
  resultPromptBytes: number;
  manifestBytes: number;
  bundleBytes: number;
  uiBytes: number;
  serviceLineBytes: number;
  hookTimeoutMs: number;
  timeoutMs: number;
  perPluginConcurrency: number;
  totalConcurrency: number;
}>;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

/** 插件配置值，仅支持字符串、有限数和布尔值。 */
export type PluginConfigValue = string | number | boolean;
/** 当前生效的完整配置值表，键为当前配置项的 key。 */
export type PluginConfig = Readonly<Record<string, PluginConfigValue>>;

/** JSON-RPC 常用错误码；插件还可以显式传入自定义安全整数。 */
export const RPC_ERROR_CODES: Readonly<{
  PLUGIN_ERROR: -32000;
  PERMISSION_DENIED: -32003;
  METHOD_NOT_FOUND: -32601;
  INVALID_PARAMS: -32602;
  INTERNAL_ERROR: -32603;
  CANCELLED: -32800;
}>;

/** 显式向宿主返回可公开的业务错误；普通异常仅显示通用失败提示。 */
export class PluginError extends Error {
  constructor(message: string, code?: number);
  /** JSON-RPC 数值错误码，默认 -32000。 */
  readonly code: number;
}

/** 数值为宿主返回的错误码，字符串为 SDK 本地的通信错误。 */
export type HostCallErrorCode = number | "TIMEOUT" | "CLOSED" | "INVALID_RESPONSE" | "WRITE_FAILED";
export class HostCallError extends Error {
  constructor(method: string, code: HostCallErrorCode, message: string);
  readonly method: string;
  readonly code: HostCallErrorCode;
}

/** 一次命令调用的输入。args 是用户输入中命令名之后的原始文本。 */
export interface ExtensionContext {
  /** 宿主传入的原始 command 值（当前为 manifest 中的短 id）。 */
  readonly command: string;
  /** 去掉 /plugin:<pluginId>: 前缀后的短命令 id。 */
  readonly commandId: string;
  /** 参数文本。斜杠命令会去掉首尾空白，工作台的参数输入框原样传递。 */
  readonly args: string;
  /** 面板字段或调用方提供的字符串输入。对象无原型且已冻结。 */
  readonly inputs: Readonly<Record<string, string>>;
  /** 当前生效的完整配置值表；未声明 configuration 时为空对象。对象无原型且已冻结。 */
  readonly config: PluginConfig;
  /** 写入 stderr 的日志；stdout 保留给 JSON-RPC 响应。 */
  log(...args: unknown[]): void;
  /** 写入 stderr 的警告。 */
  warn(...args: unknown[]): void;
  /** 写入 stderr 的错误日志。 */
  error(...args: unknown[]): void;
}

/**
 * 命令处理结果。
 * - message：由宿主在面板/结果区域展示。
 * - prompt：由前端作为预览/草稿追加到 composer，必须由用户显式发送。
 * - data：传给前端调用方，工作台以纯文本提供预览。
 */
export interface ExtensionResult {
  message?: string;
  prompt?: string;
  data?: JsonValue;
}

export type ExtensionHandler = (
  context: ExtensionContext
) => ExtensionResult | void | Promise<ExtensionResult | void>;

export interface ExtensionHandlersObject {
  /** 不按命令分派时使用单一处理器。 */
  run?: ExtensionHandler;
  /** 未命中 commands 时调用，优先于 run 和 fallback。 */
  command?: ExtensionHandler;
  /** 按 manifest 中的短命令 id 分派。 */
  commands?: Record<string, ExtensionHandler>;
  /** commands 中找不到命令时的兜底处理器。 */
  fallback?: ExtensionHandler;
}

export type ExtensionHandlers = ExtensionHandler | ExtensionHandlersObject;

/**
 * 运行一次插件调用：读取 stdin 的一行请求、调用处理器、向 stdout 写一行
 * JSON-RPC 响应。通常作为 bundle.mjs 的顶层入口直接调用。
 *
 * 协议/解析失败时不向 stdout 写响应并以非 0 退出码结束；处理器抛错或返回
 * 非法结果时写出合法 error 响应并以 0 退出。
 */
export function runExtension(handlers: ExtensionHandlers): Promise<void>;

export interface PluginManifestCommand {
  id: string;
  title: string;
}

export interface PluginManifestPrompt {
  id: string;
  title: string;
  /** 多行模板：保留原始换行/缩进；用户提交对应斜杠命令后按 prompt template 规则展开（含 $ARGUMENTS）。 */
  text: string;
}

export interface PluginManifestPanelField {
  id: string;
  label: string;
}

export interface PluginManifestPanelAction {
  /** 必须引用本 manifest commands[] 中声明的短 id。 */
  command: string;
  label: string;
}

export interface PluginManifestPanel {
  id: string;
  title: string;
  text?: string;
  fields?: PluginManifestPanelField[];
  actions?: PluginManifestPanelAction[];
  ui?: typeof PLUGIN_UI_FILE;
  placement?: PluginPanelPlacement;
}

/**
 * 受控权限名（精确 RPC 方法名）。服务权限仅限 runtime: "service"；
 * 面板权限仅限声明了 ui: "ui.html" 面板的清单。
 */
export type PluginPermission =
  | "session/info"
  | "session/messages"
  | "session/entries"
  | "session/plugin-log"
  | "session/plugin-append"
  | "session/enqueue"
  | "sessions/loaded"
  | "llm/complete"
  | "ui/publish"
  | "settings/get"
  | "settings/set"
  | "workspace/read-text"
  | "instructions/get-overview"
  | "instructions/save-global-file"
  | "instructions/delete-global-file"
  | "event/notify"
  | "session.sendPrompt"
  | "shell.setMainView"
  | "shell.openSettings"
  | "shell.toast";

/**
 * plugin.json 的 TypeScript 形状。宿主只读取 apiVersion 1，且会严格校验；
 * 未知顶层字段允许，以保持向前兼容。
 */
export interface PluginManifest {
  /** 供编辑器识别结构的 JSON Schema 地址；宿主不读取或请求此字段。 */
  $schema?: string;
  apiVersion: 1;
  id: string;
  name: string;
  version: string;
  description?: string;
  commands?: PluginManifestCommand[];
  prompts?: PluginManifestPrompt[];
  panels?: PluginManifestPanel[];
  runtime?: "command" | "service";
  tools?: PluginManifestTool[];
  agent?: PluginManifestAgent;
  /** 受控权限列表；省略保持旧版不限，[] 不授予任何受控调用。 */
  permissions?: PluginPermission[];
  /** 可选声明式配置项（1–32 项）；服务声明配置且显式 permissions 时必须包含 settings/get。 */
  configuration?: PluginManifestConfiguration[];
  /** 最低宿主版本（X.Y.Z）；仅开发工具在明确给出目标宿主版本时比较。 */
  minHostVersion?: string;
  /** 最低 SDK 版本（X.Y.Z）；由 SDK 开发期预检按本包版本比较。 */
  minSdkVersion?: string;
}

export interface PluginManifestTool {
  name: string;
  title?: string;
  description: string;
  parameters: Record<string, JsonValue>;
  mutating?: boolean;
  scope?: "root" | "subagent" | "all";
}

export interface PluginManifestAgent {
  systemPrompt?: string;
  workerSystemPrompt?: string;
  beforeTurn?: boolean;
  requestContext?: boolean;
  afterStep?: boolean;
}

export type PluginPanelPlacement = "workbench" | "tool-tab" | "chat-dock" | "settings";

interface PluginManifestConfigurationBase {
  key: string;
  title: string;
  description?: string;
  renamedFrom?: string;
}

/** 声明式插件配置项；type 决定默认值类型及允许的约束字段。 */
export type PluginManifestConfiguration =
  | (PluginManifestConfigurationBase & {
      type: "string";
      default: string;
      minLength?: number;
      maxLength?: number;
    })
  | (PluginManifestConfigurationBase & {
      type: "number";
      default: number;
      min?: number;
      max?: number;
    })
  | (PluginManifestConfigurationBase & { type: "boolean"; default: boolean })
  | (PluginManifestConfigurationBase & { type: "enum"; default: string; options: string[] });

/** 宿主向插件暴露的会话 API。 */
export interface ServiceHostSessionApi {
  info(sessionId: string): Promise<{
    sessionId: string;
    cwd: string;
    createdAt: string;
    createdAtMs: number;
    name: string | null;
    activeProvider: string;
    activeModelId: string;
    thinkingLevel: string;
    planMode: boolean;
    isRunning: boolean;
  }>;
  messages(sessionId: string): Promise<{
    sessionId: string;
    cwd: string;
    createdAtMs: number;
    messages: JsonValue[];
    activeProvider: string;
    activeModelId: string;
    thinkingLevel: string;
    planMode: boolean;
    estimatedTokens: number;
  }>;
  entries(sessionId: string): Promise<{
    entries: Array<{ entryId: string; timestamp: string; timestampMs: number; payload: JsonValue }>;
  }>;
  pluginLog(sessionId: string, key?: string): Promise<{
    entries: Array<{ entryId: string; timestamp: string; timestampMs: number; key: string; data: JsonValue }>;
  }>;
  pluginAppend(
    sessionId: string,
    entries: Array<{ key: string; data: JsonValue }>
  ): Promise<{
    entries: Array<{ entryId: string; timestamp: string; timestampMs: number; key: string; data: JsonValue }>;
  }>;
  enqueue(sessionId: string, text: string, mode?: "steer" | "followUp"): Promise<{ accepted: boolean }>;
}

export interface ServiceHostApi {
  session: ServiceHostSessionApi;
  sessions: {
    loaded(): Promise<{ sessions: Array<{ sessionId: string; isRunning: boolean }> }>;
  };
  llm: {
    complete(
      sessionId: string,
      params: {
        systemPrompt: string;
        messages: JsonValue[];
        maxTokens?: number;
        thinkingLevel?: string;
        purpose?: string;
      }
    ): Promise<{
      text: string;
      usage: JsonValue | null;
      provider: string;
      modelId: string;
    }>;
  };
  ui: {
    publish(panelId: string, sessionId: string, payload: JsonValue): Promise<{ ok: boolean }>;
  };
  settings: {
    get(): Promise<{ settings: Record<string, JsonValue> }>;
    set(settings: Record<string, JsonValue>): Promise<{ settings: Record<string, JsonValue> }>;
  };
  config: {
    /** 读取完整配置值表（settings/get {scope:"config"}），缺失 config 字段的旧宿主会明确报错。 */
    get(): Promise<PluginConfig>;
    /** 按补丁更新配置并返回完整值表（settings/set {scope:"config", patch}）。 */
    update(patch: Record<string, PluginConfigValue>): Promise<PluginConfig>;
    /** 清除覆盖项恢复默认值并返回完整值表（settings/set {scope:"config", reset:true}）。 */
    reset(): Promise<PluginConfig>;
  };
  workspace: {
    readText(
      sessionId: string,
      path: string,
      maxBytes?: number
    ): Promise<{ path: string; text: string }>;
  };
  instructions: {
    /** 扫描当前指令链并返回全局文件槽位；cwd 省略时仅计算全局指令。 */
    overview(options?: {
      cwd?: string;
      maxBytes?: number;
      fallbackFilenames?: string[];
      codexGlobalEnabled?: boolean;
    }): Promise<{
      pragentDir: string;
      codexHomeDir: string;
      codexGlobalEnabled: boolean;
      maxBytes: number;
      fallbackFilenames: string[];
      globalSlots: Array<{
        target: "pragent" | "codex";
        kind: "base" | "override";
        filename: string;
        path: string;
        exists: boolean;
        bytes: number;
        isActive: boolean;
        content: string;
      }>;
      discovery: {
        files: Array<{
          path: string;
          filename: string;
          scope: "codexGlobal" | "global" | "project";
          isOverride: boolean;
          isFallback: boolean;
          bytes: number;
          truncated: boolean;
          content: string;
        }>;
        totalBytes: number;
        maxBytes: number;
        truncated: boolean;
        skippedFiles: string[];
      };
      projectDirectories: string[];
    }>;
    /** 写入全局 AGENTS.md / AGENTS.override.md，返回实际路径。 */
    saveGlobalFile(
      target: "pragent" | "codex",
      kind: "base" | "override",
      content: string
    ): Promise<{ path: string }>;
    deleteGlobalFile(
      target: "pragent" | "codex",
      kind: "base" | "override"
    ): Promise<{ ok: boolean }>;
  };
}

export interface ServiceBaseContext {
  host: ServiceHostApi;
  /** 服务级中止信号，仅用于 activate、deactivate 与事件回调；关闭时先拒绝未完成的宿主调用，再中止此信号并调用 deactivate。之后的新宿主调用返回 CLOSED。 */
  readonly signal: AbortSignal;
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

/**
 * 命令、工具、钩子和面板请求的上下文基础。
 * ctx.signal 是当前请求的独立中止信号：收到匹配请求 id 的 $/cancelRequest 通知时中止，
 * reason 为 "cancelled" 或 "timeout"；服务关闭时也会中止。不影响服务级 signal、其他请求或反向宿主调用。
 */
export interface ServiceRequestBaseContext extends ServiceBaseContext {
  readonly signal: AbortSignal;
}

export interface ServiceCommandContext extends ServiceRequestBaseContext, ExtensionContext {
  host: ServiceHostApi;
  sessionId?: string;
}

export interface ServiceToolResult {
  content?: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  text?: string;
  isError?: boolean;
  details?: JsonValue;
}

export interface ServiceToolContext extends ServiceRequestBaseContext {
  tool: string;
  sessionId?: string;
  toolCallId?: string;
  arguments: Record<string, JsonValue>;
}

export interface ServiceHookContext extends ServiceRequestBaseContext {
  sessionId?: string;
  includePlanSnapshot: boolean;
}

export interface ServiceRequestContext extends ServiceRequestBaseContext {
  sessionId?: string;
  runId?: string;
  isSubagent: boolean;
}

export interface ServiceRequestHookResult {
  systemPrompt?: string;
  reminder?: string;
}

export interface ServiceStepToolCall {
  id: string;
  name: string;
}

export interface ServiceAfterStepContext extends ServiceRequestBaseContext {
  sessionId?: string;
  runId?: string;
  isSubagent: boolean;
  hasText: boolean;
  hasToolCalls: boolean;
  toolCalls: ServiceStepToolCall[];
  stopReason?: string;
}

export interface ServiceAfterStepHookResult {
  blockTools?: boolean | { message?: string };
}

export interface ServiceUiContext extends ServiceRequestBaseContext {
  sessionId?: string;
  method: string;
  params: JsonValue;
}

export interface ServiceEventContext extends ServiceBaseContext {
  event: string;
  /** 事件回调使用服务级 signal，不响应 $/cancelRequest。 */
  readonly signal: AbortSignal;
  sessionId?: string;
  payload: JsonValue;
}

export type ServiceHandler<Context, Result = void> = (context: Context) => Result | void | Promise<Result | void>;

export type ServiceLifecycleHandler = (context: ServiceBaseContext) => void | Promise<void>;

export interface ServiceHooks {
  beforeTurn?: ServiceHandler<ServiceHookContext, { reminder?: string }>;
  requestContext?: ServiceHandler<ServiceRequestContext, ServiceRequestHookResult>;
  afterStep?: ServiceHandler<ServiceAfterStepContext, ServiceAfterStepHookResult>;
}

export interface ServiceHandlers extends ServiceHooks {
  /** 启动时调用一次，可反向调用宿主；抛错时记录“服务激活失败”并以退出码 1 退出，不调用 deactivate。 */
  activate?: ServiceLifecycleHandler;
  /**
   * 关闭时调用一次并等待返回；仅在未配置 activate 或 activate 已成功完成时调用，
   * 不会与仍在运行的 activate 并发。此时 signal 已中止，宿主调用返回 CLOSED。
   * 抛错时记录“服务停用失败”并使退出码为 1。
   */
  deactivate?: ServiceLifecycleHandler;
  /** 仅在没有 commands 和 command 时使用，兼容一次性命令写法。 */
  run?: ServiceHandler<ServiceCommandContext, ExtensionResult>;
  commands?: Record<string, ServiceHandler<ServiceCommandContext, ExtensionResult>>;
  command?: ServiceHandler<ServiceCommandContext, ExtensionResult>;
  fallback?: ServiceHandler<ServiceCommandContext, ExtensionResult>;
  tools?: Record<string, ServiceHandler<ServiceToolContext, ServiceToolResult>>;
  tool?: ServiceHandler<ServiceToolContext, ServiceToolResult>;
  hooks?: ServiceHooks;
  ui?: { call?: ServiceHandler<ServiceUiContext, JsonValue> };
  uiCall?: ServiceHandler<ServiceUiContext, JsonValue>;
  events?: { onEvent?: ServiceHandler<ServiceEventContext> };
  onEvent?: ServiceHandler<ServiceEventContext>;
}

export interface ServiceOptions {
  /** 每次反向调用的超时（毫秒）。默认 30 秒，llm.complete 默认 95 秒。不会延长宿主等待插件的期限。 */
  hostCallTimeoutMs?: number;
}

/**
 * 常驻服务插件入口。请求可以并发执行；activate 可反向调用宿主，期间到达的请求会等待激活成功后分派。
 * 每个命令、工具、钩子和面板请求拥有独立的 ctx.signal；宿主可发送无顶层 id 的
 * {"jsonrpc":"2.0","method":"$/cancelRequest","params":{"id":1,"reason":"cancelled"}} 通知，
 * 只中止匹配 id 的请求且不再回传其迟到响应；已完成或未知 id 被忽略。
 * 关闭时中止服务与全部处理中请求的 signal、拒绝未完成的宿主调用，仅当激活已成功时调用并等待 deactivate。
 */
export function runService(handlers: ServiceHandlers, options?: ServiceOptions): Promise<void>;
