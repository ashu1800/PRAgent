/** 用独立 Node 进程运行可信的插件构建产物；每个实例有独立的内存宿主。 */
import path from "node:path";
import { PluginError, PLUGIN_UI_FILE } from "./index.js";
import { createLocalHost } from "./local-host.js";
import { inspectPluginDirectory } from "./manifest.js";
import { createPanelBridge } from "./ui.js";

function unwrap({ result, error }) {
  if (error) throw new PluginError(error.message, error.code);
  return result;
}

export async function createPluginTest(dir = "dist", options = {}) {
  const { manifest, issues } = await inspectPluginDirectory(dir, options);
  if (issues.length) throw new Error(issues.map(({ path, message }) => `${path}：${message}`).join("\n"));
  const cwd = path.resolve(dir);
  const sessionId = options.sessionId ?? "test";
  const calls = [];
  const panels = new Map();
  let stderr = "";
  let closing;
  let pending = Promise.resolve();
  const host = createLocalHost(cwd, () => manifest, {
    sessionId,
    settings: structuredClone(options.settings),
    onStderr(text) { stderr = (stderr + text).slice(-65536); },
    onCall(method, params, { error }) {
      calls.push(error ? { method, params, error } : { method, params });
      if (method === "ui/publish" && !error) {
        for (const publish of panels.values()) publish(params);
      }
    }
  });
  if (options.config !== undefined) host.configSet(options.config);

  function checkOpen() {
    if (closing) throw new Error("插件测试实例已关闭");
  }

  // 调试宿主一次只等待一个响应。多个面板同时调用时按顺序发出，失败不阻塞下一条。
  async function request(method, params, { cancelAfter, ...context } = {}) {
    checkOpen();
    if (cancelAfter !== undefined && (!Number.isSafeInteger(cancelAfter) || cancelAfter <= 0)) {
      throw new Error("cancelAfter 必须是正整数毫秒数");
    }
    const reply = pending.then(() => host.request(method, { ...context, ...params }, cancelAfter));
    pending = reply.then(() => {}, () => {});
    return unwrap(await reply);
  }

  function ui(method, params = {}, context) {
    return request("ui/call", { method, params }, context);
  }

  // 复用浏览器桥的握手、编号、超时与销毁逻辑，不改写全局 window，不执行 HTML。
  function panel(panelId, activeSession = sessionId) {
    checkOpen();
    const rich = manifest.panels?.filter(item => item.ui?.trim() === PLUGIN_UI_FILE) ?? [];
    const item = rich.find(item => item.id.trim() === panelId);
    if (!item) throw new Error(`清单未声明富面板：${panelId}`);
    const placement = item.placement?.trim() || "workbench";
    const tab = placement === "tool-tab" ? item : rich.find(item => item.placement?.trim() === "tool-tab");
    const pluginId = manifest.id.trim();
    const init = {
      pluginId, panelId, placement, sessionId: activeSession, cwd, locale: "zh-CN",
      theme: "light", resolvedTheme: "light", hasSession: !!activeSession, isRunning: !!activeSession,
      activeMainView: "chat", toolTabId: tab ? `plugin:${pluginId}:${tab.id.trim()}` : null
    };
    let receive;
    let ready = false;
    const matches = (params) => params.panelId === panelId && params.sessionId === activeSession;
    const emit = (data) => receive?.({ source: parent, data: structuredClone(data) });
    async function rpc(method, params) {
      if (method === "host.getInit") return init;
      if (method === "plugin.call") return ui(params.method, params.params, { sessionId: params.sessionId ?? activeSession });
      return unwrap(host.call(method, params));
    }
    const parent = {
      postMessage({ type, id, method, params }) {
        if (type === "pragent:ready") {
          ready = true;
          emit({ type: "pragent:init", ...init });
          const last = calls.findLast(c => c.method === "ui/publish" && !c.error && matches(c.params));
          if (last) emit({ type: "pragent:state", payload: last.params.payload });
        } else if (type === "pragent:rpc") {
          rpc(method, structuredClone(params)).then(
            result => emit({ type: "pragent:rpc-result", id, result }),
            error => emit({ type: "pragent:rpc-error", id, error: error.message })
          );
        }
      }
    };
    const bridge = createPanelBridge({}, {
      parent,
      addEventListener(_, listener) { receive = listener; },
      removeEventListener() { receive = undefined; panels.delete(bridge); }
    });
    panels.set(bridge, params => {
      if (ready && matches(params)) emit({ type: "pragent:state", payload: params.payload });
    });
    return bridge;
  }

  function close() {
    if (!closing) {
      closing = pending.then(host.stop);
      for (const bridge of panels.keys()) bridge.dispose();
    }
    return closing;
  }

  return {
    command: (command, options) => request("command/run", { command }, options),
    tool: (tool, args = {}, options) => request("tool/call", { tool, arguments: args }, options),
    hook: (name, options) => request(`hook/${name}`, {}, options),
    event: (event, payload = null, options) => request("event/notify", { event, payload }, options),
    ui, panel, close,
    mock(method, result) {
      checkOpen();
      if (result === undefined) host.mocks.delete(method);
      else host.mocks.set(method, structuredClone(result));
    },
    config: {
      get: host.configGet,
      update(patch) { checkOpen(); return host.configSet(patch); },
      reset() { checkOpen(); return host.configReset(); }
    },
    get calls() { return structuredClone(calls); },
    get settings() { return structuredClone(host.settings); },
    get stderr() { return stderr; }
  };
}
