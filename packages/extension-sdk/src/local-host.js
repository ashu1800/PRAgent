import { applyConfigPatch, configsEqual, resolveConfig } from "./config.js";
import { startWorker } from "./dev-worker.js";
import { RPC_ERROR_CODES } from "./index.js";

function requestParams(manifest, service, sessionId, method, params = {}) {
  if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("params 必须是对象");
  if (!service && method !== "command/run") throw new Error("一次性插件仅支持 command/run");
  const context = service ? { sessionId, ...params } : params;
  switch (method) {
    case "command/run":
      if (!manifest.commands?.some(({ id }) => id.trim() === params.command)) throw new Error(`清单未声明命令：${params.command}`);
      return { args: "", inputs: {}, ...context };
    case "tool/call":
      if (!manifest.tools?.some(({ name }) => name.trim() === params.tool)) throw new Error(`清单未声明工具：${params.tool}`);
      return context;
    case "hook/beforeTurn":
    case "hook/requestContext":
    case "hook/afterStep":
      if (!manifest.agent?.[method.slice(5)]) throw new Error(`清单未启用钩子：${method}`);
      return context;
    case "event/notify":
      if (typeof params.event !== "string" || !params.event) throw new Error("事件名不能为空");
      return context;
    case "ui/call": return context;
    default: throw new Error(`未知插件方法：${method}`);
  }
}

function permissionDenied(method) {
  return { error: { code: RPC_ERROR_CODES.PERMISSION_DENIED, message: `未声明宿主权限：${method}` } };
}

function permissionAllowed(manifest, method) {
  return manifest.permissions === undefined || manifest.permissions.includes(method);
}

// 不连接桌面端，不读取真实会话、工作区或模型。未模拟的宿主接口明确报错。
export function createLocalHost(dir, getManifest, { sessionId = "dev", settings = {}, onCall, onStderr }) {
  const mocks = new Map();
  let worker;
  let configOverrides = {};
  const created = new Date();

  function requireConfiguration() {
    const items = getManifest().configuration;
    if (!items?.length) throw new Error("插件未声明 configuration");
    return items;
  }

  function configGet() {
    return resolveConfig(requireConfiguration(), configOverrides);
  }

  function commitConfig(nextOverrides) {
    const before = configGet();
    configOverrides = nextOverrides;
    const after = configGet();
    if (!configsEqual(before, after)) notifyConfigChanged(after);
    return after;
  }

  function configSet(patch) {
    return commitConfig(applyConfigPatch(requireConfiguration(), configOverrides, patch));
  }

  function configReset() {
    return commitConfig({});
  }

  function configCall(method, params) {
    try {
      requireConfiguration();
      if (method === "settings/get") return { result: { config: configGet() } };
      const hasPatch = Object.hasOwn(params, "patch");
      const hasReset = Object.hasOwn(params, "reset");
      if (hasPatch && !hasReset && params.patch && typeof params.patch === "object" && !Array.isArray(params.patch)) {
        return { result: { config: configSet(params.patch) } };
      }
      if (!hasPatch && hasReset && params.reset === true) {
        return { result: { config: configReset() } };
      }
      throw new Error("配置更新必须指定 patch 对象或 reset: true");
    } catch (error) {
      return { error: { code: RPC_ERROR_CODES.INTERNAL_ERROR, message: error.message } };
    }
  }

  function respond(method, params) {
    if (!permissionAllowed(getManifest(), method)) return permissionDenied(method);
    if (
      (method === "settings/get" || method === "settings/set") &&
      params && typeof params === "object" && params.scope === "config"
    ) {
      return configCall(method, params);
    }
    if (mocks.has(method)) return { result: mocks.get(method) };
    switch (method) {
      case "sessions/loaded": return { result: { sessions: [{ sessionId, isRunning: true }] } };
      case "session/info": return { result: {
        sessionId: params.sessionId, cwd: dir, createdAt: created.toISOString(), createdAtMs: created.getTime(),
        name: "调试会话", activeProvider: "mock", activeModelId: "mock", thinkingLevel: "off", planMode: false, isRunning: true
      } };
      case "settings/set": settings = params.settings; return { result: { settings } };
      case "settings/get": return { result: { settings } };
      case "session.sendPrompt":
      case "shell.setMainView":
      case "shell.openSettings":
      case "shell.toast":
      case "ui/publish": return { result: { ok: true } };
      default: return { error: { code: RPC_ERROR_CODES.METHOD_NOT_FOUND, message: `未模拟宿主方法：${method}，请用 mock 指定返回值` } };
    }
  }

  function call(method, params) {
    const reply = respond(method, params);
    onCall(method, params, reply);
    return reply;
  }

  async function stop() {
    const previous = worker;
    worker = undefined;
    await previous?.stop();
  }

  function notifyConfigChanged(config) {
    if (!worker || getManifest().runtime?.trim() !== "service" || !permissionAllowed(getManifest(), "event/notify")) return;
    const active = worker;
    const payload = { config: { ...config } };
    queueMicrotask(() => {
      if (worker === active) {
        active.notify("event/notify", { event: "config/changed", payload });
      }
    });
  }

  // 每次仅有一个在途请求；反向调用由 worker 独立分派。
  async function request(method, input, cancelAfter) {
    const manifest = getManifest();
    const service = manifest.runtime?.trim() === "service";
    if (cancelAfter !== undefined && !service) throw new Error("--cancel-after 仅适用于服务插件的请求");
    const params = requestParams(manifest, service, sessionId, method, input);
    if (method === "command/run" && manifest.configuration?.length) params.config = configGet();
    if (method === "event/notify" && !permissionAllowed(manifest, method)) return permissionDenied(method);
    worker ??= startWorker(dir, service, call, onStderr);
    try {
      const reply = await worker.call(method, params, {
        cancelAfter: method === "event/notify" ? undefined : cancelAfter
      });
      if (!service) await stop();
      return reply;
    } catch (error) {
      await stop().catch(() => {});
      throw error;
    }
  }

  return { mocks, request, call, stop, configGet, configSet, configReset, get settings() { return settings; } };
}
