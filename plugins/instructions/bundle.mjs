// packages/extension-sdk/src/index.js
import { format } from "node:util";
var LIMITS = Object.freeze({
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
  hookTimeoutMs: 5e3,
  timeoutMs: 3e4,
  perPluginConcurrency: 2,
  totalConcurrency: 4
});
var RPC_ERROR_CODES = Object.freeze({
  PLUGIN_ERROR: -32e3,
  PERMISSION_DENIED: -32003,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  CANCELLED: -32800
});
var MAX_DATA_DEPTH = 64;
var PROTOCOL_PREFIX = "[pragent-extension-sdk]";
var ProtocolError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "ProtocolError";
  }
};
var ResultError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "ResultError";
  }
};
var PluginError = class extends Error {
  constructor(message, code = RPC_ERROR_CODES.PLUGIN_ERROR) {
    super(message);
    this.name = "PluginError";
    this.code = code;
  }
};
var HostCallError = class extends Error {
  constructor(method, code, message) {
    super(message);
    this.name = "HostCallError";
    this.method = method;
    this.code = code;
  }
};
function rpcError(error) {
  if (error instanceof ProtocolError) return { code: RPC_ERROR_CODES.INVALID_PARAMS, message: error.message };
  if (error instanceof ResultError) return { code: RPC_ERROR_CODES.INTERNAL_ERROR, message: error.message };
  if (error instanceof PluginError && Number.isSafeInteger(error.code)) {
    return { code: error.code, message: error.message.slice(0, 1024).toWellFormed() };
  }
  return { code: RPC_ERROR_CODES.INTERNAL_ERROR, message: "\u63D2\u4EF6\u6267\u884C\u5931\u8D25" };
}
function validateCommandParams({ command, args, inputs, config }) {
  if (typeof command !== "string" || command.length === 0) {
    throw new ProtocolError("params.command \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  }
  const commandId = stripCommandNamespace(command);
  if (commandId.length > LIMITS.requestCommandChars) {
    throw new ProtocolError("params.command \u8D85\u8FC7 64 \u5B57\u7B26");
  }
  if (/[\u0000-\u001f\u007f]/.test(command)) {
    throw new ProtocolError("params.command \u5305\u542B\u63A7\u5236\u5B57\u7B26");
  }
  if (typeof args !== "string") {
    throw new ProtocolError("params.args \u5FC5\u987B\u662F\u539F\u59CB\u5B57\u7B26\u4E32");
  }
  if (Buffer.byteLength(args, "utf8") > LIMITS.requestArgsBytes) {
    throw new ProtocolError("params.args \u8D85\u8FC7 16 KiB");
  }
  if (!isPlainObject(inputs)) {
    throw new ProtocolError("params.inputs \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u5BF9\u8C61");
  }
  const inputKeys = Object.keys(inputs);
  if (inputKeys.length > LIMITS.requestInputs) {
    throw new ProtocolError("params.inputs \u8D85\u8FC7 64 \u9879");
  }
  const safeInputs = /* @__PURE__ */ Object.create(null);
  let inputBytes = 0;
  for (const key of inputKeys) {
    const value = inputs[key];
    if (key.length === 0) {
      throw new ProtocolError("params.inputs \u7684\u952E\u4E0D\u80FD\u4E3A\u7A7A");
    }
    if ([...key].length > LIMITS.requestInputKeyChars) {
      throw new ProtocolError("params.inputs \u7684\u952E\u8D85\u8FC7 64 \u5B57\u7B26");
    }
    if (/[\u0000-\u001f\u007f-\u009f:]/.test(key)) {
      throw new ProtocolError("params.inputs \u7684\u952E\u5305\u542B\u4E0D\u652F\u6301\u7684\u5B57\u7B26");
    }
    if (typeof value !== "string") {
      throw new ProtocolError("params.inputs \u7684\u503C\u5FC5\u987B\u662F\u5B57\u7B26\u4E32");
    }
    const valueBytes = Buffer.byteLength(value, "utf8");
    if (valueBytes > LIMITS.requestInputValueBytes) {
      throw new ProtocolError("params.inputs \u7684\u5355\u4E2A\u503C\u8D85\u8FC7 16 KiB");
    }
    inputBytes += Buffer.byteLength(key, "utf8") + valueBytes;
    if (inputBytes > LIMITS.requestInputsBytes) {
      throw new ProtocolError("params.inputs \u603B\u5927\u5C0F\u8D85\u8FC7 64 KiB");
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
  const config = /* @__PURE__ */ Object.create(null);
  if (value === void 0) return Object.freeze(config);
  if (!isPlainObject(value)) throw new ProtocolError("params.config \u5FC5\u987B\u662F\u5BF9\u8C61");
  const keys = Object.keys(value);
  if (keys.length > 32) throw new ProtocolError("params.config \u8D85\u8FC7 32 \u9879");
  for (const key of keys) {
    if (!/^[a-z][a-zA-Z0-9_-]{0,63}$/.test(key) || key === "constructor" || key === "prototype") {
      throw new ProtocolError("params.config \u7684\u952E\u65E0\u6548");
    }
    const item = value[key];
    if (!(typeof item === "string" || typeof item === "boolean" || typeof item === "number" && Number.isFinite(item))) {
      throw new ProtocolError("params.config \u7684\u503C\u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u3001\u6709\u9650\u6570\u6216\u5E03\u5C14\u503C");
    }
    config[key] = item;
  }
  return Object.freeze(config);
}
function ownHandler(map, key) {
  if (map && Object.hasOwn(map, key) && typeof map[key] === "function") return map[key];
}
function commandHandler(handlers2, { command, commandId }) {
  if (typeof handlers2 === "function") return handlers2;
  if (!isPlainObject(handlers2)) throw new Error("\u5904\u7406\u5668\u914D\u7F6E\u65E0\u6548");
  const commands = Object.hasOwn(handlers2, "commands") ? handlers2.commands : void 0;
  if (commands !== void 0 && !isPlainObject(commands)) throw new Error("commands \u5FC5\u987B\u662F\u5BF9\u8C61");
  const run = commands ? void 0 : ownHandler(handlers2, "run");
  const handler = ownHandler(commands, command) ?? ownHandler(commands, commandId) ?? ownHandler(handlers2, "command") ?? run ?? ownHandler(handlers2, "fallback");
  if (!handler) throw new ProtocolError("\u672A\u77E5\u547D\u4EE4");
  return handler;
}
function stripCommandNamespace(command) {
  const match = /^\/?plugin:[^:]+:(.+)$/.exec(command);
  return match ? match[1] : command;
}
function normalizeResult(value) {
  if (value === void 0) {
    return {};
  }
  if (!isPlainObject(value)) {
    throw new ResultError("\u63D2\u4EF6\u8FD4\u56DE\u7ED3\u679C\u5FC5\u987B\u662F\u5BF9\u8C61");
  }
  const result = {};
  for (const [field, limit] of [["message", LIMITS.resultMessageBytes], ["prompt", LIMITS.resultPromptBytes]]) {
    if (!Object.hasOwn(value, field)) continue;
    const text = value[field];
    if (typeof text !== "string") {
      throw new ResultError(`result.${field} \u5FC5\u987B\u662F\u5B57\u7B26\u4E32`);
    }
    assertUnicode(text, `result.${field}`);
    if (Buffer.byteLength(text, "utf8") > limit) {
      throw new ResultError(`result.${field} \u8D85\u8FC7 64 KiB`);
    }
    result[field] = text;
  }
  if (Object.hasOwn(value, "data")) {
    assertJsonValue(value.data, /* @__PURE__ */ new Set(), 0);
    result.data = value.data;
  }
  return result;
}
function assertUnicode(text, field) {
  if (/[\uD800-\uDFFF]/u.test(text)) {
    throw new ResultError(`${field} \u542B\u672A\u914D\u5BF9\u7684 UTF-16 \u4EE3\u7406\u9879`);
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
      throw new ResultError("result.data \u5FC5\u987B\u662F\u53EF\u5E8F\u5217\u5316 JSON");
    }
    return;
  }
  if (depth >= MAX_DATA_DEPTH) {
    throw new ResultError("result.data \u5D4C\u5957\u8FC7\u6DF1");
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new ResultError("result.data \u4E0D\u80FD\u5305\u542B\u5FAA\u73AF\u5F15\u7528");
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
      throw new ResultError("result.data \u4E0D\u80FD\u5305\u542B\u5FAA\u73AF\u5F15\u7528");
    }
    seen.add(value);
    for (const key of Object.keys(value)) {
      assertUnicode(key, "result.data \u7684\u952E");
      assertJsonValue(value[key], seen, depth + 1);
    }
    seen.delete(value);
    return;
  }
  throw new ResultError("result.data \u5FC5\u987B\u662F\u53EF\u5E8F\u5217\u5316 JSON");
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
      text = "\u65E0\u6CD5\u683C\u5F0F\u5316\u65E5\u5FD7";
    }
    try {
      process.stderr.write(`${PROTOCOL_PREFIX} ${level}: ${text}
`);
    } catch {
    }
  };
}
function writeLine(line) {
  return new Promise((resolve, reject) => {
    process.stdout.write(`${line}
`, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}
function protocolFailure(message) {
  try {
    process.stderr.write(`${PROTOCOL_PREFIX} ${message}
`);
  } catch {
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
      if (length > LIMITS.serviceLineBytes) throw new ProtocolError("\u670D\u52A1\u8BF7\u6C42\u884C\u8D85\u8FC7 16 MiB");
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
    throw new ResultError("\u670D\u52A1\u6D88\u606F\u8D85\u8FC7 16 MiB");
  }
  return line;
}
function createHostConnection(hostCallTimeoutMs) {
  const pending = /* @__PURE__ */ new Map();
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
    if (closed) throw new HostCallError(method, "CLOSED", "\u5BBF\u4E3B\u8FDE\u63A5\u5DF2\u5173\u95ED");
    const id = nextId++;
    const timeout = hostCallTimeoutMs ?? (method === "llm/complete" ? 95e3 : LIMITS.timeoutMs);
    let line;
    try {
      line = encodeServiceMessage({ jsonrpc: "2.0", id, method, params });
    } catch (error) {
      const reason = error instanceof ResultError ? error.message : "\u65E0\u6CD5\u7F16\u7801\u5BBF\u4E3B\u8BF7\u6C42";
      throw new HostCallError(method, "WRITE_FAILED", reason);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        take(id)?.reject(new HostCallError(method, "TIMEOUT", `\u5BBF\u4E3B\u8C03\u7528\u8D85\u65F6: ${method}`));
      }, timeout);
      pending.set(id, { method, resolve, reject, timer });
      writeLine(line).catch(() => {
        take(id)?.reject(new HostCallError(method, "WRITE_FAILED", "\u65E0\u6CD5\u5199\u5165\u5BBF\u4E3B\u8BF7\u6C42"));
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
      entry.reject(new HostCallError(entry.method, "INVALID_RESPONSE", "\u5BBF\u4E3B\u54CD\u5E94\u683C\u5F0F\u65E0\u6548"));
    }
  }
  function close() {
    closed = true;
    for (const id of pending.keys()) {
      const entry = take(id);
      entry.reject(new HostCallError(entry.method, "CLOSED", "\u5BBF\u4E3B\u8FDE\u63A5\u5DF2\u5173\u95ED"));
    }
  }
  return { host: createHostApi(callHost), receive, close };
}
function stringOrUndefined(value) {
  return typeof value === "string" ? value : void 0;
}
async function dispatchService(handlers2, base, method, params) {
  if (!isPlainObject(params)) throw new ProtocolError("params \u5FC5\u987B\u662F\u5BF9\u8C61");
  const ctx = { ...base, sessionId: stringOrUndefined(params.sessionId) };
  if (method === "command/run") {
    const command = validateCommandParams({ args: "", inputs: {}, ...params });
    const handler2 = commandHandler(handlers2, command);
    return normalizeResult(await handler2({ ...ctx, ...command }));
  }
  if (method === "ui/call") {
    const handler2 = ownHandler(handlers2.ui, "call") ?? ownHandler(handlers2, "uiCall");
    if (!handler2) throw new ProtocolError("\u63D2\u4EF6\u672A\u5B9E\u73B0 ui/call");
    if (typeof params.method !== "string" || !params.method.trim() || [...params.method].length > 128) {
      throw new ProtocolError("\u9762\u677F\u65B9\u6CD5\u540D\u5FC5\u987B\u662F 1\u2013128 \u4E2A\u5B57\u7B26");
    }
    const result2 = await handler2({ ...ctx, method: params.method, params: params.params ?? {} });
    assertJsonValue(result2 ?? null, /* @__PURE__ */ new Set(), 0);
    return result2 ?? null;
  }
  let handler;
  if (method === "tool/call") {
    const { tool, arguments: args = {} } = params;
    if (typeof tool !== "string" || !tool || !isPlainObject(args)) {
      throw new ProtocolError("\u5DE5\u5177\u540D\u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32\uFF0Carguments \u5FC5\u987B\u662F\u5BF9\u8C61");
    }
    handler = ownHandler(handlers2.tools, tool) ?? ownHandler(handlers2, "tool") ?? ownHandler(handlers2, "fallback");
    if (!handler) throw new ProtocolError("\u672A\u77E5\u5DE5\u5177");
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
        ctx.toolCalls = Array.isArray(params.toolCalls) ? params.toolCalls.filter(isPlainObject).map((call) => ({
          id: stringOrUndefined(call.id) ?? "",
          name: stringOrUndefined(call.name) ?? ""
        })) : [];
      }
    } else {
      throw new ProtocolError("\u672A\u77E5\u65B9\u6CD5");
    }
    const hook = method.slice("hook/".length);
    handler = ownHandler(handlers2.hooks, hook) ?? ownHandler(handlers2, hook);
    if (!handler) return {};
  }
  const result = await handler(ctx);
  if (result === void 0) return {};
  if (!isPlainObject(result)) {
    throw new ResultError(method === "tool/call" ? "\u5DE5\u5177\u8FD4\u56DE\u7ED3\u679C\u5FC5\u987B\u662F\u5BF9\u8C61" : "\u94A9\u5B50\u8FD4\u56DE\u7ED3\u679C\u5FC5\u987B\u662F\u5BF9\u8C61");
  }
  assertJsonValue(result, /* @__PURE__ */ new Set(), 0);
  return result;
}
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
async function replyToHost(handlers2, base, { id, method, params = {} }, ready, requests) {
  if (requests.has(id)) return;
  const request = { controller: new AbortController(), cancelled: false };
  requests.set(id, request);
  let line;
  try {
    if (!await ready) throw new ResultError("\u670D\u52A1\u672A\u5C31\u7EEA");
    if (request.cancelled) return;
    const result = await dispatchService(handlers2, { ...base, signal: request.controller.signal }, method, params);
    if (request.cancelled) return;
    line = encodeServiceMessage({ jsonrpc: "2.0", id, result });
  } catch (error) {
    if (request.cancelled) return;
    line = encodeServiceMessage({ jsonrpc: "2.0", id, error: rpcError(error) });
  } finally {
    if (requests.get(id) === request) requests.delete(id);
  }
  await writeLine(line);
}
async function handleEvent(handlers2, base, params) {
  const handler = ownHandler(handlers2.events, "onEvent") ?? ownHandler(handlers2, "onEvent");
  if (!handler || !isPlainObject(params) || typeof params.event !== "string") return;
  await handler({
    ...base,
    event: params.event,
    sessionId: stringOrUndefined(params.sessionId),
    payload: params.payload ?? null
  });
}
async function activateService(activate, base) {
  if (!activate) return true;
  try {
    await activate(base);
    return !base.signal.aborted;
  } catch {
    if (!base.signal.aborted) {
      protocolFailure("\u670D\u52A1\u6FC0\u6D3B\u5931\u8D25");
      process.stdin.destroy();
    }
    return false;
  }
}
async function runService(handlers2, options = {}) {
  if (!isPlainObject(handlers2)) return protocolFailure("\u670D\u52A1\u5904\u7406\u5668\u914D\u7F6E\u65E0\u6548");
  const { hostCallTimeoutMs } = options;
  if (hostCallTimeoutMs !== void 0 && (!Number.isInteger(hostCallTimeoutMs) || hostCallTimeoutMs < 1 || hostCallTimeoutMs > 2147483647)) {
    return protocolFailure("hostCallTimeoutMs \u5FC5\u987B\u662F\u6709\u6548\u7684\u6B63\u6574\u6570\u6BEB\u79D2\u6570");
  }
  for (const name of ["activate", "deactivate"]) {
    if (Object.hasOwn(handlers2, name) && handlers2[name] !== void 0 && typeof handlers2[name] !== "function") {
      return protocolFailure(`handlers.${name} \u5FC5\u987B\u662F\u51FD\u6570`);
    }
  }
  const connection = createHostConnection(hostCallTimeoutMs);
  const controller = new AbortController();
  const requests = /* @__PURE__ */ new Map();
  const base = { host: connection.host, ...createLogger(), signal: controller.signal };
  const deactivate = ownHandler(handlers2, "deactivate");
  let activated = false;
  const ready = activateService(ownHandler(handlers2, "activate"), base);
  ready.then((success) => {
    activated = success;
  });
  try {
    for await (const line of readServiceLines(process.stdin)) {
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        base.error("\u670D\u52A1\u8F93\u5165\u4E0D\u662F\u5408\u6CD5\u7684 JSON");
        continue;
      }
      if (!isPlainObject(message) || message.jsonrpc !== "2.0") continue;
      if (!Object.hasOwn(message, "method")) {
        connection.receive(message);
      } else if (typeof message.method === "string") {
        if (!Object.hasOwn(message, "id") && message.method === "$/cancelRequest") {
          cancelRequest(requests, message.params);
        } else if (Number.isSafeInteger(message.id) || typeof message.id === "string") {
          void replyToHost(handlers2, base, message, ready, requests).catch(() => base.error("\u65E0\u6CD5\u5199\u5165\u54CD\u5E94"));
        } else if (!Object.hasOwn(message, "id") && message.method === "event/notify") {
          void ready.then((isReady) => isReady ? handleEvent(handlers2, base, message.params) : void 0).catch(() => {
            if (!base.signal.aborted) base.error("\u4E8B\u4EF6\u5904\u7406\u5931\u8D25");
          });
        }
      }
    }
  } catch (error) {
    if (error.code !== "ERR_STREAM_PREMATURE_CLOSE") {
      protocolFailure(error instanceof ProtocolError ? error.message : "\u65E0\u6CD5\u8BFB\u53D6\u670D\u52A1\u8F93\u5165");
    }
  } finally {
    connection.close();
    controller.abort();
    for (const request of requests.values()) request.controller.abort(controller.signal.reason);
    requests.clear();
    if (activated && deactivate) {
      try {
        await deactivate(base);
      } catch {
        protocolFailure("\u670D\u52A1\u505C\u7528\u5931\u8D25");
      }
    }
  }
}
function createHostApi(callHost) {
  async function configCall(method, params) {
    const response = await callHost(method, params);
    if (!isPlainObject(response) || !Object.hasOwn(response, "config") || !isPlainObject(response.config)) {
      throw new HostCallError(method, "INVALID_RESPONSE", "\u5BBF\u4E3B\u4E0D\u652F\u6301\u63D2\u4EF6\u914D\u7F6E\uFF1A\u54CD\u5E94\u7F3A\u5C11 config");
    }
    return response.config;
  }
  return {
    session: {
      info: (sessionId) => callHost("session/info", { sessionId }),
      messages: (sessionId) => callHost("session/messages", { sessionId }),
      entries: (sessionId) => callHost("session/entries", { sessionId }),
      pluginLog: (sessionId, key) => callHost("session/plugin-log", { sessionId, key }),
      pluginAppend: (sessionId, entries) => callHost("session/plugin-append", { sessionId, entries }),
      enqueue: (sessionId, text, mode = "steer") => callHost("session/enqueue", { sessionId, text, mode })
    },
    sessions: {
      loaded: () => callHost("sessions/loaded", {})
    },
    llm: {
      complete: (sessionId, params) => callHost("llm/complete", { ...params, sessionId })
    },
    ui: {
      publish: (panelId, sessionId, payload) => callHost("ui/publish", { panelId, sessionId, payload })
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
      readText: (sessionId, path, maxBytes) => callHost("workspace/read-text", { sessionId, path, maxBytes })
    },
    instructions: {
      overview: (params = {}) => callHost("instructions/get-overview", params),
      saveGlobalFile: (target, kind, content) => callHost("instructions/save-global-file", { target, kind, content }),
      deleteGlobalFile: (target, kind) => callHost("instructions/delete-global-file", { target, kind })
    }
  };
}

// plugins/instructions/src/constants.mjs
var DEFAULT_MAX_BYTES = 32768;
var MAX_MAX_BYTES = 1048576;
var DEFAULT_FALLBACK_FILENAMES = ["CLAUDE.md"];
var DEFAULT_SETTINGS = Object.freeze({
  maxBytes: DEFAULT_MAX_BYTES,
  fallbackFilenames: DEFAULT_FALLBACK_FILENAMES,
  codexGlobalEnabled: true
});
function defaultSettings() {
  return {
    maxBytes: DEFAULT_SETTINGS.maxBytes,
    fallbackFilenames: [...DEFAULT_SETTINGS.fallbackFilenames],
    codexGlobalEnabled: DEFAULT_SETTINGS.codexGlobalEnabled
  };
}

// plugins/instructions/src/settings.mjs
var MAX_FALLBACK_FILES = 32;
var MAX_FILENAME_CHARS = 120;
var SETTINGS_KEYS = ["maxBytes", "fallbackFilenames", "codexGlobalEnabled"];
function isPlainObject2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function normalizeFallbackFilenames(value) {
  if (!Array.isArray(value)) return [...DEFAULT_SETTINGS.fallbackFilenames];
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed === "AGENTS.md" || trimmed === "AGENTS.override.md" || trimmed === "." || trimmed === ".." || trimmed.includes("/") || trimmed.includes("\\") || Array.from(trimmed).length > MAX_FILENAME_CHARS) {
      continue;
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_FALLBACK_FILES) break;
  }
  return out;
}
function normalizeStoredSettings(raw) {
  const base = defaultSettings();
  if (!isPlainObject2(raw)) return base;
  if (raw.maxBytes !== void 0) {
    const value = Number(raw.maxBytes);
    if (Number.isFinite(value)) {
      base.maxBytes = Math.min(MAX_MAX_BYTES, Math.max(0, Math.trunc(value)));
    }
  }
  if (raw.fallbackFilenames !== void 0) {
    base.fallbackFilenames = normalizeFallbackFilenames(raw.fallbackFilenames);
  }
  if (typeof raw.codexGlobalEnabled === "boolean") {
    base.codexGlobalEnabled = raw.codexGlobalEnabled;
  }
  return base;
}
function invalid(field, detail) {
  return new Error(`Invalid instructions setting \`${field}\`: ${detail}`);
}
function validateField(field, value) {
  switch (field) {
    case "maxBytes":
      if (typeof value !== "number" || !Number.isInteger(value)) {
        throw invalid(field, "must be an integer.");
      }
      if (value < 0 || value > MAX_MAX_BYTES) {
        throw invalid(field, `must be between 0 and ${MAX_MAX_BYTES}.`);
      }
      return value;
    case "fallbackFilenames":
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
        throw invalid(field, "must be an array of strings.");
      }
      return normalizeFallbackFilenames(value);
    case "codexGlobalEnabled":
      if (typeof value !== "boolean") throw invalid(field, "must be a boolean.");
      return value;
    default:
      return value;
  }
}
function mergeSettingsPatch(current, patch) {
  if (!isPlainObject2(patch)) throw new Error("settings must be an object.");
  const next = normalizeStoredSettings(current);
  for (const key of SETTINGS_KEYS) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = patch[key];
    next[key] = value === null ? defaultSettings()[key] : validateField(key, value);
  }
  return normalizeStoredSettings(next);
}
function discoveryOptions(settings) {
  const normalized = normalizeStoredSettings(settings);
  return {
    maxBytes: normalized.maxBytes,
    fallbackFilenames: normalized.fallbackFilenames,
    codexGlobalEnabled: normalized.codexGlobalEnabled
  };
}

// plugins/instructions/src/runtime.mjs
function isPlainObject3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function rawSettings(response) {
  if (isPlainObject3(response) && Object.hasOwn(response, "settings")) {
    return isPlainObject3(response.settings) ? response.settings : {};
  }
  return isPlainObject3(response) ? response : {};
}
function formatInstructionsPrompt(overview) {
  const files = Array.isArray(overview?.discovery?.files) ? overview.discovery.files : [];
  if (files.length === 0) return "";
  let prompt = "# Project Context\n";
  for (const file of files) {
    if (!file || typeof file.path !== "string" || typeof file.content !== "string") continue;
    prompt += `
## ${file.path}
${file.content}
`;
  }
  const discovery = overview.discovery;
  if (discovery.truncated) {
    prompt += `
[Note: Custom instruction discovery reached the ${discovery.maxBytes} byte limit (${discovery.totalBytes} bytes loaded); remaining instructions were truncated or omitted.]
`;
  }
  return prompt;
}
function requireTarget(value) {
  if (value !== "pragent" && value !== "codex") {
    throw new PluginError("Invalid global instruction target", -32602);
  }
  return value;
}
function requireKind(value) {
  if (value !== "base" && value !== "override") {
    throw new PluginError("Invalid global instruction kind", -32602);
  }
  return value;
}
function createRuntime(host, loggers = {}) {
  const warn = loggers.warn ?? (() => {
  });
  let settingsCache = null;
  let settingsPromise = null;
  async function getSettings() {
    if (settingsCache) return settingsCache;
    if (!settingsPromise) {
      settingsPromise = (async () => {
        try {
          settingsCache = normalizeStoredSettings(rawSettings(await host.settings.get()));
          return settingsCache;
        } catch (error) {
          warn("read settings failed:", error instanceof Error ? error.message : error);
          return normalizeStoredSettings({});
        } finally {
          settingsPromise = null;
        }
      })();
    }
    return settingsPromise;
  }
  async function saveSettings(patch) {
    const current = await getSettings();
    const next = mergeSettingsPatch(current, patch);
    const res = await host.settings.set(next);
    settingsCache = normalizeStoredSettings(rawSettings(res));
    return settingsCache;
  }
  async function overviewForCwd(cwd, settings) {
    const resolvedSettings = settings ?? await getSettings();
    return host.instructions.overview({
      ...typeof cwd === "string" && cwd.trim() ? { cwd: cwd.trim() } : {},
      ...discoveryOptions(resolvedSettings)
    });
  }
  async function requestContext(ctx) {
    const sessionId = typeof ctx?.sessionId === "string" ? ctx.sessionId : "";
    if (!sessionId) return {};
    try {
      const info = await host.session.info(sessionId);
      const cwd = typeof info?.cwd === "string" ? info.cwd : "";
      if (!cwd) return {};
      const overview = await overviewForCwd(cwd);
      const systemPrompt = formatInstructionsPrompt(overview);
      return systemPrompt ? { systemPrompt } : {};
    } catch (error) {
      warn("requestContext failed:", error instanceof Error ? error.message : error);
      return {};
    }
  }
  async function handleUiCall(ctx) {
    const method = typeof ctx?.method === "string" ? ctx.method : "";
    const params = isPlainObject3(ctx?.params) ? ctx.params : {};
    if (method === "getState") {
      const settings = await getSettings();
      const overview = await overviewForCwd(typeof params.cwd === "string" ? params.cwd : "", settings);
      return { settings, overview };
    }
    if (method === "getOverview") {
      const overview = await overviewForCwd(typeof params.cwd === "string" ? params.cwd : "");
      return { overview };
    }
    if (method === "saveSettings") {
      return { settings: await saveSettings(params.settings ?? {}) };
    }
    if (method === "saveGlobalFile") {
      const target = requireTarget(params.target);
      const kind = requireKind(params.kind);
      if (typeof params.content !== "string") {
        throw new PluginError("Instruction content must be a string", -32602);
      }
      const saved = await host.instructions.saveGlobalFile(target, kind, params.content);
      return { path: typeof saved?.path === "string" ? saved.path : "" };
    }
    if (method === "deleteGlobalFile") {
      const target = requireTarget(params.target);
      const kind = requireKind(params.kind);
      await host.instructions.deleteGlobalFile(target, kind);
      return { ok: true };
    }
    throw new PluginError(`Unknown UI method: ${method}`, -32601);
  }
  return {
    getSettings,
    saveSettings,
    overviewForCwd,
    requestContext,
    handleUiCall
  };
}

// plugins/instructions/src/index.mjs
var runtime = null;
function getRuntime(ctx) {
  if (!runtime) {
    runtime = createRuntime(ctx.host, {
      log: ctx.log,
      warn: ctx.warn,
      error: ctx.error
    });
  }
  return runtime;
}
var handlers = {
  hooks: {
    requestContext: (ctx) => getRuntime(ctx).requestContext(ctx)
  },
  ui: {
    call: (ctx) => getRuntime(ctx).handleUiCall(ctx)
  }
};
runService(handlers);
