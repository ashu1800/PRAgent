/**
 * @pragent/extension-sdk
 *
 * PRAgent 每次用户触发插件命令都会启动一个新的 Node.js 子进程，向 stdin
 * 写入一行 JSON-RPC 2.0 请求，并读取 stdout 上的一行 JSON 响应。
 */

/** PRAgent 当前接受的 manifest apiVersion。 */
export const PLUGIN_API_VERSION: 1;
/** 固定 manifest 文件名。 */
export const PLUGIN_MANIFEST_FILE: "plugin.json";
/** 固定预打包入口文件名。 */
export const PLUGIN_BUNDLE_FILE: "bundle.mjs";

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
  timeoutMs: number;
  perPluginConcurrency: number;
  totalConcurrency: number;
}>;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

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
}

/**
 * plugin.json 的 TypeScript 形状。宿主只读取 apiVersion 1，且会严格校验；
 * 未知顶层字段允许，以保持向前兼容。
 */
export interface PluginManifest {
  apiVersion: 1;
  id: string;
  name: string;
  version: string;
  description?: string;
  commands?: PluginManifestCommand[];
  prompts?: PluginManifestPrompt[];
  panels?: PluginManifestPanel[];
}
