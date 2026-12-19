/**
 * PRAgent 插件面板（iframe）浏览器端通信 SDK 类型。
 * 零运行时依赖，对应宿主 src/components/plugins/PluginUiPanel.tsx 的消息契约。
 */

import type { JsonValue, PluginPanelPlacement } from "./index.js";

export type PanelPlacement = PluginPanelPlacement;

/** 宿主下发的初始化信息（pragent:init 与 host.getInit 同形）。 */
export interface PanelInit {
  pluginId: string;
  panelId: string;
  placement: PanelPlacement;
  sessionId: string;
  locale: string;
  theme: "light" | "dark";
  resolvedTheme: "light" | "dark";
  hasSession: boolean;
  isRunning: boolean;
  cwd: string;
  activeMainView: string;
  toolTabId: string | null;
}

export type PanelToastLevel = "info" | "success" | "error";

export interface PanelBridgeOptions {
  /** 单次 RPC 超时毫秒数，默认 60000。 */
  timeoutMs?: number;
  /** 宿主精确 origin，指定后同时校验接收来源。默认 "*"，始终只接收父窗口的消息。 */
  targetOrigin?: string;
}

export type PanelCallErrorCode = "TIMEOUT" | "CLOSED" | "WRITE_FAILED" | "RPC_ERROR";

/** 面板 RPC 失败。method 是桥接方法（如 plugin.call），不是业务方法名。 */
export class PanelCallError extends Error {
  constructor(method: string, code: PanelCallErrorCode, message: string, options?: ErrorOptions);
  readonly method: string;
  readonly code: PanelCallErrorCode;
}

export type PanelCallParams = JsonValue;

export interface PanelOkResult {
  ok: boolean;
}

export interface PanelBridge {
  /** 通知宿主 iframe 已就绪；需显式调用。 */
  ready(): void;
  /** 订阅宿主初始化/主题变更下发的 pragent:init，返回取消函数。 */
  onInit(listener: (init: PanelInit) => void): () => void;
  /** 订阅宿主推送的 pragent:state 数据，返回取消函数。 */
  onState<T = unknown>(listener: (payload: T) => void): () => void;
  /** 以 plugin.call 调用服务插件 ui/call，默认使用当前面板会话。 */
  call<T = unknown>(method: string, params?: PanelCallParams, sessionId?: string): Promise<T>;
  /** 主动查询初始化信息（host.getInit）。 */
  getInit(): Promise<PanelInit>;
  /** 向当前会话发送提示（session.sendPrompt）。 */
  sendPrompt(text: string): Promise<PanelOkResult>;
  /** 切换宿主主视图（shell.setMainView）。 */
  setMainView(view: string): Promise<PanelOkResult>;
  /** 打开宿主设置页（shell.openSettings），默认 "plugins"。 */
  openSettings(section?: string): Promise<PanelOkResult>;
  /** 显示宿主 toast（shell.toast）。 */
  toast(text: string, level?: PanelToastLevel): Promise<PanelOkResult>;
  /** 上报 iframe 内容高度（pragent:resize）。 */
  resize(height: number): void;
  /** 上报面板错误信息（pragent:error）。 */
  reportError(message: unknown): void;
  /** 移除消息监听、清理订阅、取消超时并拒绝未完成 RPC。 */
  dispose(): void;
}

type PanelMessageListener = (event: { source: unknown; data: unknown; origin?: string }) => void;

/** 默认使用浏览器 window；测试时只需要父窗口消息通道，不依赖 DOM 类型库。 */
export interface PanelWindow {
  parent: { postMessage(message: unknown, targetOrigin: string): void };
  addEventListener(type: "message", listener: PanelMessageListener): void;
  removeEventListener(type: "message", listener: PanelMessageListener): void;
}

export function createPanelBridge(options?: PanelBridgeOptions, win?: PanelWindow): PanelBridge;
