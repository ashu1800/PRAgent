/**
 * PRAgent 插件面板（iframe）浏览器端通信桥。
 * 纯浏览器 ESM、零运行时依赖，消息格式与宿主 PluginUiPanel 保持一致。
 */

const DEFAULT_TIMEOUT_MS = 60_000;
// 同一页面可能挂载多个桥，或在旧响应到达前销毁并重建桥。
let nextId = 1;

/** 面板通道只有错误文本，不把宿主提示猜测成 JSON-RPC 数值错误码。 */
export class PanelCallError extends Error {
  constructor(method, code, message, options) {
    super(message, options);
    this.name = "PanelCallError";
    this.method = method;
    this.code = code;
  }
}

/**
 * 创建面板通信桥。创建后不会自动发送 ready，需要面板显式调用 ready()。
 *
 * @param {{ timeoutMs?: number, targetOrigin?: string }} [options]
 * @param {Window} [win] 测试宿主内部注入独立的消息通道，浏览器默认使用当前窗口。
 */
export function createPanelBridge(options = {}, win = globalThis.window) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const targetOrigin = options.targetOrigin ?? "*";
  const parent = win.parent;

  let disposed = false;
  const pending = new Map();
  const initListeners = new Set();
  const stateListeners = new Set();

  function post(message) {
    if (disposed) return;
    parent.postMessage(message, targetOrigin);
  }

  function rpc(method, params = {}) {
    if (disposed) return Promise.reject(new PanelCallError(method, "CLOSED", "Panel bridge disposed"));
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new PanelCallError(method, "TIMEOUT", `RPC timeout: ${method}`));
      }, timeoutMs);
      pending.set(id, { method, resolve, reject, timer });
      try {
        post({ type: "pragent:rpc", id, method, params });
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(new PanelCallError(method, "WRITE_FAILED", error.message, { cause: error }));
      }
    });
  }

  function onMessage(event) {
    // 只接受宿主父窗口发来的消息。
    if (event.source !== parent || (targetOrigin !== "*" && event.origin !== targetOrigin)) return;
    const data = event.data;
    if (!data || typeof data !== "object") return;

    if (data.type === "pragent:rpc-result" || data.type === "pragent:rpc-error") {
      const entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      clearTimeout(entry.timer);
      if (data.type === "pragent:rpc-result") entry.resolve(data.result);
      else entry.reject(new PanelCallError(entry.method, "RPC_ERROR", String(data.error || "RPC failed")));
      return;
    }
    if (data.type === "pragent:init") {
      // 与 host.getInit 返回保持同形：去掉消息信封字段 type。
      const init = { ...data };
      delete init.type;
      for (const listener of initListeners) listener(init);
      return;
    }
    if (data.type === "pragent:state") {
      for (const listener of stateListeners) listener(data.payload);
    }
  }

  function ready() {
    post({ type: "pragent:ready" });
  }

  function onInit(listener) {
    initListeners.add(listener);
    return () => {
      initListeners.delete(listener);
    };
  }

  function onState(listener) {
    stateListeners.add(listener);
    return () => {
      stateListeners.delete(listener);
    };
  }

  function call(method, params = {}, sessionId) {
    const body = { method, params };
    if (sessionId !== undefined) body.sessionId = sessionId;
    return rpc("plugin.call", body);
  }

  function getInit() {
    return rpc("host.getInit", {});
  }

  function sendPrompt(text) {
    return rpc("session.sendPrompt", { text });
  }

  function setMainView(view) {
    return rpc("shell.setMainView", { view });
  }

  function openSettings(section = "plugins") {
    return rpc("shell.openSettings", { section });
  }

  function toast(text, level = "info") {
    return rpc("shell.toast", { text, level });
  }

  function resize(height) {
    post({ type: "pragent:resize", height });
  }

  function reportError(message) {
    const text = message instanceof Error ? message.message : String(message ?? "");
    post({ type: "pragent:error", message: text });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    win.removeEventListener("message", onMessage);
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new PanelCallError(entry.method, "CLOSED", "Panel bridge disposed"));
    }
    pending.clear();
    initListeners.clear();
    stateListeners.clear();
  }

  win.addEventListener("message", onMessage);

  return {
    ready,
    onInit,
    onState,
    call,
    getInit,
    sendPrompt,
    setMainView,
    openSettings,
    toast,
    resize,
    reportError,
    dispose
  };
}
