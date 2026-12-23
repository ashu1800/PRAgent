/**
 * @pragent/extension-sdk
 *
 * runExtension 处理一次 command/run；runService 处理双向 JSON-RPC 和事件通知。
 * 两者的 stdout 都只承载协议，日志写入 stderr。Rust 的集成测试会直接把该文件
 * 嵌入 bundle.mjs，此入口只依赖 Node 内置模块。
 */

import { format } from "node:util";

/** Host/plugin API version accepted by PRAgent's manifest validator. */
export const PLUGIN_API_VERSION = 1;
/** Fixed manifest filename, relative to the selected plugin directory. */
export const PLUGIN_MANIFEST_FILE = "plugin.json";
/** Fixed prebundled entry filename, relative to the selected plugin directory. */
export const PLUGIN_BUNDLE_FILE = "bundle.mjs";
/** 富面板共用的独立 HTML 文件。 */
export const PLUGIN_UI_FILE = "ui.html";

/**
 * Wire limits shared with the Rust host. Sizes are bytes unless the name says
 * "Chars". The SDK enforces its own side of the contract defensively.
 */
export const LIMITS = Object.freeze({
  requestLineBytes: 64 * 1024,
  requestArgsBytes: 16 * 1024,
  requestCommandChars: 64,
  requestInputs: 64,
  requestInputKeyChars: 64,
  requestInputValueBytes: 16 * 1024,
  requestInputsBytes: 64 * 1024,
  responseBytes: 1024 * 1024,
  resultMessageBytes: 64 * 1024,
  resultPromptBytes: 64 * 1024,
  manifestBytes: 256 * 1024,
  bundleBytes: 8 * 1024 * 1024,
  uiBytes: 2 * 1024 * 1024,
  serviceLineBytes: 16 * 1024 * 1024,
  hookTimeoutMs: 5_000,
  timeoutMs: 30_000,
  perPluginConcurrency: 2,
  totalConcurrency: 4
});

/** 插件、宿主及本地调试器共用的 JSON-RPC 数值错误码。 */
export const RPC_ERROR_CODES = Object.freeze({
  PLUGIN_ERROR: -32000,
  PERMISSION_DENIED: -32003,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  CANCELLED: -32800
});

const MAX_DATA_DEPTH = 64;
const PROTOCOL_PREFIX = "[pragent-extension-sdk]";

class ProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProtocolError";
  }
}

class ResultError extends Error {
  constructor(message) {
    super(message);
    this.name = "ResultError";
  }
}

/** 仅用来传达允许宿主展示的业务错误，不要传入底层异常或敏感信息。 */
export class PluginError extends Error {
  constructor(message, code = RPC_ERROR_CODES.PLUGIN_ERROR) {
    super(message);
    this.name = "PluginError";
    this.code = code;
  }
}

/** 反向调用失败时，插件可按 method 和 code 区分宿主错误与连接错误。 */
export class HostCallError extends Error {
  constructor(method, code, message) {
    super(message);
    this.name = "HostCallError";
    this.method = method;
    this.code = code;
  }
}

function rpcError(error) {
  if (error instanceof ProtocolError) return { code: RPC_ERROR_CODES.INVALID_PARAMS, message: error.message };
  if (error instanceof ResultError) return { code: RPC_ERROR_CODES.INTERNAL_ERROR, message: error.message };
  if (error instanceof PluginError && Number.isSafeInteger(error.code)) {
    // 公开消息控制在 4 KiB 内；截断不能产生未配对的 UTF-16 代理项。
    return { code: error.code, message: error.message.slice(0, 1024).toWellFormed() };
  }
  return { code: RPC_ERROR_CODES.INTERNAL_ERROR, message: "插件执行失败" };
}

/**
 * Run the plugin entry point. Reads one command request from stdin, invokes
 * the matching handler, writes one JSON-RPC response to stdout, and returns.
 *
 * @param {Function | {run?: Function, command?: Function, commands?: Record<string, Function>, fallback?: Function}} handlers
 * @returns {Promise<void>}
 */
export async function runExtension(handlers) {
  let request;
  try {
    request = await readRequest(process.stdin);
  } catch (error) {
    // Transport/protocol failures must not emit a half-valid JSON response.
    const message = error instanceof ProtocolError ? error.message : "无法读取请求";
    protocolFailure(message);
    return;
  }

  let response;
  try {
    const handler = commandHandler(handlers, request);
    const result = normalizeResult(await handler({ ...createLogger(), ...request }));
    response = { jsonrpc: "2.0", id: 1, result };
  } catch (error) {
    response = { jsonrpc: "2.0", id: 1, error: rpcError(error) };
  }

  try {
    await writeLine(encodeResponse(response));
    process.exitCode = 0;
  } catch {
    protocolFailure("无法写入响应");
  }
}

async function readRequest(stream) {
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > LIMITS.requestLineBytes) {
        throw new ProtocolError("请求行超过 64 KiB");
      }
      chunks.push(buffer);
    }
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError("无法读取请求");
  }

  const bytes = Buffer.concat(chunks, total);
  if (bytes.length === 0) {
    throw new ProtocolError("stdin 为空");
  }

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ProtocolError("请求不是有效的 UTF-8");
  }

  if (text.endsWith("\n")) {
    text = text.slice(0, text.endsWith("\r\n") ? -2 : -1);
  }
  if (text.includes("\n") || text.includes("\r")) {
    throw new ProtocolError("只接受一行请求");
  }
  if (/^[ \t]*$/.test(text)) {
    throw new ProtocolError("stdin 为空");
  }

  let message;
  try {
    message = JSON.parse(text);
  } catch {
    throw new ProtocolError("请求不是合法的 JSON");
  }

  return validateRequest(message);
}

function validateRequest(message) {
  if (!isPlainObject(message)) {
    throw new ProtocolError("请求必须是 JSON 对象");
  }
  if (message.jsonrpc !== "2.0") {
    throw new ProtocolError("jsonrpc 必须为 2.0");
  }
  if (message.id !== 1) {
    throw new ProtocolError("id 必须为数字 1");
  }
  if (message.method !== "command/run") {
    throw new ProtocolError("method 必须为 command/run");
  }
  if (!isPlainObject(message.params)) {
    throw new ProtocolError("params 必须是对象");
  }

  return validateCommandParams(message.params);
}

function validateCommandParams({ command, args, inputs, config }) {
  if (typeof command !== "string" || command.length === 0) {
    throw new ProtocolError("params.command 必须是非空字符串");
  }
  const commandId = stripCommandNamespace(command);
  if (commandId.length > LIMITS.requestCommandChars) {
    throw new ProtocolError("params.command 超过 64 字符");
  }
  if (/[\u0000-\u001f\u007f]/.test(command)) {
    throw new ProtocolError("params.command 包含控制字符");
  }

  if (typeof args !== "string") {
    throw new ProtocolError("params.args 必须是原始字符串");
  }
  if (Buffer.byteLength(args, "utf8") > LIMITS.requestArgsBytes) {
    throw new ProtocolError("params.args 超过 16 KiB");
  }

  if (!isPlainObject(inputs)) {
    throw new ProtocolError("params.inputs 必须是字符串对象");
  }
  const inputKeys = Object.keys(inputs);
  if (inputKeys.length > LIMITS.requestInputs) {
    throw new ProtocolError("params.inputs 超过 64 项");
  }

  const safeInputs = Object.create(null);
  let inputBytes = 0;
  for (const key of inputKeys) {
    const value = inputs[key];
    if (key.length === 0) {
      throw new ProtocolError("params.inputs 的键不能为空");
    }
    if ([...key].length > LIMITS.requestInputKeyChars) {
      throw new ProtocolError("params.inputs 的键超过 64 字符");
    }
    if (/[\u0000-\u001f\u007f-\u009f:]/.test(key)) {
      throw new ProtocolError("params.inputs 的键包含不支持的字符");
    }
    if (typeof value !== "string") {
      throw new ProtocolError("params.inputs 的值必须是字符串");
    }
    const valueBytes = Buffer.byteLength(value, "utf8");
    if (valueBytes > LIMITS.requestInputValueBytes) {
      throw new ProtocolError("params.inputs 的单个值超过 16 KiB");
    }
    inputBytes += Buffer.byteLength(key, "utf8") + valueBytes;
    if (inputBytes > LIMITS.requestInputsBytes) {
      throw new ProtocolError("params.inputs 总大小超过 64 KiB");
    }
    safeInputs[key] = value;
  }

  return {
    command,
    commandId,
    args,
    inputs: Object.freeze(safeInputs),
    config: validateCommandConfig(config)
  };
}

function validateCommandConfig(value) {
  const config = Object.create(null);
  if (value === undefined) return Object.freeze(config);
  if (!isPlainObject(value)) throw new ProtocolError("params.config 必须是对象");
  const keys = Object.keys(value);
  if (keys.length > 32) throw new ProtocolError("params.config 超过 32 项");
  for (const key of keys) {
    if (!/^[a-z][a-zA-Z0-9_-]{0,63}$/.test(key) || key === "constructor" || key === "prototype") {
      throw new ProtocolError("params.config 的键无效");
    }
    const item = value[key];
    if (!(
      typeof item === "string" ||
      typeof item === "boolean" ||
      (typeof item === "number" && Number.isFinite(item))
    )) {
      throw new ProtocolError("params.config 的值必须是字符串、有限数或布尔值");
    }
    config[key] = item;
  }
  return Object.freeze(config);
}

function ownHandler(map, key) {
  if (map && Object.hasOwn(map, key) && typeof map[key] === "function") return map[key];
}

function commandHandler(handlers, { command, commandId }) {
  if (typeof handlers === "function") return handlers;
  if (!isPlainObject(handlers)) throw new Error("处理器配置无效");
  const commands = Object.hasOwn(handlers, "commands") ? handlers.commands : undefined;
  if (commands !== undefined && !isPlainObject(commands)) throw new Error("commands 必须是对象");
  const run = commands ? undefined : ownHandler(handlers, "run");
  const handler = ownHandler(commands, command) ?? ownHandler(commands, commandId)
    ?? ownHandler(handlers, "command") ?? run ?? ownHandler(handlers, "fallback");
  if (!handler) throw new ProtocolError("未知命令");
  return handler;
}

function stripCommandNamespace(command) {
  const match = /^\/?plugin:[^:]+:(.+)$/.exec(command);
  return match ? match[1] : command;
}

function normalizeResult(value) {
  if (value === undefined) {
    return {};
  }
  if (!isPlainObject(value)) {
    throw new ResultError("插件返回结果必须是对象");
  }

  const result = {};

  for (const [field, limit] of [["message", LIMITS.resultMessageBytes], ["prompt", LIMITS.resultPromptBytes]]) {
    if (!Object.hasOwn(value, field)) continue;
    const text = value[field];
    if (typeof text !== "string") {
      throw new ResultError(`result.${field} 必须是字符串`);
    }
    assertUnicode(text, `result.${field}`);
    if (Buffer.byteLength(text, "utf8") > limit) {
      throw new ResultError(`result.${field} 超过 64 KiB`);
    }
    result[field] = text;
  }

  if (Object.hasOwn(value, "data")) {
    assertJsonValue(value.data, new Set(), 0);
    result.data = value.data;
  }

  return result;
}

function assertUnicode(text, field) {
  // Unicode 模式会把合法代理对当作单个码点，只匹配孤立的代理项。
  if (/[\uD800-\uDFFF]/u.test(text)) {
    throw new ResultError(`${field} 含未配对的 UTF-16 代理项`);
  }
}

function assertJsonValue(value, seen, depth) {
  if (typeof value === "string") {
    assertUnicode(value, "result.data");
    return;
  }
  if (value === null || typeof value === "boolean") {
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ResultError("result.data 必须是可序列化 JSON");
    }
    return;
  }
  if (depth >= MAX_DATA_DEPTH) {
    throw new ResultError("result.data 嵌套过深");
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new ResultError("result.data 不能包含循环引用");
    }
    seen.add(value);
    for (const item of value) {
      assertJsonValue(item, seen, depth + 1);
    }
    seen.delete(value);
    return;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) {
      throw new ResultError("result.data 不能包含循环引用");
    }
    seen.add(value);
    for (const key of Object.keys(value)) {
      assertUnicode(key, "result.data 的键");
      assertJsonValue(value[key], seen, depth + 1);
    }
    seen.delete(value);
    return;
  }
  throw new ResultError("result.data 必须是可序列化 JSON");
}

function encodeResponse(response) {
  let line;
  try {
    line = JSON.stringify(response);
  } catch {
    line = undefined;
  }
  if (
    typeof line !== "string" ||
    Buffer.byteLength(line, "utf8") + 1 > LIMITS.responseBytes
  ) {
    return JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: RPC_ERROR_CODES.INTERNAL_ERROR,
        message: "插件返回结果超过 1 MiB"
      }
    });
  }
  return line;
}

function createLogger() {
  return { log: makeLogger("log"), warn: makeLogger("warn"), error: makeLogger("error") };
}

function makeLogger(level) {
  return (...args) => {
    let text;
    try {
      text = format(...args);
    } catch {
      text = "无法格式化日志";
    }
    try {
      process.stderr.write(`${PROTOCOL_PREFIX} ${level}: ${text}\n`);
    } catch {
      // Logging must never break the protocol.
    }
  };
}

function writeLine(line) {
  return new Promise((resolve, reject) => {
    process.stdout.write(`${line}\n`, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function protocolFailure(message) {
  try {
    process.stderr.write(`${PROTOCOL_PREFIX} ${message}\n`);
  } catch {
    // Nothing else we can do.
  }
  process.exitCode = 1;
}

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * 按字节分行再解码，避免切断多字节字符，也不必等到换行才发现超限。
 * 和宿主一样，长度计入换行符。
 */
async function* readServiceLines(stream) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let parts = [];
  let length = 0;
  for await (const chunk of stream) {
    let start = 0;
    while (start < chunk.length) {
      const lf = chunk.indexOf(10, start);
      const end = lf === -1 ? chunk.length : lf + 1;
      length += end - start;
      if (length > LIMITS.serviceLineBytes) throw new ProtocolError("服务请求行超过 16 MiB");
      parts.push(chunk.subarray(start, end));
      if (lf === -1) break;
      yield decoder.decode(parts.length === 1 ? parts[0] : Buffer.concat(parts, length));
      parts = [];
      length = 0;
      start = end;
    }
  }
  if (length) yield decoder.decode(Buffer.concat(parts, length));
}

function encodeServiceMessage(message) {
  const line = JSON.stringify(message);
  if (Buffer.byteLength(line) + 1 > LIMITS.serviceLineBytes) {
    throw new ResultError("服务消息超过 16 MiB");
  }
  return line;
}

// 两个方向的请求编号彼此独立。只有无 method 的响应才会取走这里的等待项。
function createHostConnection(hostCallTimeoutMs) {
  const pending = new Map();
  let nextId = 1;
  let closed = false;

  function take(id) {
    const entry = pending.get(id);
    if (entry) {
      pending.delete(id);
      clearTimeout(entry.timer);
    }
    return entry;
  }

  async function callHost(method, params) {
    if (closed) throw new HostCallError(method, "CLOSED", "宿主连接已关闭");
    const id = nextId++;
    // 宿主收集 LLM 输出的上限是 90 秒，为后台任务预留传输时间。
    const timeout = hostCallTimeoutMs ?? (method === "llm/complete" ? 95_000 : LIMITS.timeoutMs);
    let line;
    try {
      line = encodeServiceMessage({ jsonrpc: "2.0", id, method, params });
    } catch (error) {
      const reason = error instanceof ResultError ? error.message : "无法编码宿主请求";
      throw new HostCallError(method, "WRITE_FAILED", reason);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        take(id)?.reject(new HostCallError(method, "TIMEOUT", `宿主调用超时: ${method}`));
      }, timeout);
      pending.set(id, { method, resolve, reject, timer });
      writeLine(line).catch(() => {
        take(id)?.reject(new HostCallError(method, "WRITE_FAILED", "无法写入宿主请求"));
      });
    });
  }

  function receive(message) {
    const entry = take(message.id);
    if (!entry) return;
    const { error } = message;
    if (!Object.hasOwn(message, "error") && Object.hasOwn(message, "result")) {
      entry.resolve(message.result);
    } else if (!Object.hasOwn(message, "result") && Number.isSafeInteger(error?.code) && typeof error.message === "string") {
      entry.reject(new HostCallError(entry.method, error.code, error.message));
    } else {
      entry.reject(new HostCallError(entry.method, "INVALID_RESPONSE", "宿主响应格式无效"));
    }
  }

  function close() {
    closed = true;
    for (const id of pending.keys()) {
      const entry = take(id);
      entry.reject(new HostCallError(entry.method, "CLOSED", "宿主连接已关闭"));
    }
  }

  return { host: createHostApi(callHost), receive, close };
}

function stringOrUndefined(value) {
  return typeof value === "string" ? value : undefined;
}

async function dispatchService(handlers, base, method, params) {
  if (!isPlainObject(params)) throw new ProtocolError("params 必须是对象");
  const ctx = { ...base, sessionId: stringOrUndefined(params.sessionId) };
  if (method === "command/run") {
    const command = validateCommandParams({ args: "", inputs: {}, ...params });
    const handler = commandHandler(handlers, command);
    return normalizeResult(await handler({ ...ctx, ...command }));
  }
  if (method === "ui/call") {
    const handler = ownHandler(handlers.ui, "call") ?? ownHandler(handlers, "uiCall");
    if (!handler) throw new ProtocolError("插件未实现 ui/call");
    if (typeof params.method !== "string" || !params.method.trim() || [...params.method].length > 128) {
      throw new ProtocolError("面板方法名必须是 1–128 个字符");
    }
    const result = await handler({ ...ctx, method: params.method, params: params.params ?? {} });
    assertJsonValue(result ?? null, new Set(), 0);
    return result ?? null;
  }

  let handler;
  if (method === "tool/call") {
    const { tool, arguments: args = {} } = params;
    if (typeof tool !== "string" || !tool || !isPlainObject(args)) {
      throw new ProtocolError("工具名必须是非空字符串，arguments 必须是对象");
    }
    handler = ownHandler(handlers.tools, tool) ?? ownHandler(handlers, "tool") ?? ownHandler(handlers, "fallback");
    if (!handler) throw new ProtocolError("未知工具");
    ctx.tool = tool;
    ctx.toolCallId = stringOrUndefined(params.toolCallId);
    ctx.arguments = args;
  } else {
    if (method === "hook/beforeTurn") {
      ctx.includePlanSnapshot = params.includePlanSnapshot === true;
    } else if (method === "hook/requestContext" || method === "hook/afterStep") {
      ctx.runId = stringOrUndefined(params.runId);
      ctx.isSubagent = params.isSubagent === true;
      if (method === "hook/afterStep") {
        ctx.hasText = params.hasText === true;
        ctx.hasToolCalls = params.hasToolCalls === true;
        ctx.stopReason = stringOrUndefined(params.stopReason);
        ctx.toolCalls = Array.isArray(params.toolCalls)
          ? params.toolCalls.filter(isPlainObject).map((call) => ({
              id: stringOrUndefined(call.id) ?? "",
              name: stringOrUndefined(call.name) ?? ""
            }))
          : [];
      }
    } else {
      throw new ProtocolError("未知方法");
    }
    const hook = method.slice("hook/".length);
    handler = ownHandler(handlers.hooks, hook) ?? ownHandler(handlers, hook);
    if (!handler) return {};
  }

  const result = await handler(ctx);
  if (result === undefined) return {};
  if (!isPlainObject(result)) {
    throw new ResultError(method === "tool/call" ? "工具返回结果必须是对象" : "钩子返回结果必须是对象");
  }
  assertJsonValue(result, new Set(), 0);
  return result;
}

// 请求编号只在宿主 → 插件方向匹配，不取走同号的反向调用。
function cancelRequest(requests, params) {
  if (!isPlainObject(params)) return;
  const { id, reason } = params;
  if (reason !== "cancelled" && reason !== "timeout") return;
  const request = requests.get(id);
  if (!request) return;
  requests.delete(id);
  request.cancelled = true;
  request.controller.abort(reason);
}

async function replyToHost(handlers, base, { id, method, params = {} }, ready, requests) {
  if (requests.has(id)) return;
  const request = { controller: new AbortController(), cancelled: false };
  requests.set(id, request);
  let line;
  try {
    if (!(await ready)) throw new ResultError("服务未就绪");
    if (request.cancelled) return;
    const result = await dispatchService(handlers, { ...base, signal: request.controller.signal }, method, params);
    if (request.cancelled) return;
    // 先完整编码再写入，结果超限也必须给当前请求一条可读的错误响应。
    line = encodeServiceMessage({ jsonrpc: "2.0", id, result });
  } catch (error) {
    if (request.cancelled) return;
    line = encodeServiceMessage({ jsonrpc: "2.0", id, error: rpcError(error) });
  } finally {
    if (requests.get(id) === request) requests.delete(id);
  }
  await writeLine(line);
}

async function handleEvent(handlers, base, params) {
  const handler = ownHandler(handlers.events, "onEvent") ?? ownHandler(handlers, "onEvent");
  if (!handler || !isPlainObject(params) || typeof params.event !== "string") return;
  await handler({
    ...base,
    event: params.event,
    sessionId: stringOrUndefined(params.sessionId),
    payload: params.payload ?? null
  });
}

// 激活期间继续处理宿主响应，但暂不分派新请求或通知。
async function activateService(activate, base) {
  if (!activate) return true;
  try {
    await activate(base);
    return !base.signal.aborted;
  } catch {
    if (!base.signal.aborted) {
      protocolFailure("服务激活失败");
      // 宿主可能仍在等待首个响应，不能等它主动关闭 stdin。
      process.stdin.destroy();
    }
    return false;
  }
}

/**
 * 常驻服务入口。不要在读取循环中等待处理器，否则反向调用会等不到宿主响应。
 * activate 与读取循环并行启动，可反向调用宿主；期间到达的请求会等待激活结果。
 * 关闭时先拒绝未完成的宿主调用并中止服务信号，再等待 deactivate 完成。
 * 每个命令、工具、钩子和面板请求获得独立的 ctx.signal；无顶层 id 的
 * $/cancelRequest 通知只中止匹配 id 的请求（激活排队期间也生效），
 * 被取消的请求不再回传迟到响应。
 */
export async function runService(handlers, options = {}) {
  if (!isPlainObject(handlers)) return protocolFailure("服务处理器配置无效");
  const { hostCallTimeoutMs } = options;
  if (hostCallTimeoutMs !== undefined &&
      (!Number.isInteger(hostCallTimeoutMs) || hostCallTimeoutMs < 1 || hostCallTimeoutMs > 2_147_483_647)) {
    return protocolFailure("hostCallTimeoutMs 必须是有效的正整数毫秒数");
  }
  for (const name of ["activate", "deactivate"]) {
    if (Object.hasOwn(handlers, name) && handlers[name] !== undefined && typeof handlers[name] !== "function") {
      return protocolFailure(`handlers.${name} 必须是函数`);
    }
  }

  const connection = createHostConnection(hostCallTimeoutMs);
  const controller = new AbortController();
  const requests = new Map();
  const base = { host: connection.host, ...createLogger(), signal: controller.signal };
  const deactivate = ownHandler(handlers, "deactivate");
  let activated = false;
  const ready = activateService(ownHandler(handlers, "activate"), base);
  ready.then(success => { activated = success; });

  try {
    for await (const line of readServiceLines(process.stdin)) {
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        base.error("服务输入不是合法的 JSON");
        continue;
      }
      if (!isPlainObject(message) || message.jsonrpc !== "2.0") continue;
      if (!Object.hasOwn(message, "method")) {
        connection.receive(message);
      } else if (typeof message.method === "string") {
        if (!Object.hasOwn(message, "id") && message.method === "$/cancelRequest") {
          cancelRequest(requests, message.params);
        } else if (Number.isSafeInteger(message.id) || typeof message.id === "string") {
          void replyToHost(handlers, base, message, ready, requests).catch(() => base.error("无法写入响应"));
        } else if (!Object.hasOwn(message, "id") && message.method === "event/notify") {
          void ready
            .then((isReady) => (isReady ? handleEvent(handlers, base, message.params) : undefined))
            .catch(() => {
              if (!base.signal.aborted) base.error("事件处理失败");
            });
        }
      }
    }
  } catch (error) {
    if (error.code !== "ERR_STREAM_PREMATURE_CLOSE") {
      protocolFailure(error instanceof ProtocolError ? error.message : "无法读取服务输入");
    }
  } finally {
    connection.close();
    controller.abort();
    // EOF 不等同于单次取消：处理器仍可返回由 CLOSED 产生的最终响应。
    for (const request of requests.values()) request.controller.abort(controller.signal.reason);
    requests.clear();
    // 未完成的激活和正在执行的处理器自行响应 signal，不能阻塞关闭。
    if (activated && deactivate) {
      try {
        await deactivate(base);
      } catch {
        protocolFailure("服务停用失败");
      }
    }
  }
}

function createHostApi(callHost) {
  async function configCall(method, params) {
    const response = await callHost(method, params);
    if (!isPlainObject(response) || !Object.hasOwn(response, "config") || !isPlainObject(response.config)) {
      throw new HostCallError(method, "INVALID_RESPONSE", "宿主不支持插件配置：响应缺少 config");
    }
    return response.config;
  }
  return {
    session: {
      info: (sessionId) => callHost("session/info", { sessionId }),
      messages: (sessionId) => callHost("session/messages", { sessionId }),
      entries: (sessionId) => callHost("session/entries", { sessionId }),
      pluginLog: (sessionId, key) => callHost("session/plugin-log", { sessionId, key }),
      pluginAppend: (sessionId, entries) =>
        callHost("session/plugin-append", { sessionId, entries }),
      enqueue: (sessionId, text, mode = "steer") =>
        callHost("session/enqueue", { sessionId, text, mode })
    },
    sessions: {
      loaded: () => callHost("sessions/loaded", {})
    },
    llm: {
      complete: (sessionId, params) => callHost("llm/complete", { ...params, sessionId })
    },
    ui: {
      publish: (panelId, sessionId, payload) =>
        callHost("ui/publish", { panelId, sessionId, payload })
    },
    settings: {
      get: () => callHost("settings/get", {}),
      set: (settings) => callHost("settings/set", { settings })
    },
    config: {
      get: () => configCall("settings/get", { scope: "config" }),
      update: (patch) => configCall("settings/set", { scope: "config", patch }),
      reset: () => configCall("settings/set", { scope: "config", reset: true })
    },
    workspace: {
      readText: (sessionId, path, maxBytes) =>
        callHost("workspace/read-text", { sessionId, path, maxBytes })
    },
    instructions: {
      overview: (params = {}) => callHost("instructions/get-overview", params),
      saveGlobalFile: (target, kind, content) =>
        callHost("instructions/save-global-file", { target, kind, content }),
      deleteGlobalFile: (target, kind) =>
        callHost("instructions/delete-global-file", { target, kind })
    }
  };
}
