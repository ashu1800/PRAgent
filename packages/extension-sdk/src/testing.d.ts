/** 仅用于 Node.js 测试文件，不要打进插件或浏览器面板。 */
import type {
  ExtensionResult, JsonValue, PluginConfig, PluginPermission, ServiceAfterStepContext,
  ServiceAfterStepHookResult, ServiceRequestHookResult, ServiceToolResult
} from "./index.js";
import type { ManifestCheckOptions } from "./manifest.js";
import type { PanelBridge } from "./ui.js";

export interface PluginTestOptions extends ManifestCheckOptions {
  /** 默认会话为 test。 */
  sessionId?: string;
  /** 初始配置补丁，按清单校验。 */
  config?: PluginConfig;
  /** host.settings 的初始私有数据，和声明式配置独立。 */
  settings?: Record<string, JsonValue>;
}

export interface TestHostCall {
  method: string;
  params: Record<string, JsonValue>;
  error?: { code: number; message: string };
}

interface RequestOptions {
  sessionId?: string;
  /** 仅服务请求支持，超过此毫秒数后模拟取消。 */
  cancelAfter?: number;
}
interface RunOptions extends RequestOptions {
  runId?: string;
  isSubagent?: boolean;
}

export interface PluginTest {
  command(id: string, options?: RequestOptions & { args?: string; inputs?: Record<string, string> }): Promise<ExtensionResult>;
  tool(name: string, args?: Record<string, JsonValue>, options?: RequestOptions & { toolCallId?: string }): Promise<ServiceToolResult>;
  hook(name: "beforeTurn", options?: RequestOptions & { includePlanSnapshot?: boolean }): Promise<{ reminder?: string }>;
  hook(name: "requestContext", options?: RunOptions): Promise<ServiceRequestHookResult>;
  hook(name: "afterStep", options?: RunOptions & Partial<Pick<ServiceAfterStepContext,
    "hasText" | "hasToolCalls" | "toolCalls" | "stopReason">>): Promise<ServiceAfterStepHookResult>;
  /** 仅等待通知写入，不保证异步事件处理器已完成。 */
  event(name: string, payload?: JsonValue, options?: { sessionId?: string }): Promise<void>;
  ui<T = unknown>(method: string, params?: JsonValue, options?: RequestOptions): Promise<T>;
  /** 面板消息桥；不运行 ui.html，不创建 DOM。 */
  panel(panelId: string, sessionId?: string): PanelBridge;
  /** 设置固定返回值，省略结果则撤销。不能绕过权限或替换声明式配置。 */
  mock(method: Exclude<PluginPermission, "event/notify">, result?: JsonValue): void;
  /** 模拟用户操作，不要求插件具备写权限。 */
  readonly config: {
    get(): PluginConfig;
    update(patch: PluginConfig): PluginConfig;
    reset(): PluginConfig;
  };
  /** 反向宿主调用与面板受控操作的记录快照，包含被拒绝的调用。 */
  readonly calls: readonly TestHostCall[];
  readonly settings: Readonly<Record<string, JsonValue>>;
  /** 插件标准错误的末尾 65536 个 UTF-16 代码单元。 */
  readonly stderr: string;
  /** 销毁桥并等待进程退出，可重复调用。建议在 node:test 中注册 t.after(plugin.close)。 */
  close(): Promise<void>;
}

/** 静态预检目录（默认 dist），首次请求时启动真实的 bundle.mjs。仅测试可信插件。 */
export function createPluginTest(dir?: string, options?: PluginTestOptions): Promise<PluginTest>;
